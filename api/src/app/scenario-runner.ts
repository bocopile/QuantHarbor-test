// 시나리오 스크립트 실행(`qh seed --scenario <이름>`): fixtures/scenarios/<이름>.json의 단계를 실제 유스케이스로 하나씩 돌린다.
// 가짜 상태를 직접 쓰지 않는다 — 승인·실행·체결·취소·세션은 모두 보호 CLI와 같은 경로(approveCandidate·executeApproval …)를 지난다.
// 시각은 가상 시계 기준 상대값이다(`advance`). 합성 브로커 장애·체결 스크립트는 브로커 제어 입구(SyntheticBroker)로 주입한다.
import { formatInstant } from '../domain/clock.ts';
import { Decimal } from '../domain/decimal.ts';
import type { PlanFault, PlanOp, SyntheticBroker } from '../adapters/broker/synthetic.ts';
import type { QuoteObservation } from '../domain/market-data.ts';
import type { CoreV1 } from '../fixtures/core-v1.ts';
import { approveCandidate, denyCandidate, revokeApproval, type OwnerAuth } from './approval-service.ts';
import { cancelIntent } from './cancel.ts';
import { reject, type ExecDeps } from './exec-common.ts';
import { executeApproval } from './execute.ts';
import { generateBandCandidates, proposeManualCandidate } from './generate-candidates.ts';
import { applyPolicy, previewPolicyChange } from './policy-service.ts';
import { reconcileAccount } from './reconcile.ts';
import { resumeSession, stopSession } from './ops-session.ts';
import { settleAccount } from './settlement.ts';
import { syncAccount } from './unknown-resolve.ts';

export type ScenarioStep = Readonly<Record<string, unknown>>;

export interface ScenarioFile {
  readonly schema_version: 1;
  readonly name: string;
  readonly description: string;
  readonly steps: readonly ScenarioStep[];
}

export interface ScenarioRuntime {
  readonly deps: ExecDeps;
  readonly broker: SyntheticBroker;
  readonly core: CoreV1;
  readonly auth: OwnerAuth;
  /** 가상 시계를 옮긴다(영속 저장은 호출자가 한다). */
  readonly setClock: (ms: number) => Promise<void>;
  readonly putQuote: (o: QuoteObservation) => Promise<void>;
}

export interface ScenarioReport {
  readonly name: string;
  readonly labels: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly steps: number;
}

const str = (s: ScenarioStep, k: string): string => {
  const v = s[k];
  if (typeof v !== 'string' || v === '') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', `scenario step needs "${k}"`, { field: k });
  return v;
};
const optStr = (s: ScenarioStep, k: string): string | undefined => (typeof s[k] === 'string' ? (s[k] as string) : undefined);

export function parseScenario(raw: unknown): ScenarioFile {
  const o = raw as Partial<ScenarioFile> | null;
  if (o === null || typeof o !== 'object' || o.schema_version !== 1 || typeof o.name !== 'string' || !Array.isArray(o.steps)) {
    throw reject('SCHEMA_VERSION_UNSUPPORTED', 'scenario file must have schema_version 1, name and steps');
  }
  return o as ScenarioFile;
}

