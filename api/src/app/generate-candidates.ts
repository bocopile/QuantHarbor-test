// 후보 생성 유스케이스: 밴드 리밸런싱(BAND)과 수동 의도(MANUAL). 같은 (계좌, 정책 버전, slot, 의도)면 후보 ID가 하나다(AC-15).
// 규칙 계산은 domain에 있고 여기는 읽기 · 조립 · 저장만 한다. BLOCKED·NONE 결과도 판단 기록으로 남아 이유가 조회된다.
// 승인·주문은 M4(보호 CLI)이고 후보를 만든다고 주문이 나가지는 않는다.
import { buildCandidate, bandIntentKey, decisionIdOf, effectiveStatus, manualIntentKey, marketSnapshotHash, type Candidate, type CandidateRecord } from '../domain/candidate.ts';
import { analysisSlotStart, type Instant } from '../domain/clock.ts';
import { economicHash } from '../domain/canonical.ts';
import { Decimal, Quantity, type CurrencyCode } from '../domain/decimal.ts';
import { DomainError } from '../domain/errors.ts';
import type { QuoteReasonCode } from '../domain/market-data.ts';
import type { PolicyVersion } from '../domain/policy.ts';
import {
  decideBand,
  evaluateLeg,
  policyPreflight,
  type BandDecision,
  type DecisionReason,
  type Leg,
  type Side,
  type SleeveContext,
  type SleeveValuation,
} from '../domain/rebalance.ts';
import { formatAmount, formatWeight } from '../domain/valuation.ts';
import type { DecisionRecord } from './ports.ts';
import { NotFoundError, snapshotAccount, type AccountSnapshot, type AppDeps } from './services.ts';

export interface GeneratedCandidate {
  readonly record: CandidateRecord;
  /** false면 같은 후보가 이미 있어 새로 만들지 않았다(같은 slot 재실행, 또는 같은 의도의 활성 후보가 남아 있음). */
  readonly created: boolean;
}

export interface GenerationResult {
  readonly trigger: 'BAND' | 'MANUAL';
  /** 활성 정책이 없으면 null(판단 기록을 남기지 않는다). */
  readonly decision: DecisionRecord | null;
  readonly outcome: BandDecision;
  readonly candidates: readonly GeneratedCandidate[];
}

const reason = (code: DecisionReason['code'], detail: Record<string, string> = {}): DecisionReason => ({ code, detail });

const EMPTY_OUTCOME = (result: BandDecision['result'], reasons: readonly DecisionReason[], legs: readonly Leg[] = []): BandDecision => ({
  result,
  reasons,
  totalAssets: null,
  weights: [],
  maxAbsDeviation: null,
  turnover: null,
  legs,
});

async function activePolicy(deps: AppDeps, accountId: string): Promise<PolicyVersion | undefined> {
  const h = await deps.store.policyHistory(accountId);
  return h.versions.find((v) => v.policyVersionId === h.activeVersionId);
}

interface Sleeve {
  readonly snap: AccountSnapshot;
  readonly ctx: SleeveContext;
  readonly valuation: SleeveValuation;
}

async function loadSleeve(deps: AppDeps, accountId: string, version: PolicyVersion): Promise<Sleeve> {
  const account = await deps.store.account(accountId);
  if (account === undefined) throw new NotFoundError('account');
  const p = version.content;
  const cur: CurrencyCode = p.sleeveCurrency;
  const snap = await snapshotAccount(deps, account, { extraInstruments: p.universe, cashFloor: { ...account.cashFloor, [cur]: p.cashFloor } });
  const cash = snap.valuation.cash.find((c) => c.currency === cur);
  const settled = cash?.settledCash ?? Decimal.ZERO;
  const unsettled = cash?.unsettledProceeds ?? Decimal.ZERO;
  const mine = snap.valuation.positions.filter((x) => x.currency === cur);
  const sleeve = snap.valuation.sleeves.find((x) => x.currency === cur);

  const ctx: SleeveContext = {
    policy: p,
    now: snap.now,
    catalog: deps.catalog,
    calendar: deps.calendar,
    cash: { settled, unsettled, reserved: cash?.reserved ?? Decimal.ZERO },
    nextSettlementAt: snap.ledger.nextSettlementAt.get(cur) ?? null,
    otherCurrencyCash: snap.valuation.cash.some((c) => c.currency !== cur && c.settledCash.sign() > 0),
    holdings: new Map(mine.map((x) => [x.instrumentId, { quantity: x.quantity, reservedQuantity: x.reservedQuantity }])),
    quotes: snap.quotes,
  };

  let valuation: SleeveValuation;
  if (sleeve === undefined || sleeve.totalAssets.state === 'UNKNOWN') {
    const causes: DecisionReason[] = [];
    for (const x of mine) {
      if (x.marketValue.state === 'UNKNOWN' && x.marketValue.reason.startsWith('QUOTE_')) {
        causes.push(reason(x.marketValue.reason as QuoteReasonCode, { instrument_id: x.instrumentId }));
      }
    }
    valuation = { kind: 'UNKNOWN', causes };
  } else {
    const holdings = new Map<string, Decimal>();
    for (const x of mine) if (x.marketValue.state === 'READY') holdings.set(x.instrumentId, x.marketValue.value);
    valuation = { kind: 'READY', total: sleeve.totalAssets.value, cashValue: settled.add(unsettled), holdings };
  }
  return { snap, ctx, valuation };
}

