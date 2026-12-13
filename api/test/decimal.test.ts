import { describe, expect, it } from 'vitest';
import { Decimal, FxRate, Money, Price, Quantity, type RoundingMode } from '../src/domain/decimal.ts';
import { DomainError } from '../src/domain/errors.ts';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

describe('Money 입력 거부(AC-3)', () => {
  it('Money에 JS number를 주면 DECIMAL_NUMBER_INPUT으로 거부한다', () => {
    expect(codeOf(() => Money.parse({ amount: 100, currency: 'USD' }))).toBe('DECIMAL_NUMBER_INPUT');
    expect(codeOf(() => Money.parse({ amount: 0.1, currency: 'USD' }))).toBe('DECIMAL_NUMBER_INPUT');
  });

  it('Money에 NaN·Infinity를 주면 DECIMAL_NOT_FINITE로 거부한다', () => {
    expect(codeOf(() => Money.parse({ amount: Number.NaN, currency: 'USD' }))).toBe('DECIMAL_NOT_FINITE');
    expect(codeOf(() => Money.parse({ amount: Infinity, currency: 'USD' }))).toBe('DECIMAL_NOT_FINITE');
    expect(codeOf(() => Money.parse({ amount: -Infinity, currency: 'USD' }))).toBe('DECIMAL_NOT_FINITE');
    expect(codeOf(() => Money.parse({ amount: 'NaN', currency: 'USD' }))).toBe('DECIMAL_NOT_FINITE');
    expect(codeOf(() => Money.parse({ amount: 'Infinity', currency: 'USD' }))).toBe('DECIMAL_NOT_FINITE');
  });

  it('Money에 미지원 필드를 주면 SCHEMA_UNKNOWN_FIELD로 거부하고 필수 필드가 없으면 SCHEMA_REQUIRED_FIELD_MISSING이다', () => {
    expect(codeOf(() => Money.parse({ amount: '1.00', currency: 'USD', leverage: '2' }))).toBe('SCHEMA_UNKNOWN_FIELD');
    expect(codeOf(() => Money.parse({ amount: '1.00' }))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
    expect(codeOf(() => Money.parse('1.00 USD'))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
  });

  it('형식이 틀린 decimal 문자열은 DECIMAL_INVALID_FORMAT이고 지원하지 않는 통화는 CURRENCY_UNSUPPORTED이다', () => {
    for (const bad of ['', ' 1', '1 ', '1e3', '+1', '1.', '.5', '007', '1,000', '0x10', '--1']) {
      expect(codeOf(() => Money.parse({ amount: bad, currency: 'USD' }))).toBe('DECIMAL_INVALID_FORMAT');
    }
    expect(codeOf(() => Money.parse({ amount: null, currency: 'USD' }))).toBe('DECIMAL_INVALID_FORMAT');
    expect(codeOf(() => Money.parse({ amount: '1.00', currency: 'EUR' }))).toBe('CURRENCY_UNSUPPORTED');
    expect(codeOf(() => Money.parse({ amount: '1.00', currency: 'usd' }))).toBe('CURRENCY_UNSUPPORTED');
  });

  it('자릿수가 DB numeric(38,10)을 넘으면 DECIMAL_SCALE_EXCEEDED이고 한도 안은 받는다', () => {
    expect(codeOf(() => Decimal.parse('0.12345678901'))).toBe('DECIMAL_SCALE_EXCEEDED');
    expect(codeOf(() => Decimal.parse('1'.repeat(29)))).toBe('DECIMAL_SCALE_EXCEEDED');
    expect(Decimal.parse('0.1234567890').toString()).toBe('0.1234567890');
    expect(Decimal.parse(`${'9'.repeat(28)}.${'9'.repeat(10)}`).toString()).toBe(`${'9'.repeat(28)}.${'9'.repeat(10)}`);
  });
});

describe('통화와 연산', () => {
  it('USD+KRW 덧셈과 뺄셈과 비교는 CURRENCY_MISMATCH 오류다', () => {
    const usd = Money.parse({ amount: '1.00', currency: 'USD' });
    const krw = Money.parse({ amount: '1000', currency: 'KRW' });
    expect(codeOf(() => usd.add(krw))).toBe('CURRENCY_MISMATCH');
    expect(codeOf(() => usd.sub(krw))).toBe('CURRENCY_MISMATCH');
    expect(codeOf(() => usd.cmp(krw))).toBe('CURRENCY_MISMATCH');
  });

  it('같은 통화 Money는 자릿수가 달라도 정확히 더하고 뺀다(0.1+0.2는 정확히 0.3)', () => {
    const a = Money.parse({ amount: '0.1', currency: 'USD' });
    const b = Money.parse({ amount: '0.20', currency: 'USD' });
    expect(a.add(b).toJSON()).toEqual({ amount: '0.30', currency: 'USD' });
    expect(b.sub(a).toJSON()).toEqual({ amount: '0.10', currency: 'USD' });
    expect(a.add(b).cmp(Money.parse({ amount: '0.3', currency: 'USD' }))).toBe(0);
  });

  it('가격 × 수량은 정확한 Money이고 F01 예약 303은 qty 3 × (100 + 1)이다', () => {
    const limit = Price.parse({ amount: '100.00', currency: 'USD' });
    const fee = Money.parse({ amount: '1.00', currency: 'USD' });
    const qty = Quantity.parse('3');
    expect(limit.times(qty).add(fee.times(qty)).toJSON()).toEqual({ amount: '303.00', currency: 'USD' });
  });

  it('가격은 0 이하를 거부한다(PRICE_NOT_POSITIVE)', () => {
    expect(codeOf(() => Price.parse({ amount: '0', currency: 'USD' }))).toBe('PRICE_NOT_POSITIVE');
    expect(codeOf(() => Price.parse({ amount: '-1.00', currency: 'USD' }))).toBe('PRICE_NOT_POSITIVE');
    expect(Price.parse({ amount: '0.01', currency: 'USD' }).toJSON().amount).toBe('0.01');
  });
});

describe('Quantity', () => {
  it('정수 문자열만 받는다: 소수는 QUANTITY_NOT_INTEGER, number는 DECIMAL_NUMBER_INPUT, NaN은 DECIMAL_NOT_FINITE', () => {
    expect(Quantity.parse('3').toString()).toBe('3');
    expect(Quantity.parse('0').isZero()).toBe(true);
    expect(codeOf(() => Quantity.parse('1.5'))).toBe('QUANTITY_NOT_INTEGER');
    expect(codeOf(() => Quantity.parse('1.0'))).toBe('QUANTITY_NOT_INTEGER');
    expect(codeOf(() => Quantity.parse(3))).toBe('DECIMAL_NUMBER_INPUT');
    expect(codeOf(() => Quantity.parse(Number.NaN))).toBe('DECIMAL_NOT_FINITE');
    expect(codeOf(() => Quantity.parse('abc'))).toBe('DECIMAL_INVALID_FORMAT');
  });

  it('lot 단위의 배수가 아니면 QUANTITY_LOT_VIOLATION이다', () => {
    expect(Quantity.parse('30', 10n).toString()).toBe('30');
    expect(codeOf(() => Quantity.parse('15', 10n))).toBe('QUANTITY_LOT_VIOLATION');
  });
});

describe('FxRate', () => {
  it('명시한 환율로만 통화를 바꾸고 결과는 대상 통화 자릿수로 명시 반올림한다', () => {
    const fx = FxRate.parse({ base: 'USD', quote: 'KRW', rate: '1300.555' });
    const out = fx.convert(Money.parse({ amount: '1.00', currency: 'USD' }), 'HALF_EVEN');
    expect(out.toJSON()).toEqual({ amount: '1301', currency: 'KRW' });
    expect(codeOf(() => fx.convert(Money.parse({ amount: '1000', currency: 'KRW' }), 'HALF_EVEN'))).toBe('CURRENCY_MISMATCH');
  });

  it('환율에 number·0 이하·같은 통화 쌍·미지원 필드를 주면 거부한다', () => {
    expect(codeOf(() => FxRate.parse({ base: 'USD', quote: 'KRW', rate: 1300 }))).toBe('DECIMAL_NUMBER_INPUT');
    expect(codeOf(() => FxRate.parse({ base: 'USD', quote: 'KRW', rate: '0' }))).toBe('PRICE_NOT_POSITIVE');
    expect(codeOf(() => FxRate.parse({ base: 'USD', quote: 'USD', rate: '1' }))).toBe('CURRENCY_UNSUPPORTED');
    expect(codeOf(() => FxRate.parse({ base: 'USD', quote: 'KRW', rate: '1', source: 'x' }))).toBe('SCHEMA_UNKNOWN_FIELD');
  });
});

// ---- 반올림: 기대값은 구현과 다른 방식(바닥 나눗셈 + 나머지)으로 따로 계산한 oracle이다.
function floorDiv(n: bigint, d: bigint): bigint {
  const q = n / d;
  return n % d !== 0n && n < 0n !== d < 0n ? q - 1n : q;
}
/** coef/10^k 를 소수 둘째 자리(100분의 1)로 반올림한 정수. 명시한 모드의 정의를 그대로 옮겼다. */
function oracle(coef: bigint, k: number, mode: RoundingMode): bigint {
  const d = 10n ** BigInt(k);
  const q = floorDiv(coef, d);
  const r = coef - q * d; // 0 <= r < d
  const twice = 2n * r;
  const exact = r === 0n;
  const negative = coef < 0n;
  switch (mode) {
    case 'FLOOR':
      return q;
    case 'CEILING':
      return exact ? q : q + 1n;
    case 'DOWN':
      return negative && !exact ? q + 1n : q;
    case 'UP':
      return negative ? q : exact ? q : q + 1n;
    case 'HALF_UP': // 0에서 먼 쪽
      return twice > d || (twice === d && !negative) ? q + 1n : q;
    case 'HALF_DOWN': // 0에 가까운 쪽
      return twice > d || (twice === d && negative) ? q + 1n : q;
    case 'HALF_EVEN':
      return twice > d || (twice === d && q % 2n !== 0n) ? q + 1n : q;
  }
}

describe('반올림 oracle(NFR-01)', () => {
  it('HALF_EVEN은 0.005 경계에서 짝수 쪽으로 간다', () => {
    const cases: [string, string][] = [
      ['0.005', '0.00'],
      ['0.015', '0.02'],
      ['0.025', '0.02'],
      ['0.035', '0.04'],
      ['-0.005', '0.00'],
      ['-0.015', '-0.02'],
      ['-0.025', '-0.02'],
      ['0.004', '0.00'],
      ['0.006', '0.01'],
      ['1.005', '1.00'],
      ['2.675', '2.68'],
    ];
    for (const [input, expected] of cases) expect(Decimal.parse(input).rescale(2, 'HALF_EVEN').toString()).toBe(expected);
  });

  it('HALF_UP은 0에서 먼 쪽, HALF_DOWN은 0에 가까운 쪽으로 간다', () => {
    expect(Decimal.parse('0.005').rescale(2, 'HALF_UP').toString()).toBe('0.01');
    expect(Decimal.parse('-0.005').rescale(2, 'HALF_UP').toString()).toBe('-0.01');
    expect(Decimal.parse('0.005').rescale(2, 'HALF_DOWN').toString()).toBe('0.00');
    expect(Decimal.parse('-0.015').rescale(2, 'HALF_DOWN').toString()).toBe('-0.01');
    expect(Decimal.parse('0.016').rescale(2, 'HALF_DOWN').toString()).toBe('0.02');
  });

  it('DOWN·UP·FLOOR·CEILING은 방향이 정의대로다', () => {
    const at = (mode: RoundingMode, s: string) => Decimal.parse(s).rescale(2, mode).toString();
    expect([at('DOWN', '0.019'), at('DOWN', '-0.019')]).toEqual(['0.01', '-0.01']);
    expect([at('UP', '0.011'), at('UP', '-0.011')]).toEqual(['0.02', '-0.02']);
    expect([at('FLOOR', '0.019'), at('FLOOR', '-0.011')]).toEqual(['0.01', '-0.02']);
    expect([at('CEILING', '0.011'), at('CEILING', '-0.019')]).toEqual(['0.02', '-0.01']);
  });

  it('모든 모드가 -2.5..2.5 구간의 1/1000 격자 전체에서 oracle과 일치한다', () => {
    const modes: RoundingMode[] = ['HALF_EVEN', 'HALF_UP', 'HALF_DOWN', 'DOWN', 'UP', 'FLOOR', 'CEILING'];
    let checked = 0;
    for (let c = -2500n; c <= 2500n; c++) {
      const x = Decimal.of(c, 3);
      for (const mode of modes) {
        expect(x.rescale(2, mode).coef).toBe(oracle(c, 1, mode));
        checked++;
      }
    }
    expect(checked).toBe(5001 * 7);
  });

  it('나눗셈은 scale 10에서 HALF_EVEN으로 1/3, 2/3, 1/8을 정확히 낸다', () => {
    const one = Decimal.parse('1');
    expect(one.div(Decimal.parse('3'), 10, 'HALF_EVEN').toString()).toBe('0.3333333333');
    expect(Decimal.parse('2').div(Decimal.parse('3'), 10, 'HALF_EVEN').toString()).toBe('0.6666666667');
    expect(one.div(Decimal.parse('8'), 2, 'HALF_EVEN').toString()).toBe('0.12');
    expect(one.div(Decimal.parse('8'), 2, 'HALF_UP').toString()).toBe('0.13');
    expect(Decimal.parse('-1').div(Decimal.parse('8'), 2, 'HALF_EVEN').toString()).toBe('-0.12');
  });

  it('KRW 표시 자릿수 0에서 HALF_EVEN은 1234.5→1234, 1235.5→1236이고 USD는 2자리다', () => {
    const krw = (s: string) => Money.parse({ amount: s, currency: 'KRW' }).toCurrencyPrecision('HALF_EVEN').toJSON().amount;
    expect([krw('1234.5'), krw('1235.5'), krw('1234.4')]).toEqual(['1234', '1236', '1234']);
    expect(Money.parse({ amount: '10.005', currency: 'USD' }).toCurrencyPrecision('HALF_EVEN').toJSON().amount).toBe('10.00');
  });

  it('자릿수를 줄이는 호출은 모드를 반드시 받는다(모드 없이는 줄이지 못한다)', () => {
    // @ts-expect-error 모드 인자가 필수다
    const missing = () => Decimal.parse('1.005').rescale(2);
    expect(missing).toThrow();
  });
});

describe('표기와 정규화', () => {
  it('toString은 자릿수를 보존하고 normalized는 뒤 0을 뗀다(-0은 0)', () => {
    expect(Decimal.parse('1.50').toString()).toBe('1.50');
    expect(Decimal.parse('1.50').normalized()).toBe('1.5');
    expect(Decimal.parse('100.00').normalized()).toBe('100');
    expect(Decimal.parse('-0.00').normalized()).toBe('0');
    expect(Decimal.parse('-0').toString()).toBe('0');
    expect(Decimal.parse('0.05').toString()).toBe('0.05');
    expect(Decimal.parse('-0.05').toString()).toBe('-0.05');
  });

  it('자릿수가 달라도 같은 값이면 같다고 비교한다', () => {
    expect(Decimal.parse('1.0').eq(Decimal.parse('1.000'))).toBe(true);
    expect(Decimal.parse('0.06').cmp(Decimal.parse('0.05'))).toBe(1);
    expect(Decimal.parse('-1').cmp(Decimal.parse('0'))).toBe(-1);
  });
});
