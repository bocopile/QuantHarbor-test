// AC-27 읽기 전용 HTTP·봉투·권한, AC-37 health. 모두 실제 HTTP 요청(inject)으로 본다.
import { describe, expect, it } from 'vitest';
import { sha256OfToken, type MemoryStore } from '../src/adapters/memory/store.ts';
import { createApp, parseCorsOrigins } from '../src/http/server.ts';
import { cashOf, find, ingestAll, buyFill, makeHarness, numberLeaves, OTHER_TOKEN, pick, VIEWER_TOKEN } from './helpers/app.ts';

const ACCT = 'SYN-ACCT-1';

describe('AC-27 읽기 전용: 쓰기 메서드는 405', () => {
  it('POST /api/v1/accounts는 405 READ_ONLY_API이고 PUT·PATCH·DELETE·HEAD도 모든 경로에서 405다', async () => {
    const h = await makeHarness();
    const r = await h.send('POST', '/api/v1/accounts');
    expect(r.status).toBe(405);
    expect(pick(r.body, 'error.code')).toBe('READ_ONLY_API');
    expect(pick(r.body, 'error.reason')).toEqual(expect.any(String));
    expect(pick(r.body, 'error.next_action')).toEqual(expect.any(String));
    expect(r.headers['allow']).toBe('GET, OPTIONS');
    for (const url of ['/api/v1/accounts', `/api/v1/accounts/${ACCT}/assets`, `/api/v1/accounts/${ACCT}/ledger`, '/api/v1/health', '/health', '/api/v1/nothing-here']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] as const) {
        const x = await h.send(method, url, null); // 토큰이 없어도 405다(쓰기 경로 자체가 없다)
        expect(x.status, `${method} ${url}`).toBe(405);
      }
    }
  });

  it('쓰기 요청은 405로 끝나고 원장·현금을 바꾸지 못한다', async () => {
    const h = await makeHarness();
    const before = (await h.get(`/api/v1/accounts/${ACCT}/assets`)).body;
    await h.send('POST', `/api/v1/accounts/${ACCT}/ledger`);
    await h.send('DELETE', `/api/v1/accounts/${ACCT}`);
    const after = (await h.get(`/api/v1/accounts/${ACCT}/assets`)).body;
    expect(pick(after, 'data')).toEqual(pick(before, 'data'));
  });
});