function outcomeHash(o: BandDecision): string {
  return economicHash({
    result: o.result,
    reasons: o.reasons.map((r) => ({ code: r.code, detail: { ...r.detail } })),
    total_assets: o.totalAssets,
    legs: o.legs.map((l) => ({ instrument_id: l.instrumentId, side: l.side, quantity: l.quantity.toString(), status: l.status, reasons: l.reasons.map((r) => r.code) })),
  });
}

/** 같은 정책 버전·의도의 활성(미만료) 후보가 이미 있으면 그것을 쓴다(slot이 달라도 같은 의도를 겹쳐 만들지 않는다). */
function findLiveIntent(records: readonly CandidateRecord[], policyVersionId: string, intentKey: string, now: Instant): CandidateRecord | undefined {
  return records.find((r) => r.candidate.policyVersionId === policyVersionId && r.candidate.intentKey === intentKey && effectiveStatus(r, now).status === 'ACTIVE');
}

async function materialize(
  deps: AppDeps,
  sleeve: Sleeve,
  version: PolicyVersion,
  trigger: 'BAND' | 'MANUAL',
  outcome: BandDecision,
  intentKeyOf: (leg: Leg) => string,
  rationaleOf: (leg: Leg) => Record<string, unknown>,
): Promise<GenerationResult> {
  const { snap } = sleeve;
  const accountId = snap.account.accountId;
  const slotStart = analysisSlotStart(snap.now, deps.settings);
  const decisionId = decisionIdOf(accountId, version.policyVersionId, slotStart, trigger, outcomeHash(outcome));
  const snapshotHash = marketSnapshotHash(version.content.universe.map((id) => snap.quotes.get(id)).filter((q) => q !== undefined));

  const existing = await deps.store.candidates(accountId);
  // 판단(decision)을 먼저 남긴다: 후보가 decision_id를 참조한다(DB 외래 키). 후보 ID는 put 전에 정해지므로 candidateIds는 같다.
  const plan: ({ readonly live: CandidateRecord } | { readonly fresh: Candidate })[] = [];
  for (const leg of outcome.legs) {
    if (leg.status !== 'CANDIDATE') continue;
    const intentKey = intentKeyOf(leg);
    const live = findLiveIntent(existing, version.policyVersionId, intentKey, snap.now);
    if (live !== undefined) {
      plan.push({ live });
      continue;
    }
    plan.push({
      fresh: buildCandidate({
        accountId,
        decisionId,
        leg,
        intentKey,
        currency: version.content.sleeveCurrency,
        policyVersionId: version.policyVersionId,
        policyHash: version.contentHash,
        marketSnapshotHash: snapshotHash,
        ledgerSeq: snap.ledger.lastSeq,
        rationale: rationaleOf(leg),
        slotStart,
        now: snap.now,
        ttlMinutes: deps.settings.candidateTtlMinutes,
        calendar: deps.calendar,
      }),
    });
  }

  const decision = await deps.store.putDecisionIfAbsent({
    decisionId,
    accountId,
    policyVersionId: version.policyVersionId,
    slotStart,
    trigger,
    outcome,
    ledgerSeq: snap.ledger.lastSeq,
    marketSnapshotHash: snapshotHash,
    candidateIds: plan.map((p) => ('live' in p ? p.live.candidate.candidateId : p.fresh.candidateId)).sort(),
    createdAt: snap.now,
  });
  const made: GeneratedCandidate[] = [];
  for (const p of plan) made.push('live' in p ? { record: p.live, created: false } : await deps.store.putCandidateIfAbsent(p.fresh));
  return { trigger, decision, outcome, candidates: made };
}

