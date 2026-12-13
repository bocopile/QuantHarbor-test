// 현금·보유·평가 계산(FR-06, AC-7). 원장 재생 결과 + 예약 + 현금 하한 + 시세 상태 → 화면이 그대로 쓰는 값.
// 규칙: 모르는 값은 0이 아니라 UNKNOWN이다. 검증된 FX 없이 KRW·USD를 합치지 않는다.
import type { Instant } from './clock.ts';
import { CURRENCY_EXPONENT, Decimal, FxRate, Money, type CurrencyCode } from './decimal.ts';
import type { LedgerState } from './ledger.ts';
import { missingQuote, type QuoteReasonCode, type QuoteView } from './market-data.ts';

export type UnknownReason = 'COST_UNKNOWN' | QuoteReasonCode | 'FX_UNVERIFIED' | 'REBALANCE_VALUATION_UNKNOWN';
export type Maybe<T> = { readonly state: 'READY'; readonly value: T } | { readonly state: 'UNKNOWN'; readonly reason: UnknownReason };

const known = <T>(value: T): Maybe<T> => ({ state: 'READY', value });
const unknown = (reason: UnknownReason): Maybe<never> => ({ state: 'UNKNOWN', reason });

export interface ValuationInput {
  /** 이 계좌가 쓰는 통화(표시 순서). */
  readonly currencies: readonly CurrencyCode[];
  readonly ledger: LedgerState;
  /** 활성 주문이 잡아 둔 현금(통화별). 없으면 0. */
  readonly reservedCash: ReadonlyMap<CurrencyCode, Decimal>;
  /** 활성 매도 주문이 잡아 둔 수량(종목별). 없으면 0. */
  readonly reservedQuantity: ReadonlyMap<string, bigint>;
  /** 통화별 현금 하한. 없는 통화는 하한을 모르므로 가용금도 UNKNOWN이다. */
  readonly cashFloor: Readonly<Partial<Record<CurrencyCode, Decimal>>>;
  readonly quotes: ReadonlyMap<string, QuoteView>;
  /** 검증된(VERIFIED) 환율만. 비어 있으면 통합 값은 UNKNOWN이다. */
  readonly verifiedFx: readonly FxRate[];
}

export interface CashView {
  readonly currency: CurrencyCode;
  readonly settledCash: Decimal;
  readonly reserved: Decimal;
  readonly cashFloor: Decimal | null;
  /** 가용 = 결제된 현금 − 예약 − 하한. 미결제 매도대금은 들어가지 않는다. 하한을 모르면 null. */
  readonly available: Decimal | null;
  readonly unsettledProceeds: Decimal;
  readonly nextSettlementAt: Instant | null;
}

export interface PositionView {
  readonly instrumentId: string;
  readonly currency: CurrencyCode;
  readonly quantity: bigint;
  readonly reservedQuantity: bigint;
  readonly costBasis: Maybe<Decimal>;
  readonly quote: QuoteView;
  readonly marketValue: Maybe<Decimal>;
  readonly unrealizedPnl: Maybe<Decimal>;
}

export interface WeightView {
  /** instrument_id 또는 CASH. */
  readonly key: string;
  readonly actual: Maybe<Decimal>;
}

export interface SleeveView {
  readonly currency: CurrencyCode;
  readonly totalAssets: Maybe<Decimal>;
  readonly weights: readonly WeightView[];
}

export interface CombinedNetWorth {
  readonly currency: CurrencyCode;
  readonly value: Maybe<Decimal>;
}

export interface AccountValuation {
  readonly cash: readonly CashView[];
  readonly positions: readonly PositionView[];
  readonly sleeves: readonly SleeveView[];
  readonly combined: CombinedNetWorth;
}

/** 통합 순자산을 보여 줄 기준 통화. */
export const REPORTING_CURRENCY: CurrencyCode = 'KRW';
export const WEIGHT_SCALE = 6;

/** 통화 표시 자릿수로 맞춘 문자열(HALF_EVEN). 응답의 금액은 모두 이 형식이다. */
export function formatAmount(d: Decimal, currency: CurrencyCode): string {
  return d.rescale(CURRENCY_EXPONENT[currency], 'HALF_EVEN').toString();
}

export function formatWeight(d: Decimal): string {
  return d.rescale(WEIGHT_SCALE, 'HALF_EVEN').toString();
}

function sumKnown(parts: readonly Maybe<Decimal>[]): Maybe<Decimal> {
  let total = Decimal.ZERO;
  for (const p of parts) {
    if (p.state === 'UNKNOWN') return p;
    total = total.add(p.value);
  }
  return known(total);
}

