// append-only 원장 사건과 재생(FR-02·FR-06·FR-21, CORE-02, AC-6·7·8, ADR-07).
// 사건은 경제 사실의 기록이다. 수정·삭제 경로는 없고, 같은 event_id는 같은 payload일 때만 효과 0으로 받는다.
import { economicHash } from './canonical.ts';
import { formatInstant, parseInstant, type Instant } from './clock.ts';
import { CURRENCY_EXPONENT, Decimal, parseCurrency, Quantity, type CurrencyCode } from './decimal.ts';
import { DomainError } from './errors.ts';
import type { InstrumentCatalog } from './instruments.ts';
import { assertExactKeys, isPlainObject } from './validate.ts';

/** CORE가 받는 사건 유형. 배당·분할·환전·세금·정정은 받지 않는다(LEDGER_EVENT_TYPE_UNSUPPORTED). */
export const SUPPORTED_EVENT_TYPES = ['BASELINE_CASH', 'BASELINE_POSITION', 'DEPOSIT', 'WITHDRAWAL', 'TRADE', 'FEE', 'SETTLEMENT'] as const;
export type LedgerEventType = (typeof SUPPORTED_EVENT_TYPES)[number];
export type CostStatus = 'KNOWN' | 'UNKNOWN' | 'NOT_APPLICABLE';

export interface NewLedgerEvent {
  readonly accountId: string;
  readonly eventId: string;
  readonly eventType: LedgerEventType;
  readonly currency: CurrencyCode;
  readonly settledCashDelta: Decimal;
  readonly unsettledCashDelta: Decimal;
  readonly instrumentId: string | null;
  readonly quantityDelta: bigint;
  /** 포지션 원가 증가분. null이면 모름(UNKNOWN)이거나 해당 없음(costStatus로 구분). */
  readonly costDelta: Decimal | null;
  readonly costStatus: CostStatus;
  readonly settleAt: Instant | null;
  readonly economicAt: Instant;
  readonly recordedAt: Instant;
  readonly sourceRef: string;
  readonly parentRef: string | null;
  readonly payloadHash: string;
}

export interface LedgerEvent extends NewLedgerEvent {
  readonly seq: number;
}

/** DEPOSIT·WITHDRAWAL은 외부 현금흐름이다. 투자 성과(수익)에 넣지 않는다(AC-8). */
export function isCashflowEvent(e: Pick<NewLedgerEvent, 'eventType'>): boolean {
  return e.eventType === 'DEPOSIT' || e.eventType === 'WITHDRAWAL';
}

// ------------------------------------------------------------------ 입력 해석

const EVENT_ID_RE = /^[A-Za-z0-9:._-]{1,100}$/;
const SOURCE_REF_RE = /^[A-Za-z0-9:._/ -]{1,100}$/;

function missing(field: string, why: string): never {
  throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', `${field}: ${why}`, { field });
}

function reqString(o: Record<string, unknown>, field: string, re: RegExp): string {
  const v = o[field];
  if (typeof v !== 'string' || !re.test(v)) return missing(field, 'invalid');
  return v;
}

/** 통화 표시 자릿수보다 가는 금액은 받지 않는다(조용히 반올림하지 않는다). */
function cashAmount(v: unknown, currency: CurrencyCode, field: string): Decimal {
  if (v === undefined) return Decimal.ZERO.rescale(CURRENCY_EXPONENT[currency], 'DOWN');
  const d = Decimal.parse(v);
  const exp = CURRENCY_EXPONENT[currency];
  if (d.scale > exp) {
    const r = d.rescale(exp, 'DOWN');
    if (!r.eq(d)) throw new DomainError('DECIMAL_SCALE_EXCEEDED', `${field}: finer than ${currency} precision`, { field });
    return r;
  }
  return d.rescale(exp, 'DOWN');
}

function optInstant(v: unknown): Instant | null {
  return v === undefined || v === null ? null : parseInstant(v);
}

export interface ParseContext {
  readonly catalog: InstrumentCatalog;
  readonly now: Instant;
}

function requireInstrument(ctx: ParseContext, o: Record<string, unknown>, currency: CurrencyCode): string {
  const id = o['instrument_id'];
  if (typeof id !== 'string' || id === '') return missing('instrument_id', 'required');
  const inst = ctx.catalog.get(id);
  if (inst === undefined || inst.supportStatus === 'UNKNOWN') {
    throw new DomainError('INSTRUMENT_UNKNOWN', 'instrument is not in the catalog', { instrument_id: id });
  }
  if (inst.currency !== currency) {
    throw new DomainError('CURRENCY_MISMATCH', `instrument currency ${String(inst.currency)} vs event ${currency}`, { instrument_id: id });
  }
  return id;
}

