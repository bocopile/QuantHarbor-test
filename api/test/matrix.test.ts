// 덮을 조건 180가지: 입력 타입 5 × 시각 6 × 종목 6. 기대값은 아래 표(기획서 9.1·ADR-06에서 손으로 끌어낸 값)에서 온다.
import { describe, expect, it } from 'vitest';
import { parseInstant } from '../src/domain/clock.ts';
import { Money } from '../src/domain/decimal.ts';
import { DomainError } from '../src/domain/errors.ts';
import { loadCoreV1 } from '../src/fixtures/core-v1.ts';

const { catalog, calendar } = loadCoreV1();

type InputKind = 'decimal-string' | 'js-number' | 'nan' | 'infinity' | 'unsupported-field';
const INPUT_EXPECT: Record<InputKind, string> = {
  'decimal-string': 'OK',
  'js-number': 'DECIMAL_NUMBER_INPUT',
  nan: 'DECIMAL_NOT_FINITE',
  infinity: 'DECIMAL_NOT_FINITE',
  'unsupported-field': 'SCHEMA_UNKNOWN_FIELD',
};
const inputFor = (kind: InputKind, currency: string): unknown => {
  switch (kind) {
    case 'decimal-string':
      return { amount: '100.00', currency };
    case 'js-number':
      return { amount: 100, currency };
    case 'nan':
      return { amount: Number.NaN, currency };
    case 'infinity':
      return { amount: Infinity, currency };
    case 'unsupported-field':
      return { amount: '100.00', currency, margin: '2' };
  }
};

type TimeKind = 'open-sharp' | 'one-minute-before-close' | 'close-sharp' | 'early-close-1300' | 'holiday' | 'dst-transition-day';
// 각 시각의 UTC 순간과 기대 결과. KR에는 조기종료가 없다(03-11은 평일 정규장).
const TIMES: Record<'US' | 'KR', Record<TimeKind, { at: string; expect: string }>> = {
  US: {
    'open-sharp': { at: '2027-03-10T14:30:00Z', expect: 'OPEN' },
    'one-minute-before-close': { at: '2027-03-10T20:59:00Z', expect: 'OPEN' },
    'close-sharp': { at: '2027-03-10T21:00:00Z', expect: 'MARKET_CLOSED_OUTSIDE_SESSION' },
    'early-close-1300': { at: '2027-03-11T18:00:00Z', expect: 'MARKET_CLOSED_EARLY_CLOSE' },
    holiday: { at: '2027-03-12T15:00:00Z', expect: 'MARKET_HOLIDAY' },
    'dst-transition-day': { at: '2027-03-14T14:30:00Z', expect: 'MARKET_CLOSED_OUTSIDE_SESSION' }, // 일요일
  },
  KR: {
    'open-sharp': { at: '2027-03-10T00:00:00Z', expect: 'OPEN' },
    'one-minute-before-close': { at: '2027-03-10T06:29:00Z', expect: 'OPEN' },
    'close-sharp': { at: '2027-03-10T06:30:00Z', expect: 'MARKET_CLOSED_OUTSIDE_SESSION' },
    'early-close-1300': { at: '2027-03-11T04:00:00Z', expect: 'OPEN' }, // KST 13:00, 조기종료 없음
    holiday: { at: '2027-03-09T01:00:00Z', expect: 'MARKET_HOLIDAY' },
    'dst-transition-day': { at: '2027-03-14T00:30:00Z', expect: 'MARKET_CLOSED_OUTSIDE_SESSION' }, // 일요일
  },
};

type Row = { id: string; market: 'US' | 'KR' | null; currency: string; eligible: string };
const INSTRUMENTS: Row[] = [
  { id: 'SYN-US-A', market: 'US', currency: 'USD', eligible: 'OK' },
  { id: 'SYN-US-E', market: 'US', currency: 'USD', eligible: 'OK' },
  { id: 'SYN-KR-A', market: 'KR', currency: 'KRW', eligible: 'OK' },
  { id: 'SYN-KR-E', market: 'KR', currency: 'KRW', eligible: 'OK' },
  { id: 'SYN-X', market: 'US', currency: 'USD', eligible: 'INSTRUMENT_EXCLUDED_LEVERAGED' },
  { id: 'SYN-UNKNOWN', market: null, currency: 'USD', eligible: 'INSTRUMENT_UNKNOWN' },
];

function inputResult(kind: InputKind, currency: string): string {
  try {
    Money.parse(inputFor(kind, currency));
    return 'OK';
  } catch (e) {
    return e instanceof DomainError ? e.code : 'OTHER';
  }
}

function sessionResult(market: 'US' | 'KR' | null, at: string): string {
  if (market === null) return 'NO_CALENDAR';
  const r = calendar.check(market, parseInstant(at));
  return r.open ? 'OPEN' : r.code;
}

let combos = 0;
for (const kind of Object.keys(INPUT_EXPECT) as InputKind[]) {
  for (const time of Object.keys(TIMES.US) as TimeKind[]) {
    for (const row of INSTRUMENTS) {
      combos++;
      it(`[입력 ${kind}] × [시각 ${time}] × [종목 ${row.id}]`, () => {
        const t = row.market === null ? null : TIMES[row.market][time];
        expect(inputResult(kind, row.currency)).toBe(INPUT_EXPECT[kind]);
        expect(sessionResult(row.market, t?.at ?? '')).toBe(t === null ? 'NO_CALENDAR' : t.expect);
        const e = catalog.candidateEligibility(row.id);
        expect(e.eligible ? 'OK' : e.code).toBe(row.eligible);
      });
    }
  }
}

describe('조합 수', () => {
  it('입력 5 × 시각 6 × 종목 6 = 180가지를 모두 돌렸다', () => {
    expect(combos).toBe(180);
  });
});
