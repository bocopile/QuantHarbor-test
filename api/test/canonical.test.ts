import { describe, expect, it } from 'vitest';
import { canonicalize, economicHash, sha256Hex } from '../src/domain/canonical.ts';
import { Decimal, FxRate, Money, Price, Quantity } from '../src/domain/decimal.ts';
import { DomainError } from '../src/domain/errors.ts';

describe('canonical JSON · SHA-256(AC-3, NFR-02)', () => {
  it('키 순서만 다른 같은 경제 입력은 canonical SHA-256이 같다', () => {
    const a = { account_id: 'SYN-ACCT-1', side: 'BUY', qty: '3', limit: { amount: '100.00', currency: 'USD' }, legs: [{ x: '1', y: '2' }] };
    const b = { legs: [{ y: '2', x: '1' }], limit: { currency: 'USD', amount: '100.00' }, qty: '3', side: 'BUY', account_id: 'SYN-ACCT-1' };
    expect(economicHash(a)).toBe(economicHash(b));
    expect(economicHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('경제 값이 하나라도 다르면 hash가 다르다', () => {
    const base = { qty: '3', limit: '100.00' };
    expect(economicHash(base)).not.toBe(economicHash({ qty: '4', limit: '100.00' }));
    expect(economicHash({ list: ['a', 'b'] })).not.toBe(economicHash({ list: ['b', 'a'] }));
  });

  it('알려진 입력의 SHA-256은 표준 값과 같다(구현 비교가 아닌 외부 기준)', () => {
    // sha256("") 과 sha256("abc") 의 공개된 값
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(economicHash({})).toBe(sha256Hex('{}'));
  });

  it('출력은 공백 없는 키 정렬 JSON이다(UTF-16 코드 단위 순)', () => {
    expect(canonicalize({ b: 1, a: [true, null, 'x'], 'ä': 2, Z: 3 })).toBe('{"Z":3,"a":[true,null,"x"],"b":1,"ä":2}');
  });

  it('Decimal·Money·Price·Quantity·FxRate는 뒤 0을 떼어 같은 값이면 같은 hash다', () => {
    expect(economicHash({ m: Money.parse({ amount: '100.00', currency: 'USD' }) })).toBe(economicHash({ m: Money.parse({ amount: '100', currency: 'USD' }) }));
    expect(economicHash({ p: Price.parse({ amount: '99.50', currency: 'USD' }) })).toBe(economicHash({ p: Price.parse({ amount: '99.5', currency: 'USD' }) }));
    expect(economicHash({ d: Decimal.parse('0.60') })).toBe(economicHash({ d: Decimal.parse('0.6') }));
    expect(economicHash({ f: FxRate.parse({ base: 'USD', quote: 'KRW', rate: '1300.50' }) })).toBe(
      economicHash({ f: FxRate.parse({ base: 'USD', quote: 'KRW', rate: '1300.5' }) }),
    );
    expect(canonicalize({ q: Quantity.parse('3') })).toBe('{"q":"3"}');
    expect(canonicalize({ d: Decimal.parse('-0.00') })).toBe('{"d":"0"}');
  });

  it('통화가 다르면 금액이 같아도 hash가 다르다', () => {
    expect(economicHash(Money.parse({ amount: '1000', currency: 'USD' }))).not.toBe(economicHash(Money.parse({ amount: '1000', currency: 'KRW' })));
  });

  it('request_id·recorded_at 같은 비경제 메타는 어느 깊이에서든 hash에 영향을 주지 않는다', () => {
    const a = { request_id: 'r1', recorded_at: '2027-03-10T14:30:00Z', body: { qty: '3', correlation_id: 'c1' } };
    const b = { request_id: 'r2', recorded_at: '2027-03-11T00:00:00Z', body: { qty: '3', correlation_id: 'c2' } };
    expect(economicHash(a)).toBe(economicHash(b));
    expect(economicHash(a)).toBe(economicHash({ body: { qty: '3' } }));
  });

  it('float·undefined·bigint·Date·클래스 인스턴스는 hash 입력으로 거부한다', () => {
    const code = (v: unknown): string => {
      try {
        economicHash(v);
      } catch (e) {
        return e instanceof DomainError ? e.code : 'OTHER';
      }
      return 'NO_ERROR';
    };
    expect(code({ x: 0.1 })).toBe('CANONICAL_UNSUPPORTED_VALUE');
    expect(code({ x: Number.NaN })).toBe('CANONICAL_UNSUPPORTED_VALUE');
    expect(code({ x: Infinity })).toBe('CANONICAL_UNSUPPORTED_VALUE');
    expect(code({ x: undefined })).toBe('CANONICAL_UNSUPPORTED_VALUE');
    expect(code({ x: 1n })).toBe('CANONICAL_UNSUPPORTED_VALUE');
    expect(code({ x: new Date(0) })).toBe('CANONICAL_UNSUPPORTED_VALUE');
    expect(code({ x: 3 })).toBe('NO_ERROR');
  });
});
