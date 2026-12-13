// AC-13 정수 lot·비용·잔여 현금(PF-F03), AC-14 비중·편차·turnover·경계(PF-F04). 기대값은 센트 정수 산술(독립 oracle)과 기획서 값이다.
import { describe, expect, it } from 'vitest';
import { affordability, compareWeights, exceedsBand, lotQuantity, maxAbsDeviation, oneWayTurnover, planBuyFromAmount, turnoverExceeds } from '../src/domain/allocation.ts';
import { Decimal } from '../src/domain/decimal.ts';

const d = (s: string) => Decimal.parse(s);

/** 독립 oracle: domain을 쓰지 않고 센트(정수)로만 계산한다. */
function oracle(cashCents: bigint, floorCents: bigint, priceCents: bigint, feeCents: bigint, qty: bigint) {
  const unit = priceCents + feeCents;
  const available = cashCents - floorCents;
  const required = qty * unit;
  return { required, available, remaining: cashCents - required, availableAfter: available - required, max: available > 0n ? available / unit : 0n };
}

const input = (qty: bigint) => ({ quantity: qty, price: d('100.00'), feePerShare: d('1.00'), lotSize: 1n, settledCash: d('1000.00'), reserved: d('0.00'), cashFloor: d('100.00') });

describe('AC-13 정수 lot 수량과 잔여 현금 (PF-F03)', () => {
  it('9주는 비용 909가 가용 900보다 커서 불가이고 수량을 자동으로 줄이지 않는다', () => {
    const o = oracle(100000n, 10000n, 10000n, 100n, 9n);
    const a = affordability(input(9n));
    expect(o.required).toBe(90900n);
    expect(a.ok).toBe(false);
    expect(a.quantity).toBe(9n);
    expect(a.required.cmp(d('909.00'))).toBe(0);
    expect(a.available.cmp(d('900.00'))).toBe(0);
    expect(a.shortfall.cmp(d('9.00'))).toBe(0);
    expect(a.maxAffordableQty).toBe(o.max);
    expect(a.maxAffordableQty).toBe(8n);
  });

  it('8주 변환은 비용 808 · 잔여 현금 192 · 가용 92로 oracle과 같다', () => {
    const o = oracle(100000n, 10000n, 10000n, 100n, 8n);
    const a = planBuyFromAmount(d('800.00'), { price: d('100.00'), feePerShare: d('1.00'), lotSize: 1n, settledCash: d('1000.00'), reserved: d('0.00'), cashFloor: d('100.00') });
    expect(a.quantity).toBe(8n);
    expect(a.ok).toBe(true);
    expect([o.required, o.remaining, o.availableAfter]).toEqual([80800n, 19200n, 9200n]);
    expect(a.required.cmp(d('808.00'))).toBe(0);
    expect(a.remainingCash.cmp(d('192.00'))).toBe(0);
    expect(a.availableAfter.cmp(d('92.00'))).toBe(0);
  });

  it('목표 금액은 lot 배수로 내림하고, 예약과 미결제 현금은 가용에서 빠지거나 들어가지 않는다', () => {
    expect(lotQuantity(d('950.00'), d('100.00'), 1n)).toBe(9n);
    expect(lotQuantity(d('950.00'), d('100.00'), 4n)).toBe(8n); // lot 4: 9주는 8주로 내림(비용 때문이 아니라 lot 변환)
    expect(lotQuantity(d('99.99'), d('100.00'), 1n)).toBe(0n);
    expect(lotQuantity(d('-5.00'), d('100.00'), 1n)).toBe(0n);
    // 예약 303이 잡혀 있으면 가용 597 → 5주(505)는 되고 6주(606)는 안 된다.
    const reserved = { ...input(5n), reserved: d('303.00') };
    expect(affordability(reserved).ok).toBe(true);
    expect(affordability({ ...reserved, quantity: 6n }).ok).toBe(false);
    // 가용이 음수(하한 > 현금)이면 살 수 있는 수량은 0이다.
    expect(affordability({ ...input(1n), settledCash: d('50.00') }).maxAffordableQty).toBe(0n);
  });
});

describe('AC-14 비중·편차·turnover (PF-F04)', () => {
  const rows = (a: string, b: string, cash = '0') =>
    compareWeights(d('10000.00'), [
      { key: 'A', value: d(a), target: d('0.60') },
      { key: 'B', value: d(b), target: d('0.40') },
      { key: 'CASH', value: d(cash), target: d('0') },
    ]);

  it('A 66% / B 34% 대 목표 60/40은 편차 6%p · 편도 turnover 0.06이고 상한 0.10은 통과, 0.05는 초과다', () => {
    const r = rows('6600.00', '3400.00');
    const total = d('10000.00');
    expect(r[0]?.deviation?.cmp(d('0.06'))).toBe(0);
    expect(r[1]?.deviation?.cmp(d('-0.06'))).toBe(0);
    expect(maxAbsDeviation(r)?.cmp(d('0.06'))).toBe(0);
    expect(oneWayTurnover(r, total).cmp(d('0.06'))).toBe(0);
    expect(exceedsBand(r, d('0.05'), total)).toBe(true);
    expect(turnoverExceeds(r, d('0.10'), total)).toBe(false);
    expect(turnoverExceeds(r, d('0.05'), total)).toBe(true);
    expect(turnoverExceeds(r, d('0.06'), total)).toBe(false); // 정확히 같으면 초과가 아니다
  });

  it('편차가 정확히 5%p이면 허용 폭 이탈이 아니고, 5%p를 조금이라도 넘으면 이탈이다', () => {
    const total = d('10000.00');
    expect(exceedsBand(rows('6500.00', '3500.00'), d('0.05'), total)).toBe(false);
    expect(exceedsBand(rows('6499.00', '3501.00'), d('0.05'), total)).toBe(false);
    expect(exceedsBand(rows('6501.00', '3499.00'), d('0.05'), total)).toBe(true);
  });

  it('목표와 실제가 같으면 모든 편차가 0이고, 비중 분모는 현금을 포함한 총자산이다', () => {
    const same = rows('6000.00', '4000.00');
    expect(same.map((r) => r.deviation?.isZero())).toEqual([true, true, true]);
    expect(maxAbsDeviation(same)?.isZero()).toBe(true);
    // 현금 1000을 포함한 총자산 10000이 분모다: A 4500은 45%이고 (자산만의 합 9000 기준) 50%가 아니다.
    const withCash = compareWeights(d('10000.00'), [
      { key: 'A', value: d('4500.00'), target: d('0.45') },
      { key: 'B', value: d('4500.00'), target: d('0.45') },
      { key: 'CASH', value: d('1000.00'), target: d('0.10') },
    ]);
    expect(withCash[0]?.actual.cmp(d('0.45'))).toBe(0);
    expect(withCash[2]?.actual.cmp(d('0.10'))).toBe(0);
    expect(withCash.every((r) => r.deviation?.isZero())).toBe(true);
  });

  it('목표가 없는 보유 종목은 편차·turnover에 들어가지 않는다(임의 청산 없음)', () => {
    const r = compareWeights(d('1000.00'), [
      { key: 'A', value: d('600.00'), target: d('0.60') },
      { key: 'X', value: d('400.00'), target: null },
    ]);
    expect(r[1]?.gap).toBeNull();
    expect(exceedsBand(r, d('0.05'), d('1000.00'))).toBe(false);
    expect(oneWayTurnover(r, d('1000.00')).isZero()).toBe(true);
  });
});
