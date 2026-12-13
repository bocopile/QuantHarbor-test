// 보호 CLI `qh`(ADR-12, 계약 x-cli). 금융 쓰기는 여기서만 한다 — HTTP에는 쓰기 경로가 없다.
// 모든 명령은 stdout에 JSON 한 줄 { ok, code, reason, next_action, data }를 낸다. 토큰은 인자·출력·감사에 남기지 않는다.
// 종료 코드: 0 OK · 1 INTERNAL_ERROR · 2 INPUT_INVALID · 3 AUTH_REJECTED · 4 RULE_REJECTED · 5 CONFLICT · 6 SYSTEM_BLOCKED.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { approveCandidate, authenticateOwner, denyCandidate, revokeApproval, sha256Token, type OwnerAuth } from '../app/approval-service.ts';
import { cancelIntent } from '../app/cancel.ts';
import { Rejection, reject, rejectionOf, type ExecDeps } from '../app/exec-common.ts';
import { executeApproval } from '../app/execute.ts';
import { generateBandCandidates, proposeManualCandidate } from '../app/generate-candidates.ts';
import { loadOpsSession, resumeSession, stopSession } from '../app/ops-session.ts';
import { applyPolicy, previewPolicyChange } from '../app/policy-service.ts';
import { reconcileAccount } from '../app/reconcile.ts';
import { fileReportSink, generateReport } from '../app/report.ts';
import { parseScenario, runScenario } from '../app/scenario-runner.ts';
import { settleAccount } from '../app/settlement.ts';
import { syncAccount } from '../app/unknown-resolve.ts';
import { formatInstant, parseInstant } from '../domain/clock.ts';
import { DomainError } from '../domain/errors.ts';
import type { PlanFault, PlanOp } from '../adapters/broker/synthetic.ts';
import type { Runtime } from './runtime.ts';

type Json = null | boolean | string | number | Json[] | { [k: string]: Json };

export interface CliResult {
  readonly ok: boolean;
  readonly code: string;
  readonly reason: string;
  readonly next_action: string | null;
  readonly data: Json;
}

export interface CliOutcome {
  readonly exitCode: number;
  readonly result: CliResult;
}

const EXIT: Readonly<Record<string, number>> = { INPUT: 2, AUTH: 3, RULE: 4, CONFLICT: 5, SYSTEM: 6 };
const VIEWER_RE = /^[A-Za-z0-9._-]{32,128}$/;
const SCENARIO_RE = /^[a-z0-9-]{1,40}$/;

const OPTIONS = {
  account: { type: 'string' },
  candidate: { type: 'string' },
  approval: { type: 'string' },
  intent: { type: 'string' },
  env: { type: 'string' },
  hash: { type: 'string' },
  'policy-version': { type: 'string' },
  action: { type: 'string' },
  qty: { type: 'string' },
  'valid-until': { type: 'string' },
  reason: { type: 'string' },
  file: { type: 'string' },
  'confirm-impact': { type: 'string' },
  fixture: { type: 'string' },
  scenario: { type: 'string' },
  instrument: { type: 'string' },
  side: { type: 'string' },
  accounts: { type: 'string' },
  'token-file': { type: 'string' },
  'viewer-token-file': { type: 'string' },
  'owner-token-file': { type: 'string' },
  date: { type: 'string' },
  'inject-delivery': { type: 'string' },
} as const;

const ok = (data: Json = {}, code = 'OK', reason = 'ok'): CliOutcome => ({ exitCode: 0, result: { ok: true, code, reason, next_action: null, data } });

function fail(r: Rejection): CliOutcome {
  return { exitCode: EXIT[r.kind] ?? 4, result: { ok: false, code: r.code, reason: r.message.replace(/^[A-Z0-9_]+: /, ''), next_action: r.nextAction, data: { detail: { ...r.detail } } } };
}

