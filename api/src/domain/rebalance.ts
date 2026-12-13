// 밴드 단일 모드 리밸런싱 판단과 주문 다리 평가(FR-13·FR-14, PF-07·PF-09·PF-10·PF-19, AC-13~AC-16, ADR-10).
// 결과는 셋이다: NONE(거래 없음) · CANDIDATE · BLOCKED. 어느 쪽이든 이유 코드가 붙는다.
// 자동 완화 없음: 수량·한도를 줄여 맞추지 않고, 환전·미래 매도대금으로 현금을 늘리지 않는다.
import {
  compareWeights,
  buyCost,
  exceedsBand,
  lotQuantity,
  maxAbsDeviation,
  oneWayTurnover,
  turnoverExceeds,
  type WeightInput,
  type WeightRow,
} from './allocation.ts';
import type { MarketCalendar, Market } from './calendar.ts';
import { formatInstant, type Instant } from './clock.ts';
import { Decimal, type CurrencyCode } from './decimal.ts';
import type { InstrumentCatalog } from './instruments.ts';
import type { QuoteReasonCode, QuoteView } from './market-data.ts';
import type { PolicyContent } from './policy.ts';
import { formatAmount } from './valuation.ts';

export type DecisionReasonCode =
  | 'POLICY_NOT_ACTIVE'
  | 'POLICY_EXPIRED'
  | 'POLICY_CASH_FLOOR_EXCEEDS_CASH'
  | 'REBALANCE_VALUATION_UNKNOWN'
  | 'REBALANCE_WITHIN_BAND'
  | 'REBALANCE_TURNOVER_CAP_EXCEEDED'
  | 'REBALANCE_BELOW_MIN_TRADE'
  | 'RISK_MAX_ORDER_AMOUNT_EXCEEDED'
  | 'INSUFFICIENT_AVAILABLE_CASH'
  | 'SETTLEMENT_PROCEEDS_PENDING'
  | 'FX_MANUAL_CONVERSION_REQUIRED'
  | 'INSUFFICIENT_POSITION'
  | 'INSTRUMENT_EXCLUDED_LEVERAGED'
  | 'INSTRUMENT_UNKNOWN'
  | 'INSTRUMENT_NOT_IN_POLICY'
  | 'MARKET_CLOSED_OUTSIDE_SESSION'
  | 'MARKET_HOLIDAY'
  | 'MARKET_CLOSED_EARLY_CLOSE'
  | 'CALENDAR_DATE_UNSUPPORTED'
  | QuoteReasonCode;

export interface DecisionReason {
  readonly code: DecisionReasonCode;
  readonly detail: Readonly<Record<string, string>>;
}

export type Side = 'BUY' | 'SELL';
export type LegStatus = 'CANDIDATE' | 'BLOCKED';
export type DecisionResult = 'NONE' | 'CANDIDATE' | 'BLOCKED';

/** 주문 다리 하나의 평가 결과. CANDIDATE면 후보가 될 수 있고, BLOCKED면 이유가 있다. */
export interface Leg {
  readonly instrumentId: string;
  readonly side: Side;
  readonly quantity: bigint;
  readonly market: Market | null;
  /** 상한 가격(= 평가에 쓴 READY 시세). 시세가 없으면 null. */
  readonly limitPrice: Decimal | null;
  /** 수수료 상한 = 수량 × 주당 비용. */
  readonly feeCap: Decimal | null;
  /** BUY: 수량 × (가격 + 주당 비용). SELL은 null. */
  readonly requiredCash: Decimal | null;
  /** SELL: 예상 매도대금(수수료 차감). 결제 사건 전에는 가용금이 아니다. */
  readonly proceeds: Decimal | null;
  readonly status: LegStatus;
  readonly reasons: readonly DecisionReason[];
}

export interface SleeveContext {
  readonly policy: PolicyContent;
  readonly now: Instant;
  readonly catalog: InstrumentCatalog;
  readonly calendar: MarketCalendar;
  readonly cash: { readonly settled: Decimal; readonly unsettled: Decimal; readonly reserved: Decimal };
  /** 원장에서 가장 이른 미결제 매도대금의 결제 시각. */
  readonly nextSettlementAt: Instant | null;
  /** 다른 통화에 결제된 현금이 있는가(있으면 외화 부족은 수동 환전 안내 대상). */
  readonly otherCurrencyCash: boolean;
  readonly holdings: ReadonlyMap<string, { readonly quantity: bigint; readonly reservedQuantity: bigint }>;
  readonly quotes: ReadonlyMap<string, QuoteView>;
}