/**
 * 지금 slot의 밴드 판단을 하고 후보를 만든다(`qh rebalance`).
 * 허용 폭 이내 → NONE, 이탈 → 다리마다 CANDIDATE 또는 BLOCKED. 같은 slot에서 다시 불러도 같은 후보 ID를 돌려준다.
 */
export async function generateBandCandidates(deps: AppDeps, accountId: string): Promise<GenerationResult> {
  if ((await deps.store.account(accountId)) === undefined) throw new NotFoundError('account');
  const version = await activePolicy(deps, accountId);
  if (version === undefined) return { trigger: 'BAND', decision: null, outcome: EMPTY_OUTCOME('BLOCKED', [reason('POLICY_NOT_ACTIVE')]), candidates: [] };

  const sleeve = await loadSleeve(deps, accountId, version);
  const outcome = decideBand(sleeve.ctx, sleeve.valuation);
  const p = version.content;
  const cur = p.sleeveCurrency;
  const rationaleOf = (leg: Leg): Record<string, unknown> => {
    const row = outcome.weights.find((w) => w.key === leg.instrumentId);
    return {
      trigger: 'BAND',
      rule: 'ABS_BAND_EXCLUSIVE',
      band: formatWeight(p.rebalance.band),
      turnover_cap: formatWeight(p.rebalance.turnoverCap),
      total_assets: outcome.totalAssets === null ? null : formatAmount(outcome.totalAssets, cur),
      max_abs_deviation: outcome.maxAbsDeviation === null ? null : formatWeight(outcome.maxAbsDeviation),
      turnover: outcome.turnover === null ? null : formatWeight(outcome.turnover),
      target_weight: row?.target === undefined || row.target === null ? null : formatWeight(row.target),
      actual_weight: row === undefined ? null : formatWeight(row.actual),
      deviation: row?.deviation === undefined || row.deviation === null ? null : formatWeight(row.deviation),
      gap_amount: row?.gap === undefined || row.gap === null ? null : formatAmount(row.gap, cur),
    };
  };
  return materialize(deps, sleeve, version, 'BAND', outcome, (leg) => bandIntentKey(leg.instrumentId, leg.side), rationaleOf);
}

export interface ManualIntent {
  readonly instrumentId: string;
  readonly side: unknown;
  readonly quantity: unknown;
  /** 같은 slot 안에서 같은 의도를 가리키는 키(`qh candidate propose --intent`). */
  readonly intent: unknown;
}

const INTENT_RE = /^[A-Za-z0-9:._-]{1,64}$/;

/**
 * 수동 의도 후보(`qh candidate propose`). 수량을 자동으로 줄이지 않는다: 가용금이 모자라면 BLOCKED이고
 * 이유에 지금 살 수 있는 최대 수량(max_affordable_qty)만 적는다(AC-13).
 */
export async function proposeManualCandidate(deps: AppDeps, accountId: string, input: ManualIntent): Promise<GenerationResult> {
  if ((await deps.store.account(accountId)) === undefined) throw new NotFoundError('account');
  if (input.side !== 'BUY' && input.side !== 'SELL') throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'side: BUY or SELL required', { field: 'side' });
  if (typeof input.intent !== 'string' || !INTENT_RE.test(input.intent)) throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'intent: invalid', { field: 'intent' });
  const side: Side = input.side;
  const quantity = Quantity.parse(input.quantity, deps.catalog.get(input.instrumentId)?.lotSize ?? 1n).units;
  if (quantity <= 0n) throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'quantity: must be > 0', { field: 'quantity' });
  const intent = input.intent;

  const version = await activePolicy(deps, accountId);
  if (version === undefined) return { trigger: 'MANUAL', decision: null, outcome: EMPTY_OUTCOME('BLOCKED', [reason('POLICY_NOT_ACTIVE')]), candidates: [] };

  const sleeve = await loadSleeve(deps, accountId, version);
  const pre = policyPreflight(sleeve.ctx);
  let outcome: BandDecision;
  if (pre.length > 0) {
    outcome = EMPTY_OUTCOME('BLOCKED', pre);
  } else {
    const p = version.content;
    const funding = { settledRemaining: sleeve.ctx.cash.settled.sub(sleeve.ctx.cash.reserved).sub(p.cashFloor), pending: sleeve.ctx.cash.unsettled };
    const leg = evaluateLeg(sleeve.ctx, { instrumentId: input.instrumentId, side, quantity }, funding);
    outcome = EMPTY_OUTCOME(leg.status, leg.reasons, [leg]);
  }
  return materialize(deps, sleeve, version, 'MANUAL', outcome, () => manualIntentKey(intent), () => ({ trigger: 'MANUAL', intent }));
}