const need = (v: string | undefined, name: string): string => {
  if (v === undefined || v === '') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', `--${name} is required`, { field: name });
  return v;
};

function qtyOf(v: string): bigint {
  if (!/^[0-9]{1,12}$/.test(v)) throw reject('QUANTITY_NOT_INTEGER', '--qty must be a positive integer', { field: 'qty' });
  return BigInt(v);
}

// ------------------------------------------------------------------ 토큰 파일

function qhHome(env: Readonly<Record<string, string | undefined>>): string {
  return env['QH_HOME'] ?? `${env['HOME'] ?? '.'}/.qh`;
}

/** 0600이 아닌(그룹·다른 사용자가 읽을 수 있는) 토큰 파일은 거부한다. */
function readTokenFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  if ((statSync(path).mode & 0o077) !== 0) throw reject('AUTH_INVALID', 'token file must not be readable by group or others (mode 0600)');
  return readFileSync(path, 'utf8').trim();
}

function writeSecret(path: string, value: string): void {
  mkdirSync(path.slice(0, path.lastIndexOf('/')) || '.', { recursive: true, mode: 0o700 });
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

const newToken = (): string => randomBytes(32).toString('base64url');

function ownerTokenPath(env: Readonly<Record<string, string | undefined>>, flag: string | undefined): string {
  return flag ?? env['QH_OWNER_TOKEN_FILE'] ?? `${qhHome(env)}/owner.token`;
}

// ------------------------------------------------------------------ 실행

/** 한 명령을 실행한다. 예외는 종료 코드와 JSON으로 바뀌어 나온다(내부 오류는 스택·메시지를 내지 않는다). */
export async function runCli(argv: readonly string[], rt: Runtime, env: Readonly<Record<string, string | undefined>> = process.env): Promise<CliOutcome> {
  try {
    return await dispatch(argv, rt, env);
  } catch (e) {
    const r = rejectionOf(e);
    if (r !== undefined) return fail(r);
    if (e instanceof Error && (e as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return fail(reject('SCHEMA_UNKNOWN_FIELD', 'unknown option', {}));
    return { exitCode: 1, result: { ok: false, code: 'INTERNAL_ERROR', reason: '내부 오류입니다.', next_action: null, data: {} } };
  }
}

async function dispatch(argv: readonly string[], rt: Runtime, env: Readonly<Record<string, string | undefined>>): Promise<CliOutcome> {
  const { values: v, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  const [cmd, sub, sub2] = positionals;
  const deps: ExecDeps = rt.deps;
  const home = qhHome(env);

  const owner = async (account: string | null, action: string): Promise<OwnerAuth> =>
    authenticateOwner(deps, readTokenFile(ownerTokenPath(env, v['owner-token-file'])), account, action);

  switch (cmd) {
    case 'init': {
      if (v.fixture !== 'core-v1') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', '--fixture core-v1 is required', { field: 'fixture' });
      const viewerFile = v['viewer-token-file'] ?? env['QH_VIEWER_TOKEN_FILE'];
      let viewerToken: string | undefined;
      if (viewerFile !== undefined) {
        viewerToken = readFileSync(viewerFile, 'utf8').trim();
        if (!VIEWER_RE.test(viewerToken)) throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'viewer token has an invalid format', { field: 'viewer_token' });
      }
      const ownerToken = newToken();
      const created = await rt.initFixture({ ownerTokenSha256: sha256Token(ownerToken), ...(viewerToken === undefined ? {} : { viewerToken }) });
      if (!created) throw reject('IMPORT_CONFLICT', 'the database is already initialised; tokens were not replaced', {});
      writeSecret(`${home}/owner.token`, ownerToken);
      let viewerPath: string | null = null;
      if (viewerToken === undefined) {
        const generated = newToken();
        await rt.oms.addViewer(sha256Token(generated), (await deps.store.accounts()).map((a) => a.accountId), deps.clock.now());
        writeSecret(`${home}/viewer.token`, generated);
        viewerPath = `${home}/viewer.token`;
      }
      await rt.oms.audit({ occurredAt: deps.clock.now(), actorType: 'SYSTEM', actorId: null, action: 'init', accountId: null, targetType: 'database', targetId: 'core-v1', outcome: 'ALLOWED', reasonCode: null, details: {} });
      return ok({ owner_token_file: `${home}/owner.token`, viewer_token_file: viewerPath, session: 'STOPPED', accounts: (await deps.store.accounts()).map((a) => a.accountId) });
    }

    case 'seed': {
      const auth = await owner(null, 'seed');
      const name = need(v.scenario, 'scenario');
      if (!SCENARIO_RE.test(name)) throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'invalid scenario name', { field: 'scenario' });
      const url = new URL(`../../fixtures/scenarios/${name}.json`, import.meta.url);
      if (!existsSync(url)) throw reject('NOT_FOUND', `no scenario named ${name}`, { scenario: name });
      const report = await runScenario({ deps, broker: rt.broker, core: rt.core, auth, setClock: (ms) => rt.setClock(ms), putQuote: (o) => rt.putQuote(o) }, parseScenario(JSON.parse(readFileSync(url, 'utf8'))));
      return ok({ scenario: report.name, steps: report.steps, labels: report.labels });
    }

    case 'clock': {
      const auth = sub === 'show' ? undefined : await owner(null, 'clock');
      if (sub === 'set') await rt.setClock(parseInstant(need(positionals[2], 'iso')));
      else if (sub === 'advance') {
        const m = /^([0-9]{1,6})([smhd])$/.exec(need(positionals[2], 'duration'));
        if (m?.[1] === undefined || m[2] === undefined) throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'duration looks like 90s, 15m, 2h or 1d', { field: 'duration' });
        const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd'];
        await rt.setClock(deps.clock.now() + parseInt(m[1], 10) * unit);
      } else if (sub !== 'show') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh clock show | set <iso> | advance <duration>');
      void auth;
      return ok({ now: formatInstant(deps.clock.now()) });
    }

    case 'auth': {
      if (sub === 'rotate') {
        const account = need(v.account, 'account');
        const auth = await owner(account, 'auth.rotate');
        const token = newToken();
        const r = await rt.oms.rotateOwner(account, auth.principalId, sha256Token(token), deps.clock.now());
        writeSecret(ownerTokenPath(env, v['owner-token-file']), token);
        await rt.oms.audit({ occurredAt: deps.clock.now(), actorType: 'PRINCIPAL', actorId: auth.principalId, action: 'auth.rotate', accountId: account, targetType: 'account', targetId: account, outcome: 'ALLOWED', reasonCode: null, details: { generation: String(r.authorityGeneration), invalidated: String(r.invalidatedApprovalIds.length) } });
        return ok({ account_id: account, authority_generation: r.authorityGeneration, invalidated_approvals: [...r.invalidatedApprovalIds] });
      }
      if (sub === 'viewer' && (sub2 === 'add' || sub2 === 'revoke')) {
        const auth = await owner(null, `auth.viewer.${sub2}`);
        const path = need(v['token-file'], 'token-file');
        const token = readFileSync(path, 'utf8').trim();
        if (!VIEWER_RE.test(token)) throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'viewer token has an invalid format', { field: 'viewer_token' });
        const sha = sha256Token(token);
        const me = await rt.oms.principalBySha(sha256Token(readTokenFile(ownerTokenPath(env, v['owner-token-file'])) ?? ''));
        const audit = (action: string, principalId: string, outcome: 'ALLOWED' | 'REJECTED', code: string | null) =>
          rt.oms.audit({ occurredAt: deps.clock.now(), actorType: 'PRINCIPAL', actorId: auth.principalId, action, accountId: null, targetType: 'principal', targetId: principalId, outcome, reasonCode: code, details: { sha256_prefix: sha.slice(0, 8) } });
        if (sub2 === 'revoke') {
          const r = await rt.oms.revokeViewer(sha, deps.clock.now());
          if (r === undefined) {
            await audit('auth.viewer.revoke', 'unknown', 'REJECTED', 'VIEWER_TOKEN_NOT_FOUND');
            throw reject('VIEWER_TOKEN_NOT_FOUND', 'no active viewer is registered for this token');
          }
          await audit('auth.viewer.revoke', r.principalId, 'ALLOWED', null);
          return ok({ principal_id: r.principalId });
        }
        const existing = await rt.oms.principalBySha(sha);
        if (existing?.role === 'OWNER') {
          await audit('auth.viewer.add', existing.principalId, 'REJECTED', 'AUTH_TOKEN_CONFLICT');
          throw reject('AUTH_TOKEN_CONFLICT', 'this token is already an owner token');
        }
        const mine = me?.accountIds ?? [];
        const targets = v.accounts === undefined ? mine : v.accounts.split(',').map((s) => s.trim()).filter((s) => s !== '');
        if (targets.some((t) => !mine.includes(t))) throw reject('ACCOUNT_MISMATCH', 'the owner does not control one of the accounts');
        const r = await rt.oms.addViewer(sha, targets, deps.clock.now());
        await audit('auth.viewer.add', r.principalId, 'ALLOWED', !r.created && r.addedAccounts.length === 0 ? 'VIEWER_TOKEN_ALREADY_REGISTERED' : null);
        if (!r.created && r.addedAccounts.length === 0) return ok({ principal_id: r.principalId, added_accounts: [] }, 'VIEWER_TOKEN_ALREADY_REGISTERED', 'the viewer token was already registered with this scope');
        return ok({ principal_id: r.principalId, added_accounts: [...r.addedAccounts] });
      }
      throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh auth rotate --account <id> | qh auth viewer add|revoke --token-file <path>');
    }

    case 'policy': {
      const account = need(v.account, 'account');
      const auth = await owner(account, `policy.${sub ?? ''}`);
      void auth;
      const raw: unknown = JSON.parse(readFileSync(need(v.file, 'file'), 'utf8'));
      if (sub === 'diff') {
        const p = await previewPolicyChange(deps, account, raw);
        return ok({ impact_hash: p.impactHash });
      }
      if (sub === 'apply') {
        const r = await applyPolicy(deps, account, raw, need(v['confirm-impact'], 'confirm-impact'));
        return ok({ policy_version_id: r.version.policyVersionId });
      }
      throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh policy diff|apply --account <id> --file <json>');
    }

    case 'rebalance': {
      const account = need(v.account, 'account');
      await owner(account, 'rebalance');
      const r = await generateBandCandidates(deps, account);
      return ok({ outcome: r.outcome.result, candidates: r.candidates.map((c) => ({ candidate_id: c.record.candidate.candidateId, hash: c.record.candidate.contentHash, created: c.created })) });
    }

    case 'candidate': {
      if (sub !== 'propose') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh candidate propose --account <id> --instrument <id> --side BUY|SELL --qty <n> --intent <key>');
      const account = need(v.account, 'account');
      await owner(account, 'candidate.propose');
      const r = await proposeManualCandidate(deps, account, { instrumentId: need(v.instrument, 'instrument'), side: v.side, quantity: v.qty, intent: v.intent });
      const c = r.candidates[0]?.record.candidate;
      if (c === undefined) throw reject(r.outcome.reasons[0]?.code ?? 'REBALANCE_BELOW_MIN_TRADE', 'no candidate was created', {});
      return ok({ candidate_id: c.candidateId, hash: c.contentHash, policy_version: c.policyVersionId, action: c.side, qty: c.quantity.toString(), expires_at: formatInstant(c.expiresAt), created: r.candidates[0]?.created ?? false });
    }

    case 'approve': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'approve');
      const r = await approveCandidate(deps, auth, {
        accountId: account,
        candidateId: need(v.candidate, 'candidate'),
        environment: need(v.env, 'env'),
        candidateHash: need(v.hash, 'hash'),
        policyVersionId: need(v['policy-version'], 'policy-version'),
        action: need(v.action, 'action'),
        quantity: qtyOf(need(v.qty, 'qty')),
        validUntil: v['valid-until'] === undefined ? null : parseInstant(v['valid-until']),
      });
      return ok({ approval_id: r.approvalId, status: 'APPROVED', valid_until: formatInstant(r.validUntil), authority_generation: r.authorityGeneration });
    }

    case 'deny': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'deny');
      const r = await denyCandidate(deps, auth, { accountId: account, candidateId: need(v.candidate, 'candidate'), reason: need(v.reason, 'reason') });
      return ok({ approval_id: r.approvalId, status: 'DENIED' });
    }

    case 'revoke': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'revoke');
      const r = await revokeApproval(deps, auth, { accountId: account, approvalId: need(v.approval, 'approval') });
      return ok({ approval_id: r.approvalId, status: 'REVOKED' });
    }

    case 'execute':
    case 'run': {
      const account = need(v.account, 'account');
      const auth = await owner(account, cmd === 'run' ? 'run' : 'execute');
      if (cmd === 'run' && v.approval === undefined) {
        // 계약의 `qh run`: 판단까지만 하고 승인 단계에서 멈춘다.
        const r = await generateBandCandidates(deps, account);
        return ok({ outcome: r.outcome.result, awaiting_approval: r.candidates.map((c) => ({ candidate_id: c.record.candidate.candidateId, approve: `qh approve --candidate ${c.record.candidate.candidateId} --account ${account} --env SYNTHETIC --hash ${c.record.candidate.contentHash} --policy-version ${c.record.candidate.policyVersionId} --action ${c.record.candidate.side} --qty ${c.record.candidate.quantity}` })) });
      }
      const r = await executeApproval(deps, auth, { accountId: account, approvalId: need(v.approval, 'approval') });
      const data: Json = { intent_id: r.intentId, approval_id: r.approvalId, status: r.status, broker_outcome: r.brokerOutcome };
      if (r.brokerOutcome === 'REJECTED') return { exitCode: 4, result: { ok: false, code: 'BROKER_REJECTED', reason: 'the synthetic broker rejected the order', next_action: null, data } };
      if (r.brokerOutcome === 'UNKNOWN') {
        return { exitCode: 6, result: { ok: false, code: 'ORDER_STATE_UNKNOWN', reason: `submission outcome is unknown (${r.reasonCode ?? 'no response'}); the reservation is kept and the order is never resubmitted`, next_action: '`qh reconcile --account <id>`로 조회해 해소하세요.', data } };
      }
      return ok(data);
    }

    case 'broker': {
      if (sub !== 'sync') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh broker sync --account <id>');
      const account = need(v.account, 'account');
      const auth = await owner(account, 'broker.sync');
      const r = await syncAccount(deps, auth, account);
      return ok({ orders: r.results.map((x) => ({ intent_id: x.intentId, status: x.status, applied_fills: x.appliedFills, query_failure: x.queryFailure })) });
    }

    case 'cancel': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'cancel');
      const r = await cancelIntent(deps, auth, { accountId: account, intentId: need(v.intent, 'intent') });
      return ok({ intent_id: r.intentId, cancel_id: r.cancelId, status: r.status, broker_ack: r.brokerAck });
    }

    case 'settle': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'settle');
      const r = await settleAccount(deps, auth, account);
      return ok({ settled: r.settled.map((s) => ({ event_id: s.eventId, amount: s.amount, currency: s.currency })), pending: r.pending });
    }

    case 'reconcile': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'reconcile');
      const r = await reconcileAccount(deps, auth, account);
      return ok({ recon_id: r.result.reconId, status: r.result.status, final: r.result.final, reasons: r.result.reasons.map((x) => x.code), unknown_orders: [...r.unknownOrders], sync_failures: [...r.syncFailures] });
    }

    case 'report': {
      const account = need(v.account, 'account');
      const auth = await owner(account, 'report');
      const inject = v['inject-delivery'];
      if (inject !== undefined && inject !== 'fail' && inject !== 'unknown') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', '--inject-delivery must be fail or unknown', { field: 'inject-delivery' });
      const dir = env['QH_REPORT_DIR'] ?? new URL('../../var/reports', import.meta.url).pathname;
      const r = await generateReport(deps, auth, {
        accountId: account,
        tradingDate: need(v.date, 'date'),
        sink: fileReportSink(dir),
        ...(inject === undefined ? {} : { injectDelivery: inject === 'fail' ? ('FAILED' as const) : ('UNKNOWN' as const) }),
      });
      const data: Json = {
        report_id: r.report.reportId,
        finality: r.report.finality,
        recon_id: r.report.reconId,
        delivery_status: r.report.deliveryStatus,
        file_path: r.filePath,
        session_stopped: r.sessionStopped,
        broker_calls: r.brokerCalls,
      };
      if (r.report.deliveryStatus !== 'DELIVERED') {
        return {
          exitCode: 6,
          result: {
            ok: false,
            code: 'REPORT_DELIVERY_FAILED',
            reason: 'the report could not be delivered; new submissions are stopped (this is not a trading failure and no order was resubmitted)',
            next_action: '전달 경로를 고친 뒤 `qh report`를 다시 실행하고, 대사가 READY일 때 `qh resume`으로 수동 재개하세요.',
            data,
          },
        };
      }
      return ok(data);
    }

    case 'stop': {
      const auth = await owner(null, 'stop');
      const s = await stopSession(deps, auth, v.reason ?? 'OPERATOR_STOP');
      return ok({ session: s.status });
    }

    case 'resume': {
      const auth = await owner(null, 'resume');
      const s = await resumeSession(deps, auth);
      return ok({ session: s.status });
    }

    case 'session': {
      await owner(null, 'session');
      const s = await loadOpsSession(deps);
      return ok({ status: s.status, accounts: s.accounts.map((a) => ({ account_id: a.accountId, reconciliation: a.reconciliation, open_orders: a.openOrders, unknown_orders: a.unknownOrders })) });
    }

    case 'synbroker': {
      if (sub !== 'plan') throw reject('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh synbroker plan --file <json>');
      await owner(null, 'synbroker.plan');
      const doc = JSON.parse(readFileSync(need(v.file, 'file'), 'utf8')) as {
        plans?: { op: PlanOp; match: string; fault: PlanFault; times?: number }[];
        scripts?: { match: string; fills: { fill_id: string; qty: string; price: string; fee: string; late?: boolean }[] }[];
        release?: { intent_id: string; count?: number }[];
      };
      for (const p of doc.plans ?? []) await rt.broker.addPlan(p.op, p.match, p.fault, p.times ?? 1);
      for (const s of doc.scripts ?? []) await rt.broker.addScript(s.match, s.fills.map((f) => ({ fillId: f.fill_id, quantity: f.qty, price: f.price, fee: f.fee, late: f.late === true })));
      let released = 0;
      for (const r of doc.release ?? []) released += await rt.broker.releaseFills(r.intent_id, r.count ?? 1);
      return ok({ plans: doc.plans?.length ?? 0, scripts: doc.scripts?.length ?? 0, released });
    }

    default:
      throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'usage: qh <init|seed|clock|auth|policy|rebalance|candidate|approve|deny|revoke|execute|run|broker|cancel|settle|reconcile|report|stop|resume|session|synbroker> …', { field: 'command' });
  }
}
