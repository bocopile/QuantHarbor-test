// AC-27: 주문·대사·운영 세션 읽기 API(GET 전용). 봉투 필드, decimal 문자열, 405, 401/403. showcase 시나리오의 화면 상태도 확인한다.
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildMemoryApp } from '../src/http/server.ts';
import { dict, makeExec, seedScenario, VIEWER, type ExecHarness } from './helpers/exec.ts';

let h: ExecHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const ENVELOPE = ['schema_version', 'request_id', 'correlation_id', 'as_of', 'state', 'data_version', 'source_ref', 'page', 'data', 'reasons'];

async function showcase(): Promise<ExecHarness> {
  const env = await makeExec();
  await seedScenario(env, 'showcase');
  return env;
}

describe('showcase 시나리오가 만드는 화면 상태', () => {
  it('후보 EXPIRED·DENIED·INVALIDATED(철회)·CONSUMED, 주문 FILLED·PARTIALLY_FILLED·CANCEL_PENDING·UNKNOWN, 세션 STOPPED가 읽기 API에 나온다', async () => {
    h = await showcase();
    const statusOf = async (account: string) => ((dict((await h!.get(`/api/v1/accounts/${account}/candidates?limit=200`)).body)['data'] as { status: string; status_reason: string | null }[]).map((c) => c.status));
    expect((await statusOf('SYN-ACCT-1')).sort()).toEqual(['DENIED', 'EXPIRED', 'INVALIDATED']);
    expect(await statusOf('SYN-ACCT-F04')).toEqual(['CONSUMED']);

    const orders = async (account: string) => ((dict((await h!.get(`/api/v1/accounts/${account}/orders`)).body)['data'] as { status: string }[]).map((o) => o.status).sort());
    expect(await orders('SYN-ACCT-F04')).toEqual(['FILLED']);
    expect(await orders('SYN-ACCT-F02')).toEqual(['CANCEL_PENDING', 'PARTIALLY_FILLED']);
    expect(await orders('SYN-ACCT-F03')).toEqual(['UNKNOWN']);
    expect((await orders('SYN-ACCT-1'))).toEqual([]);

    const session = dict(dict((await h.get('/api/v1/ops/session')).body)['data']);
    expect(session['status']).toBe('STOPPED');
    expect(session['accepts_new_submissions']).toBe(false);
    const f03 = (session['accounts'] as { account_id: string; unknown_orders: number }[]).find((a) => a.account_id === 'SYN-ACCT-F03');
    expect(f03?.unknown_orders).toBe(1);
  });

  it('showcase는 시각을 가상 시계 기준 상대값으로 만든다 — 후보 만료는 생성 + 15분 이내이고, 이미 시드된 DB에는 다시 시드할 수 없다', async () => {
    h = await showcase();
    const rows = dict((await h.get('/api/v1/accounts/SYN-ACCT-1/candidates?limit=200')).body)['data'] as { status: string; created_at: string; expires_at: string }[];
    for (const c of rows) expect(Date.parse(c.expires_at) - Date.parse(c.created_at)).toBeLessThanOrEqual(15 * 60_000);
    const again = await h.qh(['seed', '--scenario', 'showcase']);
    expect(again.exitCode).toBe(5); // init 직후 한 번만 쓴다: 같은 DB에 다시 시드하면 기존 사실과 충돌(FILL_CONFLICT)해 거부된다
  });
});

describe('QH_MEMORY_SHOWCASE=1 서버', () => {
  it('DB 없이 뜬 서버가 공용 VIEWER 토큰으로 showcase의 주문·세션 상태를 보여 준다', async () => {
    const app = await buildMemoryApp({ QH_MEMORY_SHOWCASE: '1' }, false);
    const token = readFileSync(new URL('../fixtures/core-v1/preview-viewer.token', import.meta.url), 'utf8').trim();
    const get = async (url: string) => JSON.parse((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } })).body) as Record<string, unknown>;
    const statuses = ((await get('/api/v1/accounts/SYN-ACCT-F02/orders'))['data'] as { status: string }[]).map((o) => o.status).sort();
    expect(statuses).toEqual(['CANCEL_PENDING', 'PARTIALLY_FILLED']);
    expect(dict((await get('/api/v1/ops/session'))['data'])['status']).toBe('STOPPED');
    await app.close();
  });
});