const reason = (code: DecisionReasonCode, detail: Record<string, string> = {}): DecisionReason => ({ code, detail });

/** 정책이 유효한 시간 안인가, 현금 하한이 총 현금을 넘지 않는가. 어기면 어떤 후보도 만들지 않는다. */
export function policyPreflight(ctx: SleeveContext): DecisionReason[] {
  const p = ctx.policy;
  const out: DecisionReason[] = [];
  if (ctx.now < p.validFrom || ctx.now > p.validUntil) out.push(reason('POLICY_EXPIRED'));
  const totalCash = ctx.cash.settled.add(ctx.cash.unsettled);
  if (p.cashFloor.cmp(totalCash) > 0) {
    out.push(reason('POLICY_CASH_FLOOR_EXCEEDS_CASH', { cash_floor: formatAmount(p.cashFloor, p.sleeveCurrency), total_cash: formatAmount(totalCash, p.sleeveCurrency), currency: p.sleeveCurrency }));
  }
  return out;
}

/** 결제 예정 시각(원장의 미결제 매도대금이 있으면 그것, 없으면 지금 체결했을 때의 다음 합성 거래일 개장). 모르면 키를 뺀다. */
function nextSettlementDetail(ctx: SleeveContext, market: Market): Record<string, string> {
  if (ctx.nextSettlementAt !== null) return { next_settlement_at: formatInstant(ctx.nextSettlementAt) };
  try {
    return { next_settlement_at: formatInstant(ctx.calendar.nextSessionOpen(market, ctx.now)) };
  } catch {
    return {};
  }
}

/** 주문 다리 하나를 평가한다. 수량은 호출자가 정한 그대로 평가하고, 모자라도 줄이지 않는다. */
export function evaluateLeg(
  ctx: SleeveContext,
  req: { readonly instrumentId: string; readonly side: Side; readonly quantity: bigint },
  funding: { readonly settledRemaining: Decimal; readonly pending: Decimal },
): Leg {
  const { policy: p } = ctx;
  const cur: CurrencyCode = p.sleeveCurrency;
  const base = { instrumentId: req.instrumentId, side: req.side, quantity: req.quantity, market: null, limitPrice: null, feeCap: null, requiredCash: null, proceeds: null };
  const blocked = (reasons: DecisionReason[], extra: Partial<Leg> = {}): Leg => ({ ...base, ...extra, status: 'BLOCKED', reasons });

  const elig = ctx.catalog.candidateEligibility(req.instrumentId);
  if (!elig.eligible) return blocked([reason(elig.code, { instrument_id: req.instrumentId })]);
  if (!p.universe.includes(req.instrumentId)) return blocked([reason('INSTRUMENT_NOT_IN_POLICY', { instrument_id: req.instrumentId })]);

  const quote = ctx.quotes.get(req.instrumentId);
  if (quote === undefined || quote.state !== 'READY' || quote.price === null) {
    return blocked([reason(quote?.reasonCode ?? 'QUOTE_MISSING', { instrument_id: req.instrumentId })]);
  }
  const market: Market = elig.instrument.market === 'KR' ? 'KR' : 'US';
  const session = ctx.calendar.check(market, ctx.now);
  if (!session.open) return blocked([reason(session.code, { market, date: session.date })], { market });

  const price = quote.price;
  const feeCap = p.costPerShare.mul(Decimal.of(req.quantity, 0));
  const amount = price.mul(Decimal.of(req.quantity, 0));
  const priced = { market, limitPrice: price, feeCap };
  // 한도 초과는 다른 이유와 함께 보고한다(가용금 이유가 먼저). 수량을 줄여 한도에 맞추지 않는다.
  const risk: DecisionReason[] =
    amount.cmp(p.maxOrderAmount) > 0
      ? [reason('RISK_MAX_ORDER_AMOUNT_EXCEEDED', { order_amount: formatAmount(amount, cur), max_order_amount: formatAmount(p.maxOrderAmount, cur) })]
      : [];

  if (req.side === 'SELL') {
    const held = ctx.holdings.get(req.instrumentId);
    const sellable = (held?.quantity ?? 0n) - (held?.reservedQuantity ?? 0n);
    const reasons = [...risk];
    if (req.quantity > sellable) {
      reasons.unshift(reason('INSUFFICIENT_POSITION', { instrument_id: req.instrumentId, requested_qty: req.quantity.toString(), sellable_qty: (sellable < 0n ? 0n : sellable).toString() }));
    }
    if (reasons.length > 0) return blocked(reasons, priced);
    return { ...base, ...priced, proceeds: amount.sub(feeCap), status: 'CANDIDATE', reasons: [] };
  }

  const required = buyCost(req.quantity, price, p.costPerShare);
  const withCash = { ...priced, requiredCash: required };
  const cash = buyCashReasons(ctx, req.instrumentId, required, price, funding, market);
  const reasons = [...cash, ...risk];
  if (reasons.length === 0) return { ...base, ...withCash, status: 'CANDIDATE', reasons: [] };
  return blocked(reasons, withCash);
}

