// 시세 관측의 데이터 품질 상태(FR-04, AC-9). 조용한 대체를 막는 것이 목적이다:
// READY가 아닌 시세는 값(price)을 내지 않는다. 0이나 이전 값으로 바꿔 쓰지 않는다.
import { isQuoteFresh, type Instant, type TimeSettings } from './clock.ts';
import type { Decimal } from './decimal.ts';

export type QuoteState = 'READY' | 'STALE' | 'MISSING' | 'PARTIAL' | 'FAILED' | 'EMPTY' | 'ZERO';
export type QuoteReasonCode = 'QUOTE_STALE' | 'QUOTE_MISSING' | 'QUOTE_PARTIAL' | 'QUOTE_FAILED' | 'QUOTE_EMPTY' | 'QUOTE_ZERO';

/** 시세 원천이 한 번 조회한 결과. 관측이 아예 없으면 이 값 자체가 없다(MISSING). */
export interface QuoteObservation {
  readonly instrumentId: string;
  readonly sourceId: string;
  /** 조회 호출 자체의 성공 여부. FAILED면 아래 값은 믿지 않는다. */
  readonly fetch: 'OK' | 'FAILED';
  /** 돌아온 행 수. 0이면 "조회 결과 없음"(EMPTY). */
  readonly rows: number;
  /** 원천이 완전한 결과라고 밝혔는가. false면 PARTIAL. */
  readonly complete: boolean;
  readonly price: Decimal | null;
  /** 가격의 경제 시점. */
  readonly asOf: Instant | null;
  readonly receivedAt: Instant;
}

export interface QuoteView {
  readonly instrumentId: string;
  readonly state: QuoteState;
  /** READY일 때만 값이 있다. 나머지 상태에서는 null(이전 값·0으로 대체하지 않는다). */
  readonly price: Decimal | null;
  readonly asOf: Instant | null;
  readonly receivedAt: Instant | null;
  readonly sourceId: string | null;
  readonly reasonCode: QuoteReasonCode | null;
}

const REASON: Readonly<Record<Exclude<QuoteState, 'READY'>, QuoteReasonCode>> = {
  STALE: 'QUOTE_STALE',
  MISSING: 'QUOTE_MISSING',
  PARTIAL: 'QUOTE_PARTIAL',
  FAILED: 'QUOTE_FAILED',
  EMPTY: 'QUOTE_EMPTY',
  ZERO: 'QUOTE_ZERO',
};

function notReady(o: QuoteObservation | undefined, instrumentId: string, state: Exclude<QuoteState, 'READY'>): QuoteView {
  return {
    instrumentId,
    state,
    price: null,
    asOf: o?.asOf ?? null,
    receivedAt: o?.receivedAt ?? null,
    sourceId: o?.sourceId ?? null,
    reasonCode: REASON[state],
  };
}

/**
 * 관측을 상태로 분류한다. 우선순위: 관측 없음(MISSING) → 조회 실패(FAILED) → 결과 없음(EMPTY) →
 * 불완전(PARTIAL) → 가격 없음·음수(FAILED) → 0(ZERO) → 오래됨·미래(STALE) → READY.
 */
export function classifyQuote(instrumentId: string, o: QuoteObservation | undefined, now: Instant, settings: TimeSettings): QuoteView {
  if (o === undefined) return notReady(o, instrumentId, 'MISSING');
  if (o.fetch === 'FAILED') return notReady(o, instrumentId, 'FAILED');
  if (o.rows === 0) return notReady(o, instrumentId, 'EMPTY');
  if (!o.complete) return notReady(o, instrumentId, 'PARTIAL');
  if (o.price === null || o.asOf === null || o.price.sign() < 0) return notReady(o, instrumentId, 'FAILED');
  if (o.price.isZero()) return notReady(o, instrumentId, 'ZERO');
  if (!isQuoteFresh(o.asOf, now, settings)) return notReady(o, instrumentId, 'STALE');
  return {
    instrumentId,
    state: 'READY',
    price: o.price,
    asOf: o.asOf,
    receivedAt: o.receivedAt,
    sourceId: o.sourceId,
    reasonCode: null,
  };
}

/** 후보·제출에 쓸 수 있는 시세인가. READY만 true다. */
export function isTradable(q: QuoteView): boolean {
  return q.state === 'READY';
}

/** 관측이 한 번도 없는 종목의 시세. 값은 없다. */
export function missingQuote(instrumentId: string): QuoteView {
  return notReady(undefined, instrumentId, 'MISSING');
}