function forbid(o: Record<string, unknown>, fields: readonly string[], type: string): void {
  for (const f of fields) {
    if (o[f] !== undefined) missing(f, `not allowed for ${type}`);
  }
}

/**
 * 원장 사건 입력(JSON)을 해석한다. 미지원 유형은 다른 필드를 보기 전에 거부한다.
 * 같은 경제 사실이면 "100"과 "100.00"처럼 쓰는 법이 달라도 같은 payload_hash가 나온다.
 */
export function parseLedgerEvent(accountId: string, raw: unknown, ctx: ParseContext): NewLedgerEvent {
  if (!isPlainObject(raw)) return missing('$', 'object expected');
  const type = raw['event_type'];
  if (typeof type !== 'string') return missing('event_type', 'required');
  if (!(SUPPORTED_EVENT_TYPES as readonly string[]).includes(type)) {
    const shown = /^[A-Za-z0-9_]{1,40}$/.test(type) ? type : 'invalid';
    throw new DomainError('LEDGER_EVENT_TYPE_UNSUPPORTED', `event type not supported in CORE: ${shown}`, { event_type: shown });
  }
  const eventType = type as LedgerEventType;
  const o = assertExactKeys(
    raw,
    ['event_id', 'event_type', 'currency', 'economic_at', 'source_ref'],
    ['settled_cash_delta', 'unsettled_cash_delta', 'instrument_id', 'quantity_delta', 'cost_delta', 'settle_at', 'parent_ref'],
  );
  const eventId = reqString(o, 'event_id', EVENT_ID_RE);
  const sourceRef = reqString(o, 'source_ref', SOURCE_REF_RE);
  const currency = parseCurrency(o['currency']);
  const economicAt = parseInstant(o['economic_at']);
  const settled = cashAmount(o['settled_cash_delta'], currency, 'settled_cash_delta');
  const unsettled = cashAmount(o['unsettled_cash_delta'], currency, 'unsettled_cash_delta');
  const qty = o['quantity_delta'] === undefined ? 0n : Quantity.parse(o['quantity_delta']).units;
  const settleAt = optInstant(o['settle_at']);
  const parentRef = o['parent_ref'] === undefined || o['parent_ref'] === null ? null : reqString(o, 'parent_ref', EVENT_ID_RE);
  const zero = Decimal.ZERO;

  let instrumentId: string | null = null;
  let costDelta: Decimal | null = null;
  let costStatus: CostStatus = 'NOT_APPLICABLE';

  const needZero = (field: string, d: Decimal) => {
    if (!d.isZero()) missing(field, `must be 0 for ${eventType}`);
  };
  const noInstrument = () => {
    if (o['instrument_id'] !== undefined && o['instrument_id'] !== null) missing('instrument_id', `not allowed for ${eventType}`);
  };

  switch (eventType) {
    case 'BASELINE_CASH':
      noInstrument();
      forbid(o, ['cost_delta', 'settle_at', 'parent_ref'], eventType);
      if (settled.sign() < 0) missing('settled_cash_delta', 'must be >= 0');
      needZero('unsettled_cash_delta', unsettled);
      if (qty !== 0n) missing('quantity_delta', 'must be 0');
      break;
    case 'BASELINE_POSITION': {
      instrumentId = requireInstrument(ctx, o, currency);
      forbid(o, ['settle_at', 'parent_ref'], eventType);
      needZero('settled_cash_delta', settled);
      needZero('unsettled_cash_delta', unsettled);
      if (qty < 0n) missing('quantity_delta', 'must be >= 0');
      const c = o['cost_delta'];
      if (c === undefined || c === null) {
        // 원가가 없으면 모른다(UNKNOWN). 0으로 만들지 않는다. 수량 0이면 알 원가가 없으므로 0으로 안다.
        costDelta = qty === 0n ? zero : null;
        costStatus = qty === 0n ? 'KNOWN' : 'UNKNOWN';
      } else {
        const d = Decimal.parse(c);
        if (d.sign() < 0 || (qty === 0n && !d.isZero())) missing('cost_delta', 'invalid for this quantity');
        costDelta = d;
        costStatus = 'KNOWN';
      }
      break;
    }
    case 'DEPOSIT':
    case 'WITHDRAWAL':
      noInstrument();
      forbid(o, ['cost_delta', 'settle_at'], eventType);
      needZero('unsettled_cash_delta', unsettled);
      if (qty !== 0n) missing('quantity_delta', 'must be 0');
      if (eventType === 'DEPOSIT' ? settled.sign() <= 0 : settled.sign() >= 0) {
        missing('settled_cash_delta', eventType === 'DEPOSIT' ? 'must be > 0' : 'must be < 0');
      }
      break;
    case 'TRADE':
      instrumentId = requireInstrument(ctx, o, currency);
      forbid(o, ['cost_delta'], eventType);
      if (qty === 0n) missing('quantity_delta', 'must not be 0');
      if (qty > 0n) {
        // 매수: 결제된 현금에서 바로 나가고 그 금액이 원가가 된다.
        needZero('unsettled_cash_delta', unsettled);
        if (settled.sign() >= 0) missing('settled_cash_delta', 'must be < 0 for a buy');
        if (settleAt !== null) missing('settle_at', 'not allowed for a buy');
        costDelta = settled.neg();
        costStatus = 'KNOWN';
      } else {
        // 매도: 대금은 결제 전까지 미결제(unsettled)다. 원가 감소는 재생이 평균원가로 계산한다.
        needZero('settled_cash_delta', settled);
        if (unsettled.sign() <= 0) missing('unsettled_cash_delta', 'must be > 0 for a sell');
        if (settleAt === null || settleAt <= economicAt) missing('settle_at', 'required and after economic_at for a sell');
      }
      break;
    case 'FEE': {
      forbid(o, ['cost_delta', 'settle_at'], eventType);
      if (qty !== 0n) missing('quantity_delta', 'must be 0');
      const fromSettled = settled.sign() < 0 && unsettled.isZero();
      const fromUnsettled = unsettled.sign() < 0 && settled.isZero();
      if (!fromSettled && !fromUnsettled) missing('settled_cash_delta', 'fee must reduce exactly one of settled or unsettled cash');
      if (o['instrument_id'] !== undefined && o['instrument_id'] !== null) instrumentId = requireInstrument(ctx, o, currency);
      if (instrumentId !== null && fromSettled) {
        costDelta = settled.neg(); // 매수 수수료는 원가에 포함(F01 장부원가 298)
        costStatus = 'KNOWN';
      }
      break;
    }
    case 'SETTLEMENT':
      noInstrument();
      forbid(o, ['cost_delta', 'settle_at'], eventType);
      if (qty !== 0n) missing('quantity_delta', 'must be 0');
      if (settled.sign() <= 0 || !unsettled.eq(settled.neg())) missing('settled_cash_delta', 'settlement must move a positive amount from unsettled to settled');
      if (parentRef === null) missing('parent_ref', 'required (the sell trade being settled)');
      break;
  }

  const payloadHash = economicHash({
    account_id: accountId,
    event_id: eventId,
    event_type: eventType,
    currency,
    settled_cash_delta: settled,
    unsettled_cash_delta: unsettled,
    instrument_id: instrumentId,
    quantity_delta: qty.toString(),
    cost_delta: costDelta,
    cost_status: costStatus,
    settle_at: settleAt === null ? null : formatInstant(settleAt),
    economic_at: formatInstant(economicAt),
    source_ref: sourceRef,
    parent_ref: parentRef,
  });

  return {
    accountId,
    eventId,
    eventType,
    currency,
    settledCashDelta: settled,
    unsettledCashDelta: unsettled,
    instrumentId,
    quantityDelta: qty,
    costDelta,
    costStatus,
    settleAt,
    economicAt,
    recordedAt: ctx.now,
    sourceRef,
    parentRef,
    payloadHash,
  };
}

