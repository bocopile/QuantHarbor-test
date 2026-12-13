import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors.ts';
import { InstrumentCatalog } from '../src/domain/instruments.ts';
import { loadCoreV1 } from '../src/fixtures/core-v1.ts';

const { catalog } = loadCoreV1();

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof DomainError ? e.code : 'OTHER';
  }
  return 'NO_ERROR';
}

describe('종목 카탈로그(FR-03, AC-4)', () => {
  it('카탈로그 조회에서 US·KR 주식·ETF 네 종목이 시장·통화·상품 유형과 함께 SUPPORTED로 나온다', () => {
    const supported = catalog.list().filter((i) => i.supportStatus === 'SUPPORTED').map((i) => [i.instrumentId, i.market, i.currency, i.productType]);
    expect(supported).toEqual([
      ['SYN-US-A', 'US', 'USD', 'STOCK'],
      ['SYN-US-E', 'US', 'USD', 'ETF'],
      ['SYN-KR-A', 'KR', 'KRW', 'STOCK'],
      ['SYN-KR-E', 'KR', 'KRW', 'ETF'],
    ]);
  });

  it('SYN-X는 레버리지 EXCLUDED, SYN-UNKNOWN은 UNKNOWN으로 기록된다', () => {
    expect(catalog.get('SYN-X')).toMatchObject({ supportStatus: 'EXCLUDED', productType: 'LEVERAGED_ETF', statusReason: 'INSTRUMENT_EXCLUDED_LEVERAGED' });
    expect(catalog.get('SYN-UNKNOWN')).toMatchObject({ supportStatus: 'UNKNOWN', market: 'UNKNOWN', currency: null, statusReason: 'INSTRUMENT_UNKNOWN' });
  });

  it('후보 대상: SUPPORTED 네 종목은 가능하고 SYN-X·SYN-UNKNOWN·목록 밖 종목은 이유 코드와 함께 불가다', () => {
    for (const id of ['SYN-US-A', 'SYN-US-E', 'SYN-KR-A', 'SYN-KR-E']) expect(catalog.candidateEligibility(id).eligible).toBe(true);
    expect(catalog.candidateEligibility('SYN-X')).toEqual({ eligible: false, instrumentId: 'SYN-X', code: 'INSTRUMENT_EXCLUDED_LEVERAGED' });
    expect(catalog.candidateEligibility('SYN-UNKNOWN')).toEqual({ eligible: false, instrumentId: 'SYN-UNKNOWN', code: 'INSTRUMENT_UNKNOWN' });
    expect(catalog.candidateEligibility('NOT-IN-CATALOG')).toEqual({ eligible: false, instrumentId: 'NOT-IN-CATALOG', code: 'INSTRUMENT_UNKNOWN' });
  });

  it('후보 대상이 아닌 종목을 requireEligible로 요구하면 같은 이유 코드로 던진다', () => {
    expect(codeOf(() => catalog.requireEligible('SYN-X'))).toBe('INSTRUMENT_EXCLUDED_LEVERAGED');
    expect(codeOf(() => catalog.requireEligible('SYN-UNKNOWN'))).toBe('INSTRUMENT_UNKNOWN');
    expect(catalog.requireEligible('SYN-KR-E').instrumentId).toBe('SYN-KR-E');
  });

  it('잘못된 카탈로그 입력은 거부한다: 미지원 필드, 레버리지 SUPPORTED, 이유 불일치, 중복', () => {
    const ok = { instrument_id: 'T-1', market: 'US', exchange: 'SYN-US', currency: 'USD', product_type: 'STOCK', support_status: 'SUPPORTED', status_reason: null, lot_size: 1 };
    expect(InstrumentCatalog.fromJson([ok]).list()).toHaveLength(1);
    expect(codeOf(() => InstrumentCatalog.fromJson([{ ...ok, short_allowed: true }]))).toBe('SCHEMA_UNKNOWN_FIELD');
    expect(codeOf(() => InstrumentCatalog.fromJson([{ ...ok, product_type: 'LEVERAGED_ETF' }]))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
    expect(codeOf(() => InstrumentCatalog.fromJson([{ ...ok, currency: null }]))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
    expect(codeOf(() => InstrumentCatalog.fromJson([{ ...ok, support_status: 'EXCLUDED' }]))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
    expect(() => InstrumentCatalog.fromJson([ok, ok])).toThrow(/duplicate/);
  });
});