/** 시나리오를 처음부터 끝까지 돌린다. 한 단계가 규칙 거부로 끝나도 `expect_reject`가 그 코드면 의도한 결과로 본다. */
export async function runScenario(rt: ScenarioRuntime, file: ScenarioFile): Promise<ScenarioReport> {
  const labels: Record<string, Record<string, string>> = {};
  const { deps, core } = rt;
  const mark = (label: string | undefined, data: Record<string, string>): void => {
    if (label !== undefined) labels[label] = { ...(labels[label] ?? {}), ...data };
  };
  const need = (label: string, key: string): string => {
    const v = labels[label]?.[key];
    if (v === undefined) throw reject('SCHEMA_REQUIRED_FIELD_MISSING', `scenario label "${label}" has no ${key}`, { field: label });
    return v;
  };

  for (const step of file.steps) {
    const op = str(step, 'op');
    const as = optStr(step, 'as');
    const expected = optStr(step, 'expect_reject');
    try {
      switch (op) {
        case 'policy': {
          const account = str(step, 'account');
          const policy = structuredClone(core.raw.scenarios.F05.valid_policy) as unknown as Record<string, unknown>;
          policy['account_id'] = account;
          policy['max_order_amount'] = optStr(step, 'max_order_amount') ?? '1000.00';
          const preview = await previewPolicyChange(deps, account, policy);
          await applyPolicy(deps, account, policy, preview.impactHash);
          break;
        }
        case 'refresh_quotes': {
          const now = deps.clock.now();
          const prices = new Map<string, string>();
          for (const a of core.raw.accounts) for (const [id, m] of Object.entries(a.marks as Record<string, { amount: string }>)) prices.set(id, m.amount);
          for (const [instrumentId, price] of prices) {
            await rt.putQuote({ instrumentId, sourceId: 'fixture:core-v1', fetch: 'OK', rows: 1, complete: true, price: Decimal.parse(price), asOf: now, receivedAt: now });
          }
          break;
        }
        case 'advance': {
          const minutes = Number.parseInt(str(step, 'minutes'), 10);
          if (!Number.isSafeInteger(minutes) || minutes < 0) throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'minutes must be a non-negative integer', { field: 'minutes' });
          await rt.setClock(deps.clock.now() + minutes * 60_000);
          break;
        }
        case 'set_clock':
          await rt.setClock(Date.parse(str(step, 'at')));
          break;
        case 'propose': {
          const account = str(step, 'account');
          const r = await proposeManualCandidate(deps, account, { instrumentId: str(step, 'instrument'), side: str(step, 'side'), quantity: str(step, 'qty'), intent: str(step, 'intent') });
          const c = r.candidates[0]?.record.candidate;
          if (c === undefined) throw reject(r.outcome.reasons[0]?.code ?? 'REBALANCE_BELOW_MIN_TRADE', 'no candidate was created', { account_id: account });
          mark(as, { account, candidate_id: c.candidateId, hash: c.contentHash, policy_version: c.policyVersionId, action: c.side, qty: c.quantity.toString(), expires_at: formatInstant(c.expiresAt) });
          break;
        }
        case 'rebalance': {
          const account = str(step, 'account');
          const r = await generateBandCandidates(deps, account);
          mark(as, { account, outcome: r.outcome.result, candidates: String(r.candidates.length) });
          break;
        }
        case 'approve': {
          const l = str(step, 'candidate');
          const r = await approveCandidate(deps, rt.auth, {
            accountId: need(l, 'account'), candidateId: need(l, 'candidate_id'), environment: 'SYNTHETIC', candidateHash: need(l, 'hash'),
            policyVersionId: need(l, 'policy_version'), action: need(l, 'action'), quantity: BigInt(need(l, 'qty')), validUntil: null,
          });
          mark(as ?? l, { approval_id: r.approvalId });
          break;
        }
        case 'deny': {
          const l = str(step, 'candidate');
          await denyCandidate(deps, rt.auth, { accountId: need(l, 'account'), candidateId: need(l, 'candidate_id'), reason: optStr(step, 'reason') ?? 'scenario' });
          break;
        }
        case 'revoke': {
          const l = str(step, 'candidate');
          await revokeApproval(deps, rt.auth, { accountId: need(l, 'account'), approvalId: need(l, 'approval_id') });
          break;
        }
        case 'execute': {
          const l = str(step, 'candidate');
          const r = await executeApproval(deps, rt.auth, { accountId: need(l, 'account'), approvalId: need(l, 'approval_id') });
          mark(as ?? l, { intent_id: r.intentId, status: r.status });
          break;
        }
        case 'plan':
          await rt.broker.addPlan(str(step, 'broker_op') as PlanOp, str(step, 'match'), str(step, 'fault') as PlanFault, typeof step['times'] === 'number' ? step['times'] : 1);
          break;
        case 'script':
          await rt.broker.addScript(
            str(step, 'match'),
            (step['fills'] as { fill_id: string; qty: string; price: string; fee: string; late?: boolean }[]).map((f) => ({ fillId: f.fill_id, quantity: f.qty, price: f.price, fee: f.fee, late: f.late === true })),
          );
          break;
        case 'release': {
          const l = str(step, 'candidate');
          await rt.broker.releaseFills(need(l, 'intent_id'), typeof step['count'] === 'number' ? step['count'] : 1);
          break;
        }
        case 'sync':
          await syncAccount(deps, rt.auth, str(step, 'account'));
          break;
        case 'cancel': {
          const l = str(step, 'candidate');
          await cancelIntent(deps, rt.auth, { accountId: need(l, 'account'), intentId: need(l, 'intent_id') });
          break;
        }
        case 'settle':
          await settleAccount(deps, rt.auth, str(step, 'account'));
          break;
        case 'reconcile': {
          const account = str(step, 'account');
          const ids = account === '*' ? (await deps.store.accounts()).map((a) => a.accountId) : [account];
          for (const id of ids) await reconcileAccount(deps, rt.auth, id);
          break;
        }
        case 'resume':
          await resumeSession(deps, rt.auth);
          break;
        case 'stop':
          await stopSession(deps, rt.auth, optStr(step, 'reason') ?? 'SCENARIO_STOP');
          break;
        default:
          throw reject('SCHEMA_UNKNOWN_FIELD', `unknown scenario op: ${op}`, { field: 'op' });
      }
      if (expected !== undefined) throw reject('SCENARIO_EXPECTED_REJECTION_MISSING', `step ${op} should have been rejected with ${expected}`);
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      if (expected === undefined || code !== expected) throw e;
    }
  }
  return { name: file.name, labels, steps: file.steps.length };
}