/**
 * 합성 외부 입금·출금 관측(PF-17, AC-8)을 원장 사건으로 바꾼다. 실제 송금은 없고, 관측한 사실만 기록한다.
 * 관측이 완전하지 않으면(complete=false) 사건을 만들지 않는다 — 불완전한 관측으로 잔액을 늘리지 않는다.
 * 입출금은 투자 수익이 아니므로 원장에서 DEPOSIT·WITHDRAWAL로 구분해 둔다(isCashflowEvent).
 */
export function parseCashflowObservation(accountId: string, raw: unknown, ctx: ParseContext): NewLedgerEvent {
  const o = assertExactKeys(raw, ['event_id', 'kind', 'currency', 'amount', 'economic_at', 'source_ref', 'complete']);
  const kind = o['kind'];
  if (kind !== 'DEPOSIT' && kind !== 'WITHDRAWAL') return missing('kind', 'DEPOSIT or WITHDRAWAL');
  if (typeof o['complete'] !== 'boolean') return missing('complete', 'boolean required');
  if (!o['complete']) {
    throw new DomainError('OBSERVATION_INCOMPLETE', 'cashflow observation is incomplete; nothing was recorded', {
      event_id: String(o['event_id']).slice(0, 100),
    });
  }
  const amount = Decimal.parse(o['amount']);
  if (amount.sign() <= 0) return missing('amount', 'must be > 0');
  return parseLedgerEvent(
    accountId,
    {
      event_id: o['event_id'],
      event_type: kind,
      currency: o['currency'],
      settled_cash_delta: (kind === 'DEPOSIT' ? amount : amount.neg()).toString(),
      economic_at: o['economic_at'],
      source_ref: o['source_ref'],
    },
    ctx,
  );
}