function valuePosition(qty: bigint, quote: QuoteView, cost: Decimal | null, currency: CurrencyCode): Pick<PositionView, 'costBasis' | 'marketValue' | 'unrealizedPnl'> {
  const costBasis: Maybe<Decimal> = cost === null ? unknown('COST_UNKNOWN') : known(cost);
  // 수량 0의 평가액은 시세와 무관하게 정확히 0이다. 보유가 있으면 READY 시세 없이는 평가하지 않는다.
  let marketValue: Maybe<Decimal>;
  if (qty === 0n) marketValue = known(Decimal.ZERO.rescale(CURRENCY_EXPONENT[currency], 'DOWN'));
  else if (quote.state === 'READY' && quote.price !== null) {
    marketValue = known(quote.price.mul(Decimal.of(qty, 0)).rescale(CURRENCY_EXPONENT[currency], 'HALF_EVEN'));
  } else marketValue = unknown(quote.reasonCode ?? 'QUOTE_MISSING');

  let unrealizedPnl: Maybe<Decimal>;
  if (costBasis.state === 'UNKNOWN') unrealizedPnl = costBasis;
  else if (marketValue.state === 'UNKNOWN') unrealizedPnl = marketValue;
  else unrealizedPnl = known(marketValue.value.sub(costBasis.value));
  return { costBasis, marketValue, unrealizedPnl };
}

export function valueAccount(input: ValuationInput): AccountValuation {
  const { ledger } = input;
  const zero = Decimal.ZERO;

  const cash: CashView[] = input.currencies.map((currency) => {
    const c = ledger.cash.get(currency) ?? { settled: zero, unsettled: zero };
    const reserved = input.reservedCash.get(currency) ?? zero;
    const floor = input.cashFloor[currency] ?? null;
    return {
      currency,
      settledCash: c.settled,
      reserved,
      cashFloor: floor,
      available: floor === null ? null : c.settled.sub(reserved).sub(floor),
      unsettledProceeds: c.unsettled,
      nextSettlementAt: ledger.nextSettlementAt.get(currency) ?? null,
    };
  });

  const positions: PositionView[] = [...ledger.positions.values()]
    .sort((a, b) => (a.instrumentId < b.instrumentId ? -1 : a.instrumentId > b.instrumentId ? 1 : 0))
    .map((p) => {
      const quote = input.quotes.get(p.instrumentId) ?? missingQuote(p.instrumentId);
      return {
        instrumentId: p.instrumentId,
        currency: p.currency,
        quantity: p.quantity,
        reservedQuantity: input.reservedQuantity.get(p.instrumentId) ?? 0n,
        quote,
        ...valuePosition(p.quantity, quote, p.cost, p.currency),
      };
    });

  const sleeves: SleeveView[] = input.currencies.map((currency) => {
    const c = cash.find((x) => x.currency === currency);
    const cashValue = c === undefined ? zero : c.settledCash.add(c.unsettledProceeds);
    const mine = positions.filter((p) => p.currency === currency);
    const total = sumKnown([known(cashValue), ...mine.map((p) => p.marketValue)]);
    const weightOf = (value: Maybe<Decimal>): Maybe<Decimal> => {
      if (total.state === 'UNKNOWN') return total;
      if (value.state === 'UNKNOWN') return value;
      if (total.value.isZero()) return unknown('REBALANCE_VALUATION_UNKNOWN');
      return known(value.value.div(total.value, WEIGHT_SCALE, 'HALF_EVEN'));
    };
    const weights: WeightView[] = [
      ...mine.map((p) => ({ key: p.instrumentId, actual: weightOf(p.marketValue) })),
      { key: 'CASH', actual: weightOf(known(cashValue)) },
    ];
    return { currency, totalAssets: total, weights };
  });

  return { cash, positions, sleeves, combined: combine(input, sleeves) };
}

function combine(input: ValuationInput, sleeves: readonly SleeveView[]): CombinedNetWorth {
  const only = sleeves.length === 1 ? sleeves[0] : undefined;
  if (only !== undefined) return { currency: only.currency, value: only.totalAssets };

  const currency = REPORTING_CURRENCY;
  // 검증된 환율 없이는 통화를 섞지 않는다. 환율 부재가 다른 UNKNOWN보다 먼저 이유가 된다.
  const rateFor = (from: CurrencyCode): FxRate | undefined => input.verifiedFx.find((r) => r.base === from && r.quote === currency);
  if (sleeves.some((s) => s.currency !== currency && rateFor(s.currency) === undefined)) {
    return { currency, value: unknown('FX_UNVERIFIED') };
  }
  let total = Decimal.ZERO;
  for (const s of sleeves) {
    if (s.totalAssets.state === 'UNKNOWN') return { currency, value: s.totalAssets };
    const fx = s.currency === currency ? undefined : rateFor(s.currency);
    total = total.add(fx === undefined ? s.totalAssets.value : fx.convert(Money.of(s.totalAssets.value, s.currency), 'HALF_EVEN').amount);
  }
  return { currency, value: known(total) };
}