describe('AC-27 인증·계좌 범위', () => {
  it('토큰이 없으면 401 AUTH_REQUIRED, 모르는 토큰·형식 오류는 401 AUTH_INVALID이고 reason·next_action이 있다', async () => {
    const h = await makeHarness();
    const none = await h.get('/api/v1/accounts', null);
    expect(none.status).toBe(401);
    expect(pick(none.body, 'error.code')).toBe('AUTH_REQUIRED');
    expect(pick(none.body, 'error.reason')).toEqual(expect.any(String));
    expect(pick(none.body, 'error.next_action')).toEqual(expect.any(String));
    for (const bad of ['fake-qh-test-unknown-token-0000000000009', 'short']) { // agentcrew:allow-secret
      const r = await h.get(`/api/v1/accounts/${ACCT}/assets`, bad);
      expect(r.status, bad).toBe(401);
      expect(pick(r.body, 'error.code'), bad).toBe('AUTH_INVALID');
    }
    const basic = await h.get('/api/v1/accounts', null, { authorization: 'Basic abc' });
    expect(pick(basic.body, 'error.code')).toBe('AUTH_INVALID');
  });

  it('다른 계좌 토큰은 403 ACCOUNT_FORBIDDEN이고 본문에 스택·내부 정보가 없다', async () => {
    const h = await makeHarness();
    for (const path of ['assets', 'ledger']) {
      const r = await h.get(`/api/v1/accounts/${ACCT}/${path}`, OTHER_TOKEN);
      expect(r.status, path).toBe(403);
      expect(pick(r.body, 'error.code'), path).toBe('ACCOUNT_FORBIDDEN');
      expect(pick(r.body, 'error.reason'), path).toEqual(expect.any(String));
      expect(pick(r.body, 'error.next_action'), path).toEqual(expect.any(String));
      expect(r.text, path).not.toMatch(/\bat \S+\.(ts|js)|node_modules|stack|Error:/);
      expect(pick(r.body, 'data'), path).toBeUndefined();
    }
    // 존재하지 않는 계좌도 범위 밖이면 403과 같은 본문 구조(존재 여부를 흘리지 않는다).
    const ghost = await h.get('/api/v1/accounts/NO-SUCH-ACCT/assets', OTHER_TOKEN);
    expect(ghost.status).toBe(403);
    expect(pick(ghost.body, 'error.code')).toBe('ACCOUNT_FORBIDDEN');
    // 허용된 계좌는 같은 토큰으로 읽힌다.
    expect((await h.get('/api/v1/accounts/SYN-ACCT-2/assets', OTHER_TOKEN)).status).toBe(200);
  });

  it('범위 안이지만 없는 계좌는 404 NOT_FOUND다', async () => {
    const h = await makeHarness();
    h.store.addPrincipal(sha256OfToken('fake-qh-test-ghost-token-00000000004'), { principalId: 'PRN-GHOST', role: 'VIEWER', accountIds: new Set(['GHOST-ACCT']) }); // agentcrew:allow-secret
    const r = await h.get('/api/v1/accounts/GHOST-ACCT/assets', 'fake-qh-test-ghost-token-00000000004'); // agentcrew:allow-secret
    expect(r.status).toBe(404);
    expect(pick(r.body, 'error.code')).toBe('NOT_FOUND');
  });

  it('회수된 토큰은 다음 요청부터 401이다', async () => {
    const h = await makeHarness();
    expect((await h.get('/api/v1/accounts')).status).toBe(200);
    h.store.revokePrincipal(sha256OfToken(VIEWER_TOKEN));
    const r = await h.get('/api/v1/accounts');
    expect(r.status).toBe(401);
    expect(pick(r.body, 'error.code')).toBe('AUTH_INVALID');
  });

  it('토큰이 볼 수 있는 계좌만 목록에 나온다', async () => {
    const h = await makeHarness();
    const all = pick((await h.get('/api/v1/accounts')).body, 'data') as { account_id: string }[];
    expect(all.map((a) => a.account_id)).toEqual(['SYN-ACCT-1', 'SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04', 'SYN-ACCT-2']);
    const mine = pick((await h.get('/api/v1/accounts', OTHER_TOKEN)).body, 'data') as { account_id: string }[];
    expect(mine.map((a) => a.account_id)).toEqual(['SYN-ACCT-2']);
  });

  it('내부 예외는 500 INTERNAL_ERROR로만 나가고 예외 메시지·스택은 응답에 없다', async () => {
    const h = await makeHarness();
    h.store.ledgerAll = () => Promise.reject(new Error('boom-secret-connection-string postgres://u:p@h/db'));
    const r = await h.get(`/api/v1/accounts/${ACCT}/assets`);
    expect(r.status).toBe(500);
    expect(pick(r.body, 'error.code')).toBe('INTERNAL_ERROR');
    expect(r.text).not.toMatch(/boom|postgres:|secret|\bat \S+\.(ts|js)/);
  });
});