// ------------------------------------------------------------------ 재생

export interface CashState {
  readonly settled: Decimal;
  readonly unsettled: Decimal;
}

export interface PositionState {
  readonly instrumentId: string;
  readonly currency: CurrencyCode;
  readonly quantity: bigint;
  /** 수수료 포함 장부원가 합. null이면 UNKNOWN(0이 아니다). 수량이 0이 되면 알려진 0으로 돌아온다. */
  readonly cost: Decimal | null;
}

export interface LedgerState {
  readonly cash: ReadonlyMap<CurrencyCode, CashState>;
  readonly positions: ReadonlyMap<string, PositionState>;
  readonly lastSeq: number;
  /** 아직 결제되지 않은 매도 체결의 가장 이른 결제 시각(통화별). */
  readonly nextSettlementAt: ReadonlyMap<CurrencyCode, Instant>;
}

const COST_SCALE = 10;

function addCost(base: Decimal | null, add: Decimal | null): Decimal | null {
  return base === null || add === null ? null : base.add(add);
}

/** 사건열을 처음부터 재생한다. 입력 순서(seq)가 곧 적용 순서다. */
export function replay(events: readonly LedgerEvent[]): LedgerState {
  const cash = new Map<CurrencyCode, CashState>();
  const positions = new Map<string, PositionState>();
  const pending = new Map<string, { currency: CurrencyCode; settleAt: Instant }>();
  let lastSeq = 0;
  for (const e of events) {
    lastSeq = Math.max(lastSeq, e.seq);
    const c = cash.get(e.currency) ?? { settled: Decimal.ZERO, unsettled: Decimal.ZERO };
    cash.set(e.currency, { settled: c.settled.add(e.settledCashDelta), unsettled: c.unsettled.add(e.unsettledCashDelta) });

    if (e.eventType === 'TRADE' && e.quantityDelta < 0n && e.settleAt !== null) {
      pending.set(e.eventId, { currency: e.currency, settleAt: e.settleAt });
    }
    if (e.eventType === 'SETTLEMENT' && e.parentRef !== null) pending.delete(e.parentRef);

    if (e.instrumentId === null) continue;
    const p = positions.get(e.instrumentId) ?? { instrumentId: e.instrumentId, currency: e.currency, quantity: 0n, cost: Decimal.ZERO };
    if (e.eventType === 'FEE') {
      positions.set(e.instrumentId, { ...p, cost: addCost(p.cost, e.costDelta) });
    } else if (e.quantityDelta >= 0n) {
      // BASELINE_POSITION · 매수
      positions.set(e.instrumentId, { ...p, quantity: p.quantity + e.quantityDelta, cost: addCost(p.cost, e.costDelta) });
    } else {
      const sold = -e.quantityDelta;
      if (sold > p.quantity) throw new RangeError(`replay: ${e.instrumentId} would go negative at seq ${e.seq}`);
      let cost: Decimal | null;
      if (sold === p.quantity) cost = Decimal.ZERO;
      else if (p.cost === null) cost = null;
      else cost = p.cost.sub(p.cost.mul(Decimal.of(sold, 0)).div(Decimal.of(p.quantity, 0), COST_SCALE, 'HALF_EVEN'));
      positions.set(e.instrumentId, { ...p, quantity: p.quantity - sold, cost });
    }
  }
  const nextSettlementAt = new Map<CurrencyCode, Instant>();
  for (const { currency, settleAt } of pending.values()) {
    const cur = nextSettlementAt.get(currency);
    if (cur === undefined || settleAt < cur) nextSettlementAt.set(currency, settleAt);
  }
  return { cash, positions, lastSeq, nextSettlementAt };
}

// ------------------------------------------------------------------ 멱등·충돌·검증

export type IngestDecision =
  | { readonly kind: 'APPEND'; readonly event: NewLedgerEvent }
  | { readonly kind: 'DUPLICATE'; readonly existing: LedgerEvent };