/** 결제된 현금으로 모자랄 때의 이유. 결제 전 매도대금이 메울 수 있으면 "결제 대기", 아니면 가용금 부족(+다른 통화 현금이 있으면 수동 환전 안내). */
function buyCashReasons(ctx: SleeveContext, instrumentId: string, required: Decimal, price: Decimal, funding: { readonly settledRemaining: Decimal; readonly pending: Decimal }, market: Market): DecisionReason[] {
  const cur = ctx.policy.sleeveCurrency;
  if (required.cmp(funding.settledRemaining) <= 0) return [];
  const available = funding.settledRemaining.sign() < 0 ? Decimal.ZERO : funding.settledRemaining;
  const shortfall = required.sub(funding.settledRemaining);
  if (funding.pending.cmp(shortfall) >= 0) {
    return [
      reason('SETTLEMENT_PROCEEDS_PENDING', {
        required_amount: formatAmount(required, cur),
        available_amount: formatAmount(available, cur),
        pending_amount: formatAmount(funding.pending, cur),
        currency: cur,
        ...nextSettlementDetail(ctx, market),
      }),
    ];
  }
  const maxQty = lotQuantity(funding.settledRemaining, price.add(ctx.policy.costPerShare), ctx.catalog.get(instrumentId)?.lotSize ?? 1n);
  const out = [
    reason('INSUFFICIENT_AVAILABLE_CASH', {
      required_amount: formatAmount(required, cur),
      available_amount: formatAmount(available, cur),
      shortfall_amount: formatAmount(shortfall, cur),
      max_affordable_qty: maxQty.toString(),
      currency: cur,
    }),
  ];
  if (ctx.otherCurrencyCash) {
    // 환전은 하지 않는다(호출 0건). 얼마가 필요한지만 안내한다.
    out.push(reason('FX_MANUAL_CONVERSION_REQUIRED', { required_amount: formatAmount(shortfall, cur), currency: cur }));
  }
  return out;
}

/** 판단에 쓸 평가. 하나라도 모르면 UNKNOWN이고 원인 이유 코드를 가져온다. */
export type SleeveValuation =
  | { readonly kind: 'READY'; readonly total: Decimal; readonly cashValue: Decimal; readonly holdings: ReadonlyMap<string, Decimal> }
  | { readonly kind: 'UNKNOWN'; readonly causes: readonly DecisionReason[] };

export interface BandDecision {
  readonly result: DecisionResult;
  readonly reasons: readonly DecisionReason[];
  readonly totalAssets: Decimal | null;
  readonly weights: readonly WeightRow[];
  readonly maxAbsDeviation: Decimal | null;
  readonly turnover: Decimal | null;
  readonly legs: readonly Leg[];
}

const none = (result: DecisionResult, reasons: DecisionReason[], extra: Partial<BandDecision> = {}): BandDecision => ({
  result,
  reasons,
  totalAssets: null,
  weights: [],
  maxAbsDeviation: null,
  turnover: null,
  legs: [],
  ...extra,
});

