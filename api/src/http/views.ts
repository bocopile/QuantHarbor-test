// 응답 본문 만들기. 금액·수량·비중은 전부 decimal 문자열이다(JSON number 없음). 계산은 하지 않고 모양만 바꾼다.
import type { AssetsView, ReasonView } from '../app/services.ts';
import { formatInstant } from '../domain/clock.ts';
import type { Instrument } from '../domain/instruments.ts';
import { CURRENCY_EXPONENT, type CurrencyCode, type Decimal } from '../domain/decimal.ts';
import { isCashflowEvent, type LedgerEvent } from '../domain/ledger.ts';
import type { QuoteView } from '../domain/market-data.ts';
import { formatAmount, formatWeight, type Maybe, type UnknownReason } from '../domain/valuation.ts';

type Json = null | boolean | string | number | Json[] | { [k: string]: Json };

const REASON_TEXT: Readonly<Record<UnknownReason, { message: string; next: string | null }>> = {
  COST_UNKNOWN: { message: '원가를 알 수 없습니다(0이 아닙니다).', next: '원가 출처를 확인하세요.' },
  QUOTE_STALE: { message: '시세가 오래되어 평가하지 않습니다.', next: '새 시세가 들어올 때까지 기다리세요.' },
  QUOTE_MISSING: { message: '시세 관측이 없어 평가하지 않습니다.', next: '시세 원천을 확인하세요.' },
  QUOTE_PARTIAL: { message: '시세 조회가 불완전해 평가하지 않습니다.', next: '완전한 시세가 들어올 때까지 기다리세요.' },
  QUOTE_FAILED: { message: '시세 조회가 실패해 평가하지 않습니다.', next: '시세 원천을 확인하세요.' },
  QUOTE_EMPTY: { message: '시세 조회 결과가 비어 있어 평가하지 않습니다.', next: '시세 원천을 확인하세요.' },
  QUOTE_ZERO: { message: '시세가 0이라 평가하지 않습니다.', next: '시세 원천을 확인하세요.' },
  FX_UNVERIFIED: { message: '검증된 환율이 없어 KRW와 USD를 합산하지 않습니다.', next: '통화별 값을 확인하세요. 검증된 환율이 들어오면 합산됩니다.' },
  REBALANCE_VALUATION_UNKNOWN: { message: '평가를 알 수 없어 비중을 계산하지 않습니다.', next: null },
};

export function reasonJson(code: UnknownReason): Json {
  const t = REASON_TEXT[code];
  return { code, message: t.message, next_action: t.next, retry_after: null, detail: {} };
}

export function reasonViewJson(r: ReasonView): Json {
  return { code: r.code, message: r.message, next_action: r.nextAction, retry_after: null, detail: { ...r.detail } };
}

/** 가격은 통화 표시 자릿수 이상으로 쓰되 더 가는 값은 자르지 않는다. */
function formatPrice(d: Decimal, currency: CurrencyCode): string {
  return d.scale < CURRENCY_EXPONENT[currency] ? d.rescale(CURRENCY_EXPONENT[currency], 'DOWN').toString() : d.toString();
}

function maybeMoney(m: Maybe<Decimal>, currency: CurrencyCode): Json {
  if (m.state === 'READY') return { state: 'READY', amount: formatAmount(m.value, currency), currency };
  return { state: 'UNKNOWN', amount: null, currency, reason: reasonJson(m.reason) };
}

export function quoteJson(q: QuoteView, currency: CurrencyCode | null): Json {
  return {
    state: q.state,
    price: q.price === null ? null : currency === null ? q.price.toString() : formatPrice(q.price, currency),
    as_of: q.asOf === null ? null : formatInstant(q.asOf),
    received_at: q.receivedAt === null ? null : formatInstant(q.receivedAt),
    source_id: q.sourceId,
    reason: q.reasonCode === null ? null : reasonJson(q.reasonCode),
  };
}

export function assetsJson(v: AssetsView): Json {
  const { valuation: val } = v;
  return {
    account_id: v.account.accountId,
    cash: val.cash.map((c) => ({
      currency: c.currency,
      settled_cash: formatAmount(c.settledCash, c.currency),
      reserved: formatAmount(c.reserved, c.currency),
      cash_floor: c.cashFloor === null ? null : formatAmount(c.cashFloor, c.currency),
      available: c.available === null ? null : formatAmount(c.available, c.currency),
      unsettled_proceeds: formatAmount(c.unsettledProceeds, c.currency),
      next_settlement_at: c.nextSettlementAt === null ? null : formatInstant(c.nextSettlementAt),
    })),
    positions: val.positions.map((p) => ({
      instrument_id: p.instrumentId,
      currency: p.currency,
      quantity: p.quantity.toString(),
      reserved_quantity: p.reservedQuantity.toString(),
      cost_basis: maybeMoney(p.costBasis, p.currency),
      price: quoteJson(p.quote, p.currency),
      market_value: maybeMoney(p.marketValue, p.currency),
      unrealized_pnl: maybeMoney(p.unrealizedPnl, p.currency),
    })),
    sleeves: val.sleeves.map((s) => ({
      currency: s.currency,
      total_assets: maybeMoney(s.totalAssets, s.currency),
      policy_version_id: v.policy !== null && v.policy.currency === s.currency ? v.policy.policyVersionId : null,
      weights: s.weights.map((w) => {
        const p = v.policy !== null && v.policy.currency === s.currency ? v.policy.weights.get(w.key) : undefined;
        return {
          key: w.key,
          state: w.actual.state,
          actual: w.actual.state === 'READY' ? formatWeight(w.actual.value) : null,
          target: p === undefined ? null : formatWeight(p.target),
          deviation: p?.deviation === undefined || p.deviation === null ? null : formatWeight(p.deviation),
        };
      }),
    })),
    combined_net_worth: maybeMoney(val.combined.value, val.combined.currency),
    reconciliation: { state: v.reconciliation.state, recon_id: v.reconciliation.reconId, run_at: v.reconciliation.runAt },
    blocking_reasons: v.blockingReasons.map(reasonViewJson),
    ledger_seq: v.ledgerSeq,
  };
}

export function ledgerEventJson(e: LedgerEvent): Json {
  return {
    seq: e.seq,
    event_id: e.eventId,
    event_type: e.eventType,
    currency: e.currency,
    settled_cash_delta: formatAmount(e.settledCashDelta, e.currency),
    unsettled_cash_delta: formatAmount(e.unsettledCashDelta, e.currency),
    instrument_id: e.instrumentId,
    quantity_delta: e.quantityDelta.toString(),
    cost_delta: e.costDelta === null ? null : formatAmount(e.costDelta, e.currency),
    cost_status: e.costStatus,
    settle_at: e.settleAt === null ? null : formatInstant(e.settleAt),
    economic_at: formatInstant(e.economicAt),
    recorded_at: formatInstant(e.recordedAt),
    source_ref: e.sourceRef,
    parent_ref: e.parentRef,
    payload_hash: e.payloadHash,
    is_cashflow: isCashflowEvent(e),
  };
}

/** 종목 카탈로그 한 줄(계약 Instrument)과 그 종목의 시세 상태. 시세가 READY가 아니면 price는 null이다. */
export function instrumentJson(i: Instrument, quote: QuoteView): Json {
  return {
    instrument_id: i.instrumentId,
    market: i.market,
    exchange: i.exchange,
    currency: i.currency,
    product_type: i.productType,
    support_status: i.supportStatus,
    status_reason: i.statusReason,
    lot_size: Number(i.lotSize),
    quote: quoteJson(quote, i.currency),
  };
}