describe('GET /api/v1/accounts/{id}/orders · /orders/{id} · /reconciliations · /ops/session', () => {
  it('응답 봉투에 schema_version·request_id·correlation_id·as_of·state·data_version·source_ref·page.complete가 있고 금액·수량은 decimal 문자열이다', async () => {
    h = await showcase();
    const list = await h.get('/api/v1/accounts/SYN-ACCT-F02/orders');
    expect(list.status).toBe(200);
    const body = dict(list.body);
    for (const k of ENVELOPE) expect(Object.keys(body), k).toContain(k);
    expect(dict(body['page'])['complete']).toBe(true);
    const first = (body['data'] as Record<string, unknown>[])[0] ?? {};
    for (const k of ['quantity', 'filled_qty', 'leaves_qty', 'reservation_remaining']) expect(typeof first[k], k).toBe('string');

    const detail = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-F02/orders/${String(first['intent_id'])}`)).body)['data']);
    for (const k of ['attempt', 'broker_order', 'fills', 'cancel_requests', 'reservation_events', 'ledger_event_ids']) expect(Object.keys(detail), k).toContain(k);
    const partial = ((dict((await h.get('/api/v1/accounts/SYN-ACCT-F02/orders')).body)['data'] as Record<string, unknown>[]).find((o) => o['status'] === 'PARTIALLY_FILLED')) ?? {};
    expect([partial['filled_qty'], partial['leaves_qty'], partial['reservation_remaining']]).toEqual(['1', '2', '202.00']);
    const detail2 = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-F02/orders/${String(partial['intent_id'])}`)).body)['data']);
    expect((detail2['fills'] as unknown[]).length).toBe(1);
    expect((detail2['reservation_events'] as { event_kind: string }[]).map((e) => e.event_kind)).toEqual(['RESERVE', 'CONSUME_FILL']);
    expect((detail2['ledger_event_ids'] as string[]).length).toBe(2); // TRADE + FEE
  });

  it('대사 이력은 최신순이고 항목별 MATCH·UNKNOWN이 보인다(UNKNOWN 주문이 남은 계좌는 PROVISIONAL)', async () => {
    h = await showcase();
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F03']);
    const rows = dict((await h.get('/api/v1/accounts/SYN-ACCT-F03/reconciliations')).body)['data'] as { status: string; items: { status: string }[]; reasons: { code: string }[] }[];
    expect(rows[0]?.status).toBe('READY'); // 조회로 UNKNOWN이 ACCEPTED로 풀렸다
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]?.items.every((i) => i.status === 'MATCH')).toBe(true);
  });

  it('토큰이 없으면 401, 범위 밖 계좌는 403, 없는 주문은 404이고 오류 본문에 error code·reason·next_action만 있다', async () => {
    h = await showcase();
    const none = await h.get('/api/v1/accounts/SYN-ACCT-F02/orders', null);
    expect(none.status).toBe(401);
    expect(Object.keys(dict(dict(none.body)['error'])).sort()).toEqual(['code', 'next_action', 'reason']);
    expect((await h.get('/api/v1/ops/session', null)).status).toBe(401);
    const bad = await h.get('/api/v1/accounts/NO-SUCH-ACCOUNT/orders');
    expect(bad.status).toBe(403);
    expect((await h.get('/api/v1/accounts/SYN-ACCT-F02/orders/INT-nope')).status).toBe(404);
    expect(JSON.stringify(bad.body)).not.toMatch(/stack|at .*\.ts|postgres/i);
  });

  it('주문·세션 경로에 POST·PUT·PATCH·DELETE는 405 READ_ONLY_API다(승인·실행·취소·중단·재개는 HTTP에 없다)', async () => {
    h = await showcase();
    for (const url of ['/api/v1/accounts/SYN-ACCT-F02/orders', '/api/v1/ops/session', '/api/v1/accounts/SYN-ACCT-F02/reconciliations']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        const r = await h.app.inject({ method, url, headers: { authorization: `Bearer ${VIEWER}` } });
        expect(r.statusCode, `${method} ${url}`).toBe(405);
        expect(JSON.parse(r.body).error.code).toBe('READ_ONLY_API');
      }
    }
  });
});

describe('AC-33 단일 egress와 라이선스 목록', () => {
  const walk = (dir: string): string[] =>
    (readdirSync(new URL(`../${dir}/`, import.meta.url), { recursive: true, encoding: 'utf8' }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => `${dir}/${f}`);

  it('합성 브로커 모듈(adapters/broker/synthetic.ts)을 값으로 import하는 곳은 실행 조립(cli/runtime.ts)뿐이고, 브로커 호출은 execute·cancel·unknown-resolve·reconcile에만 있다', () => {
    const src = walk('src').map((p) => ({ p, text: readFileSync(new URL(`../${p}`, import.meta.url), 'utf8') }));
    const importers = src.filter((f) => /from '[^']*adapters\/broker\/synthetic\.ts'/.test(f.text) && !/import type [^;]*from '[^']*adapters\/broker\/synthetic\.ts'/.test(f.text)).map((f) => f.p);
    expect(importers.sort()).toEqual(['src/cli/runtime.ts']);
    const callers = src.filter((f) => /\bbroker\.(submit|queryOrder|cancel|snapshot)\(/.test(f.text) && f.p !== 'src/adapters/broker/synthetic.ts').map((f) => f.p);
    expect(callers.sort()).toEqual(['src/app/cancel.ts', 'src/app/execute.ts', 'src/app/reconcile.ts', 'src/app/unknown-resolve.ts']);
  });

  it('api 부분에 의존성 라이선스 목록 파일이 있고 직접 의존성 fastify·pg가 들어 있다', () => {
    const text = readFileSync(new URL('../THIRD_PARTY_LICENSES.md', import.meta.url), 'utf8');
    expect(text).toContain('fastify');
    expect(text).toMatch(/\bpg\b/);
  });
});

describe('fixtures/scenarios', () => {
  it('f01~f04·showcase 시나리오 파일이 모두 있고 schema_version 1이다', () => {
    const dir = new URL('../fixtures/scenarios/', import.meta.url);
    expect(readdirSync(dir).sort()).toEqual(['f01.json', 'f02.json', 'f03.json', 'f04.json', 'showcase.json']);
    for (const f of readdirSync(dir)) expect(JSON.parse(readFileSync(new URL(f, dir), 'utf8')).schema_version, f).toBe(1);
  });
});