function dedupe(reasons: readonly DecisionReason[]): DecisionReason[] {
  const seen = new Set<string>();
  const out: DecisionReason[] = [];
  for (const r of reasons) {
    const key = `${r.code}|${r.detail['instrument_id'] ?? ''}|${r.detail['market'] ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

/** 밴드 모드 판단. 이탈(|편차| > 허용 폭)이 없으면 NONE, 있으면 turnover 상한과 다리 평가를 거쳐 CANDIDATE 또는 BLOCKED. */
export function decideBand(ctx: SleeveContext, valuation: SleeveValuation): BandDecision {
  const { policy: p } = ctx;
  const pre = policyPreflight(ctx);
  if (pre.length > 0) return none('BLOCKED', pre);
  if (valuation.kind === 'UNKNOWN') return none('BLOCKED', [reason('REBALANCE_VALUATION_UNKNOWN'), ...valuation.causes]);
  if (valuation.total.sign() <= 0) return none('BLOCKED', [reason('REBALANCE_VALUATION_UNKNOWN', { why: 'total assets is zero' })]);

  const total = valuation.total;
  const targetOf = new Map(p.targets.map((t) => [t.instrumentId, t.weight]));
  const inputs: WeightInput[] = [];
  for (const t of p.targets) inputs.push({ key: t.instrumentId, value: valuation.holdings.get(t.instrumentId) ?? Decimal.ZERO, target: t.weight });
  for (const [id, value] of [...valuation.holdings].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!targetOf.has(id)) inputs.push({ key: id, value, target: null }); // 정책 밖 보유: 청산하지 않는다
  }
  inputs.push({ key: 'CASH', value: valuation.cashValue, target: p.cashTargetWeight });
  const weights = compareWeights(total, inputs);
  const shared = { totalAssets: total, weights, maxAbsDeviation: maxAbsDeviation(weights), turnover: oneWayTurnover(weights, total) };

  if (!exceedsBand(weights, p.rebalance.band, total)) {
    return none('NONE', [reason('REBALANCE_WITHIN_BAND', { band: p.rebalance.band.normalized() })], shared);
  }
  if (turnoverExceeds(weights, p.rebalance.turnoverCap, total)) {
    const why = reason('REBALANCE_TURNOVER_CAP_EXCEEDED', {
      turnover: shared.turnover.normalized(),
      turnover_cap: p.rebalance.turnoverCap.normalized(),
      action: p.rebalance.turnoverCapAction,
    });
    return none(p.rebalance.turnoverCapAction === 'BLOCK' ? 'BLOCKED' : 'NONE', [why], shared);
  }

  // 다리: 목표 금액과의 차이를 lot 단위로 내림. 매도 먼저, 그다음 instrument_id 순으로 매수.
  const planned: { instrumentId: string; side: Side; quantity: bigint }[] = [];
  const unpriced: Leg[] = [];
  for (const row of weights) {
    if (row.gap === null || row.key === 'CASH') continue;
    if (row.gap.isZero()) continue;
    const side: Side = row.gap.sign() > 0 ? 'BUY' : 'SELL';
    const quote = ctx.quotes.get(row.key);
    if (quote === undefined || quote.state !== 'READY' || quote.price === null) {
      unpriced.push(evaluateLeg(ctx, { instrumentId: row.key, side, quantity: 0n }, { settledRemaining: Decimal.ZERO, pending: Decimal.ZERO }));
      continue;
    }
    const lot = ctx.catalog.get(row.key)?.lotSize ?? 1n;
    const quantity = lotQuantity(row.gap.sign() < 0 ? row.gap.neg() : row.gap, quote.price, lot);
    if (quantity === 0n || quote.price.mul(Decimal.of(quantity, 0)).cmp(p.rebalance.minTradeAmount) < 0) {
      continue;
    }
    planned.push({ instrumentId: row.key, side, quantity });
  }
  planned.sort((a, b) => (a.side === b.side ? (a.instrumentId < b.instrumentId ? -1 : 1) : a.side === 'SELL' ? -1 : 1));

  const legs: Leg[] = [...unpriced];
  let settledRemaining = ctx.cash.settled.sub(ctx.cash.reserved).sub(p.cashFloor);
  let pending = ctx.cash.unsettled;
  for (const req of planned) {
    const leg = evaluateLeg(ctx, req, { settledRemaining, pending });
    legs.push(leg);
    if (leg.status === 'CANDIDATE') {
      if (leg.side === 'SELL' && leg.proceeds !== null) pending = pending.add(leg.proceeds);
      if (leg.side === 'BUY' && leg.requiredCash !== null) settledRemaining = settledRemaining.sub(leg.requiredCash);
    }
  }

  const reasons = dedupe(legs.flatMap((l) => l.reasons));
  if (legs.some((l) => l.status === 'CANDIDATE')) return { ...shared, result: 'CANDIDATE', reasons, legs };
  if (legs.length > 0) return { ...shared, result: 'BLOCKED', reasons, legs };
  return none('NONE', [reason('REBALANCE_BELOW_MIN_TRADE', { min_trade_amount: p.rebalance.minTradeAmount.normalized() })], shared);
}