describe('AC-27 응답 봉투', () => {
  it('성공 응답은 schema_version·request_id·correlation_id·as_of·state·data_version·source_ref·page.complete를 모두 담는다', async () => {
    const h = await makeHarness();
    for (const url of ['/api/v1/accounts', `/api/v1/accounts/${ACCT}/assets`, `/api/v1/accounts/${ACCT}/ledger`, '/api/v1/health']) {
      const r = await h.get(url, VIEWER_TOKEN, { 'x-correlation-id': 'corr-test-123' });
      expect(r.status, url).toBe(200);
      expect(pick(r.body, 'schema_version'), url).toBe(1);
      expect(pick(r.body, 'request_id'), url).toMatch(/^req-/);
      expect(pick(r.body, 'correlation_id'), url).toBe('corr-test-123');
      expect(pick(r.body, 'as_of'), url).toBe('2027-03-10T14:30:00Z'); // 가상 시계
      expect(pick(r.body, 'state'), url).toEqual(expect.any(String));
      expect(pick(r.body, 'data_version'), url).toEqual(expect.any(String));
      expect(pick(r.body, 'source_ref'), url).toBe('memory:core-v1');
      expect(pick(r.body, 'page.complete'), url).toBe(true);
      expect(pick(r.body, 'page.next_cursor'), url).toBeNull();
    }
    const a = await h.get('/api/v1/accounts');
    const b = await h.get('/api/v1/accounts');
    expect(pick(a.body, 'request_id')).not.toBe(pick(b.body, 'request_id'));
    expect(pick(a.body, 'correlation_id')).toBe(pick(a.body, 'request_id')); // 헤더가 없으면 request_id를 쓴다
  });

  it('오류 응답에도 request_id·correlation_id가 있고 형식이 틀린 correlation 헤더는 무시한다', async () => {
    const h = await makeHarness();
    const r = await h.get('/api/v1/accounts', null, { 'x-correlation-id': 'bad id with spaces' });
    expect(r.status).toBe(401);
    expect(pick(r.body, 'request_id')).toMatch(/^req-/);
    expect(pick(r.body, 'correlation_id')).toBe(pick(r.body, 'request_id'));
  });

  it('모르는 경로는 404 NOT_FOUND 오류 봉투다', async () => {
    const h = await makeHarness();
    const r = await h.get('/api/v1/nothing-here');
    expect(r.status).toBe(404);
    expect(pick(r.body, 'error.code')).toBe('NOT_FOUND');
  });

  it('/ledger는 seq 오름차순 페이지로 나오고 cursor를 따라가면 모든 사건이 한 번씩 나온다', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, [...buyFill('F01-FILL-1', '1', '99.00', '1.00'), ...buyFill('F01-FILL-2', '2', '98.00', '2.00')]);
    const url = `/api/v1/accounts/${ACCT}/ledger`;
    const seqs: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const r = await h.get(`${url}?limit=3${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
      expect(r.status).toBe(200);
      const events = pick(r.body, 'data') as { seq: number }[];
      seqs.push(...events.map((e) => e.seq));
      pages++;
      cursor = pick(r.body, 'page.next_cursor') as string | null;
      expect(pick(r.body, 'page.complete')).toBe(cursor === null);
      if (cursor === null) break;
      expect(events).toHaveLength(3);
    }
    // 시드 baseline 3건(USD·KRW 현금, SYN-US-A 보유) + 체결·수수료 4건
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pages).toBe(3);
  });

  it('limit·cursor가 틀리면 조용히 자르지 않고 400 INVALID_QUERY다', async () => {
    const h = await makeHarness();
    const base = `/api/v1/accounts/${ACCT}/ledger`;
    for (const q of ['limit=0', 'limit=201', 'limit=abc', 'limit=-1', 'limit=1.5', 'cursor=!!!', 'cursor=bm90LWEtY3Vyc29y', 'foo=1', 'limit=1&limit=2']) {
      const r = await h.get(`${base}?${q}`);
      expect(r.status, q).toBe(400);
      expect(pick(r.body, 'error.code'), q).toBe('INVALID_QUERY');
    }
    expect((await h.get(`${base}?limit=200`)).status).toBe(200);
    expect((await h.get(`${base}?limit=1`)).status).toBe(200);
  });

  it('원장 사건 응답은 계약의 필드를 갖고 금액은 통화 자릿수 문자열이다', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, buyFill('F01-FILL-1', '1', '99.00', '1.00'));
    const ev = find((await h.get(`/api/v1/accounts/${ACCT}/ledger`)).body, 'data', 'event_id', 'F01-FILL-1');
    expect(ev).toMatchObject({
      event_type: 'TRADE',
      currency: 'USD',
      settled_cash_delta: '-99.00',
      unsettled_cash_delta: '0.00',
      instrument_id: 'SYN-US-A',
      quantity_delta: '1',
      cost_delta: '99.00',
      cost_status: 'KNOWN',
      settle_at: null,
      economic_at: '2027-03-10T14:31:00Z',
      recorded_at: '2027-03-10T14:30:00Z',
      source_ref: 'synbroker:F01-FILL-1',
      is_cashflow: false,
    });
    expect(pick(ev, 'payload_hash')).toMatch(/^[0-9a-f]{64}$/);
    const krw = find((await h.get(`/api/v1/accounts/${ACCT}/ledger`)).body, 'data', 'event_id', `BASE-${ACCT}-CASH-KRW`);
    expect(pick(krw, 'settled_cash_delta')).toBe('1000000'); // KRW는 소수 0자리
    expect(numberLeaves(ev)).toEqual(['seq']);
  });

  it('/assets의 현금은 통화마다 한 줄이고 하한이 없는 통화(KRW)의 가용금은 UNKNOWN(null)이다', async () => {
    const h = await makeHarness();
    const r = await h.get(`/api/v1/accounts/${ACCT}/assets`);
    expect(pick(cashOf(r.body, 'USD'), 'available')).toBe('900.00');
    expect(pick(cashOf(r.body, 'KRW'), 'cash_floor')).toBeNull();
    expect(pick(cashOf(r.body, 'KRW'), 'available')).toBeNull();
    expect(find(r.body, 'data.blocking_reasons', 'code', 'POLICY_NOT_ACTIVE')).toMatchObject({ detail: { currency: 'KRW' } });
  });
});

describe('AC-37 health', () => {
  it('GET /api/v1/health는 environment=SYNTHETIC, store=memory, migration, readiness를 주고 memory면 state=PROVISIONAL이다', async () => {
    const h = await makeHarness();
    const r = await h.get('/api/v1/health', null); // 인증 없음
    expect(r.status).toBe(200);
    expect(pick(r.body, 'state')).toBe('PROVISIONAL');
    expect(pick(r.body, 'data.environment')).toBe('SYNTHETIC');
    expect(pick(r.body, 'data.store')).toBe('memory');
    expect(pick(r.body, 'data.migration')).toBeNull();
    expect(pick(r.body, 'data.readiness')).toBe('READY');
    expect(pick(r.body, 'data.status')).toBe('OK');
    // 계좌·금융 데이터는 담지 않는다.
    expect(r.text).not.toMatch(/SYN-ACCT|settled_cash/);
  });

  it('GET /health(계약 경로)도 같은 내용을 봉투 없이 돌려준다', async () => {
    const h = await makeHarness();
    const r = await h.get('/health', null);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'OK', environment: 'SYNTHETIC', store: 'memory', migration: null, readiness: 'READY', state: 'PROVISIONAL' });
  });

  it('저장소가 postgres로 보고하면 state=READY이고 적용된 migration이 나오며, 저장소가 죽으면 503이다', async () => {
    const h = await makeHarness();
    const fake = Object.create(h.store, {
      kind: { value: 'postgres' },
      health: { value: () => Promise.resolve({ up: true, migration: '0001_core' }) },
    }) as MemoryStore;
    const app = createApp({ deps: { ...h.deps, store: fake } });
    const ok = JSON.parse((await app.inject({ method: 'GET', url: '/api/v1/health' })).body) as unknown;
    expect(pick(ok, 'state')).toBe('READY');
    expect(pick(ok, 'data.store')).toBe('postgres');
    expect(pick(ok, 'data.migration')).toBe('0001_core');
    expect(pick(ok, 'data.db')).toBe('UP');

    const down = Object.create(h.store, { kind: { value: 'postgres' }, health: { value: () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.1:5432')) } }) as MemoryStore;
    const app2 = createApp({ deps: { ...h.deps, store: down } });
    const r = await app2.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toMatch(/ECONNREFUSED|10\.0\.0\.1/);
    expect(JSON.parse(r.body)).toMatchObject({ status: 'DB_UNAVAILABLE', readiness: 'NOT_READY' });
    const r2 = await app2.inject({ method: 'GET', url: '/api/v1/health' });
    expect(r2.statusCode).toBe(503);
    expect(JSON.parse(r2.body)).toMatchObject({ error: { code: 'DB_UNAVAILABLE' } });
  });
});

describe('CORS(계약 x-cors)', () => {
  it('목록에 있는 Origin의 OPTIONS는 204와 허용 헤더, 없는 Origin은 204만, GET 응답에도 같은 규칙이 적용된다', async () => {
    const h = await makeHarness({ corsOrigins: ['http://127.0.0.1:5173'] });
    const pre = await h.send('OPTIONS', '/api/v1/accounts', null, { origin: 'http://127.0.0.1:5173' });
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    expect(pre.headers['access-control-allow-methods']).toBe('GET');
    expect(pre.headers['access-control-allow-headers']).toBe('Authorization');
    expect(pre.headers['vary']).toBe('Origin');
    const other = await h.send('OPTIONS', '/api/v1/accounts', null, { origin: 'http://evil.example' });
    expect(other.status).toBe(204);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    const g = await h.get('/api/v1/accounts', VIEWER_TOKEN, { origin: 'http://127.0.0.1:5173' });
    expect(g.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    expect(g.headers['access-control-allow-credentials']).toBeUndefined();
    const denied = await h.get('/api/v1/accounts', null, { origin: 'http://127.0.0.1:5173' });
    expect(denied.status).toBe(401);
    expect(denied.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    const noOrigin = await h.get('/api/v1/accounts');
    expect(noOrigin.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('QH_CORS_ORIGINS에 *가 있으면 기동을 거부하고 정확한 출처 목록은 읽는다', () => {
    expect(() => parseCorsOrigins('*')).toThrow(RangeError);
    expect(() => parseCorsOrigins('http://a.example, *')).toThrow(RangeError);
    expect(parseCorsOrigins('http://127.0.0.1:5320, http://localhost:5320')).toEqual(['http://127.0.0.1:5320', 'http://localhost:5320']);
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
  });
});
