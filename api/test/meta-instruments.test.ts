// UI-08 공통 헤더 GET /api/v1/meta, AC-4 종목 카탈로그와 AC-9 시세 상태 GET /api/v1/instruments (계약 v0.3.0).
// 기대값은 fixture(core-v1.json)와 수용 기준에서 왔다: 지원 네 종목, SYN-X 제외, SYN-UNKNOWN 불명, 신선도 한도 60초.
import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/domain/decimal.ts';
import { dict, makeExec } from './helpers/exec.ts';
import { makeHarness, VIEWER_TOKEN, OTHER_TOKEN } from './helpers/app.ts';

const rows = (body: unknown): Record<string, unknown>[] => dict(body)['data'] as Record<string, unknown>[];

describe('GET /api/v1/instruments (AC-4 · AC-9)', () => {
  it('SYN-US-A·SYN-US-E·SYN-KR-A·SYN-KR-E는 시장·통화·상품 유형과 함께 SUPPORTED이고, SYN-X는 EXCLUDED, SYN-UNKNOWN은 UNKNOWN과 이유 코드를 가진다', async () => {
    const h = await makeHarness();
    const r = await h.get('/api/v1/instruments');
    expect(r.status).toBe(200);
    const byId = new Map(rows(r.body).map((i) => [String(i['instrument_id']), i]));
    expect([...byId.keys()].sort()).toEqual(['SYN-KR-A', 'SYN-KR-E', 'SYN-UNKNOWN', 'SYN-US-A', 'SYN-US-E', 'SYN-X']);
    const pick4 = (id: string) => ['market', 'currency', 'product_type', 'support_status', 'status_reason', 'lot_size'].map((k) => byId.get(id)?.[k]);
    expect(pick4('SYN-US-A')).toEqual(['US', 'USD', 'STOCK', 'SUPPORTED', null, 1]);
    expect(pick4('SYN-US-E')).toEqual(['US', 'USD', 'ETF', 'SUPPORTED', null, 1]);
    expect(pick4('SYN-KR-A')).toEqual(['KR', 'KRW', 'STOCK', 'SUPPORTED', null, 1]);
    expect(pick4('SYN-KR-E')).toEqual(['KR', 'KRW', 'ETF', 'SUPPORTED', null, 1]);
    expect(pick4('SYN-X')).toEqual(['US', 'USD', 'LEVERAGED_ETF', 'EXCLUDED', 'INSTRUMENT_EXCLUDED_LEVERAGED', 1]);
    expect(pick4('SYN-UNKNOWN')).toEqual(['UNKNOWN', null, 'UNKNOWN', 'UNKNOWN', 'INSTRUMENT_UNKNOWN', 1]);
    expect(byId.get('SYN-US-A')?.['exchange']).toBe('SYN-US');
  });

  it('시세 관측이 없으면 MISSING(가격 null), 신선하면 READY(가격), 한도(60초)를 넘으면 STALE이고 가격을 0이나 이전 값으로 대체하지 않는다', async () => {
    const h = await makeHarness();
    const quoteOf = async (id: string): Promise<Record<string, unknown>> => dict(rows((await h.get('/api/v1/instruments')).body).find((i) => i['instrument_id'] === id)?.['quote']);
    const missing = await quoteOf('SYN-KR-A');
    expect([missing['state'], missing['price'], dict(missing['reason'])['code']]).toEqual(['MISSING', null, 'QUOTE_MISSING']);

    const now = h.clock.now();
    h.store.putQuote({ instrumentId: 'SYN-KR-A', sourceId: 'syn-feed', fetch: 'OK', rows: 1, complete: true, price: Decimal.parse('70000'), asOf: now, receivedAt: now });
    const ready = await quoteOf('SYN-KR-A');
    expect([ready['state'], ready['price'], ready['source_id'], ready['reason']]).toEqual(['READY', '70000', 'syn-feed', null]);

    h.clock.set(new Date(now + 61_000).toISOString());
    const stale = await quoteOf('SYN-KR-A');
    expect([stale['state'], stale['price'], dict(stale['reason'])['code']]).toEqual(['STALE', null, 'QUOTE_STALE']);
  });

  it('인증이 없으면 401 AUTH_REQUIRED, 모르는 쿼리는 400이고, POST는 405다', async () => {
    const h = await makeHarness();
    expect(dict(dict((await h.get('/api/v1/instruments', null)).body)['error'])['code']).toBe('AUTH_REQUIRED');
    expect((await h.get('/api/v1/instruments?x=1')).status).toBe(400);
    expect((await h.send('POST', '/api/v1/instruments', VIEWER_TOKEN)).status).toBe(405);
  });
});

describe('GET /api/v1/meta (UI-08)', () => {
  it('환경 SYNTHETIC·가상 시계·세션·주체·열람 계좌·시간 설정을 낸다(세션이 ACTIVE면 state READY)', async () => {
    const h = await makeExec();
    try {
      // 시나리오가 정책 적용·대사·재개를 하므로 세션이 ACTIVE가 된다.
      await h.qhOk(['seed', '--scenario', 'f01']);
      const r = await h.get('/api/v1/meta');
      expect(r.status).toBe(200);
      expect(dict(r.body)['state']).toBe('READY');
      const d = dict(dict(r.body)['data']);
      expect(d['environment']).toBe('SYNTHETIC');
      expect(d['clock_now']).toBe(dict(r.body)['as_of']);
      expect(dict(d['session'])['status']).toBe('ACTIVE');
      expect(dict(d['principal'])['role']).toBe('VIEWER');
      expect(d['accounts']).toEqual(['SYN-ACCT-1', 'SYN-ACCT-2', 'SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04']);
      expect(d['settings']).toEqual({ quote_freshness_seconds: 60, analysis_slot_minutes: 15, candidate_ttl_minutes: 15 });
    } finally {
      await h.close();
    }
  });

  it('세션이 STOPPED이면 state BLOCKED와 사유를 낸다(중단을 숨기지 않는다)', async () => {
    const h = await makeExec();
    try {
      const d = dict(dict((await h.get('/api/v1/meta')).body));
      expect(d['state']).toBe('BLOCKED');
      expect(dict(dict(d['data'])['session'])['status']).toBe('STOPPED');
    } finally {
      await h.close();
    }
  });

  it('열람 범위가 다른 토큰은 자기 계좌만 보고, 인증이 없으면 401이다', async () => {
    const h = await makeHarness();
    expect(dict(dict(dict((await h.get('/api/v1/meta', OTHER_TOKEN)).body)['data']))['accounts']).toEqual(['SYN-ACCT-2']);
    expect((await h.get('/api/v1/meta', null)).status).toBe(401);
    expect((await h.get('/api/v1/meta?x=1')).status).toBe(400);
  });
});
