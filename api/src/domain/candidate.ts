// 후보: 불변 필드 · 멱등 ID · 만료 · 상태(FR-13, AC-15, ADR-11).
// 후보는 수량·가격 상한·비용 상한·통화·정책/시장/원장 버전·근거·hash를 만든 뒤 바꿀 수 없다. 상태 열(status)만 저장소에서 바뀐다.
import { economicHash, sha256Hex, canonicalize } from './canonical.ts';
import { formatInstant, type Instant } from './clock.ts';
import { Decimal, type CurrencyCode } from './decimal.ts';
import type { MarketCalendar } from './calendar.ts';
import type { QuoteView } from './market-data.ts';
import type { Leg, Side } from './rebalance.ts';
import { DomainError } from './errors.ts';

export type CandidateStatus = 'ACTIVE' | 'EXPIRED' | 'INVALIDATED' | 'DENIED' | 'CONSUMED';
export const CANDIDATE_STATUSES: readonly CandidateStatus[] = ['ACTIVE', 'EXPIRED', 'INVALIDATED', 'DENIED', 'CONSUMED'];

/** 의도 키: 같은 (계좌, 정책 버전, slot, 의도)면 같은 후보다. BAND는 종목·방향, 수동은 사용자가 정한 키. */
export const bandIntentKey = (instrumentId: string, side: Side): string => `BAND:${instrumentId}:${side}`;
export const manualIntentKey = (key: string): string => `MANUAL:${key}`;

export interface Candidate {
  readonly candidateId: string;
  readonly decisionId: string;
  readonly accountId: string;
  readonly environment: 'SYNTHETIC';
  readonly instrumentId: string;
  readonly side: Side;
  readonly quantity: bigint;
  readonly limitPrice: Decimal;
  readonly feeCap: Decimal;
  /** BUY: 수량 × 상한 가격 + 수수료 상한. SELL은 null. */
  readonly reservationAmount: Decimal | null;
  readonly currency: CurrencyCode;
  readonly policyVersionId: string;
  readonly policyHash: string;
  readonly marketSnapshotHash: string;
  readonly ledgerSeq: number;
  /** 문자열만 든 JSON 객체(금액·비중은 decimal 문자열). */
  readonly rationale: Readonly<Record<string, unknown>>;
  readonly contentHash: string;
  readonly intentKey: string;
  readonly slotStart: Instant;
  readonly createdAt: Instant;
  readonly expiresAt: Instant;
}

export interface CandidateRecord {
  readonly candidate: Candidate;
  readonly status: CandidateStatus;
  readonly statusReason: string | null;
  readonly statusAt: Instant | null;
}

/** "CND-" + sha256(canonical{account_id, policy_version_id, slot_start, intent_key})[0:24] (ADR-11). */
export function candidateIdOf(args: { accountId: string; policyVersionId: string; slotStart: Instant; intentKey: string }): string {
  const text = canonicalize({ account_id: args.accountId, policy_version_id: args.policyVersionId, slot_start: formatInstant(args.slotStart), intent_key: args.intentKey });
  return `CND-${sha256Hex(text).slice(0, 24)}`;
}

export const decisionIdOf = (accountId: string, policyVersionId: string, slotStart: Instant, trigger: string, outcomeHash: string): string =>
  `DEC-${sha256Hex(canonicalize({ account_id: accountId, policy_version_id: policyVersionId, slot_start: formatInstant(slotStart), trigger, outcome: outcomeHash })).slice(0, 24)}`;

/** 이 후보가 쓴 시세 스냅샷의 hash(종목별 상태·가격·기준 시각). */
export function marketSnapshotHash(quotes: readonly QuoteView[]): string {
  const rows = [...quotes]
    .sort((a, b) => (a.instrumentId < b.instrumentId ? -1 : a.instrumentId > b.instrumentId ? 1 : 0))
    .map((q) => ({ instrument_id: q.instrumentId, state: q.state, price: q.price, as_of: q.asOf === null ? null : formatInstant(q.asOf), source_id: q.sourceId }));
  return economicHash({ quotes: rows });
}