export interface IngestContext {
  /** 통화별 활성 현금 예약. 출금이 예약을 침범하지 못하게 한다. */
  readonly reserved: ReadonlyMap<CurrencyCode, Decimal>;
  /** 통화별 현금 하한. 없으면 하한 0으로 본다(가용금 UNKNOWN과 별개로 출금만 막는다). */
  readonly cashFloor: Readonly<Partial<Record<CurrencyCode, Decimal>>>;
}

const BASELINES: readonly LedgerEventType[] = ['BASELINE_CASH', 'BASELINE_POSITION'];

/**
 * 기존 사건열과 새 사건을 비교해 추가할지 효과 없이 무시할지 정한다.
 * - 같은 event_id · 같은 payload → DUPLICATE(효과 0)
 * - 같은 event_id · 다른 payload → LEDGER_EVENT_CONFLICT
 * - 그 밖의 규칙 위반은 DomainError로 거부한다(원장은 바뀌지 않는다).
 */
export function decideIngest(existing: readonly LedgerEvent[], candidate: NewLedgerEvent, ctx: IngestContext): IngestDecision {
  const same = existing.find((e) => e.eventId === candidate.eventId);
  if (same !== undefined) {
    if (same.payloadHash === candidate.payloadHash) return { kind: 'DUPLICATE', existing: same };
    throw new DomainError('LEDGER_EVENT_CONFLICT', 'same event_id with a different payload', { event_id: candidate.eventId });
  }

  if (BASELINES.includes(candidate.eventType)) {
    // 기초 잔고는 계좌의 첫 사건으로만 들어온다. 나중에 더하면 중복 잔고가 된다.
    if (existing.some((e) => !BASELINES.includes(e.eventType))) {
      throw new DomainError('IMPORT_CONFLICT', 'baseline after non-baseline events', { event_id: candidate.eventId });
    }
    const dup = existing.some(
      (e) => e.eventType === candidate.eventType && e.currency === candidate.currency && e.instrumentId === candidate.instrumentId,
    );
    if (dup) throw new DomainError('IMPORT_CONFLICT', 'baseline already present for this currency/instrument', { event_id: candidate.eventId });
  }

  if (candidate.eventType === 'SETTLEMENT') {
    const parent = existing.find((e) => e.eventId === candidate.parentRef);
    if (parent === undefined || parent.eventType !== 'TRADE' || parent.quantityDelta >= 0n) {
      throw new DomainError('LEDGER_EVENT_CONFLICT', 'settlement parent must be an existing sell trade', { reason: 'SETTLEMENT_PARENT_INVALID' });
    }
    if (existing.some((e) => e.eventType === 'SETTLEMENT' && e.parentRef === candidate.parentRef)) {
      throw new DomainError('LEDGER_EVENT_CONFLICT', 'sell trade already settled', { reason: 'SETTLEMENT_ALREADY_APPLIED' });
    }
  }

  const state = replay(existing);
  const cash = state.cash.get(candidate.currency) ?? { settled: Decimal.ZERO, unsettled: Decimal.ZERO };
  const settledAfter = cash.settled.add(candidate.settledCashDelta);
  const unsettledAfter = cash.unsettled.add(candidate.unsettledCashDelta);

  if (candidate.eventType === 'WITHDRAWAL') {
    const reserved = ctx.reserved.get(candidate.currency) ?? Decimal.ZERO;
    const floor = ctx.cashFloor[candidate.currency] ?? Decimal.ZERO;
    if (settledAfter.sub(reserved).sub(floor).sign() < 0) {
      throw new DomainError('WITHDRAWAL_EXCEEDS_CASH', 'withdrawal would make available cash negative', { currency: candidate.currency });
    }
  } else if (settledAfter.sign() < 0) {
    throw new DomainError('INSUFFICIENT_AVAILABLE_CASH', 'event would make settled cash negative', { currency: candidate.currency });
  }
  if (unsettledAfter.sign() < 0) {
    throw new DomainError('LEDGER_EVENT_CONFLICT', 'event would make unsettled cash negative', { reason: 'UNSETTLED_NEGATIVE' });
  }
  if (candidate.instrumentId !== null && candidate.quantityDelta < 0n) {
    const held = state.positions.get(candidate.instrumentId)?.quantity ?? 0n;
    if (held + candidate.quantityDelta < 0n) {
      throw new DomainError('INSUFFICIENT_POSITION', 'sell exceeds held quantity (no short selling)', { instrument_id: candidate.instrumentId });
    }
  }
  return { kind: 'APPEND', event: candidate };
}