export interface BuildCandidateArgs {
  readonly accountId: string;
  readonly decisionId: string;
  readonly leg: Leg;
  readonly intentKey: string;
  readonly currency: CurrencyCode;
  readonly policyVersionId: string;
  readonly policyHash: string;
  readonly marketSnapshotHash: string;
  readonly ledgerSeq: number;
  readonly rationale: Readonly<Record<string, unknown>>;
  readonly slotStart: Instant;
  readonly now: Instant;
  readonly ttlMinutes: number;
  readonly calendar: MarketCalendar;
}

/** CANDIDATE 다리에서 불변 후보를 만든다. 만료 = min(생성 + TTL, 그날 정규장 종료). */
export function buildCandidate(a: BuildCandidateArgs): Candidate {
  const { leg } = a;
  if (leg.status !== 'CANDIDATE' || leg.market === null || leg.limitPrice === null || leg.feeCap === null || leg.quantity <= 0n) {
    throw new DomainError('INSTRUMENT_UNKNOWN', 'only a CANDIDATE leg can become a candidate', { instrument_id: leg.instrumentId });
  }
  const expiresAt = a.calendar.candidateExpiresAt(leg.market, a.now, a.ttlMinutes);
  const reservationAmount = leg.side === 'BUY' ? leg.limitPrice.mul(decimalOf(leg.quantity)).add(leg.feeCap) : null;
  const candidateId = candidateIdOf({ accountId: a.accountId, policyVersionId: a.policyVersionId, slotStart: a.slotStart, intentKey: a.intentKey });
  const contentHash = economicHash({
    account_id: a.accountId,
    environment: 'SYNTHETIC',
    instrument_id: leg.instrumentId,
    side: leg.side,
    quantity: leg.quantity.toString(),
    limit_price: leg.limitPrice,
    fee_cap: leg.feeCap,
    currency: a.currency,
    policy_version_id: a.policyVersionId,
    policy_hash: a.policyHash,
    market_snapshot_hash: a.marketSnapshotHash,
    ledger_seq: a.ledgerSeq,
    rationale: a.rationale,
    intent_key: a.intentKey,
    slot_start: formatInstant(a.slotStart),
    expires_at: formatInstant(expiresAt),
  });
  return deepFreeze({
    candidateId,
    decisionId: a.decisionId,
    accountId: a.accountId,
    environment: 'SYNTHETIC',
    instrumentId: leg.instrumentId,
    side: leg.side,
    quantity: leg.quantity,
    limitPrice: leg.limitPrice,
    feeCap: leg.feeCap,
    reservationAmount,
    currency: a.currency,
    policyVersionId: a.policyVersionId,
    policyHash: a.policyHash,
    marketSnapshotHash: a.marketSnapshotHash,
    ledgerSeq: a.ledgerSeq,
    rationale: a.rationale,
    contentHash,
    intentKey: a.intentKey,
    slotStart: a.slotStart,
    createdAt: a.now,
    expiresAt,
  });
}

const decimalOf = (units: bigint): Decimal => Decimal.of(units, 0);

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** 저장된 상태가 ACTIVE여도 만료 시각(포함)이 지났으면 EXPIRED로 읽는다. */
export function effectiveStatus(rec: CandidateRecord, now: Instant): { status: CandidateStatus; reason: string | null } {
  if (rec.status === 'ACTIVE' && now >= rec.candidate.expiresAt) return { status: 'EXPIRED', reason: 'CANDIDATE_EXPIRED' };
  return { status: rec.status, reason: rec.statusReason };
}

export function newRecord(candidate: Candidate): CandidateRecord {
  return Object.freeze({ candidate, status: 'ACTIVE', statusReason: null, statusAt: null });
}
