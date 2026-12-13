// 시험용 앱: core-v1이 심긴 메모리 저장소 + 가상 시계 + HTTP 앱. 읽기는 HTTP로, 쓰기는 유스케이스로 한다.
import type { FastifyInstance } from 'fastify';
import { MemoryStore, sha256OfToken } from '../../src/adapters/memory/store.ts';
import { seedCoreV1 } from '../../src/adapters/memory/seed.ts';
import { ingestLedgerEvent, observeCashflow, type AppDeps } from '../../src/app/services.ts';
import { formatInstant, VirtualClock } from '../../src/domain/clock.ts';
import { loadCoreV1, type CoreV1 } from '../../src/fixtures/core-v1.ts';
import { createApp } from '../../src/http/server.ts';

// 시험 전용 가짜 토큰(길이·문자 형식만 실제와 같다).
export const VIEWER_TOKEN = 'fake-qh-test-viewer-token-000000000001'; // agentcrew:allow-secret
export const OTHER_TOKEN = 'fake-qh-test-other-token-0000000000002'; // agentcrew:allow-secret

export interface Harness {
  readonly core: CoreV1;
  readonly store: MemoryStore;
  readonly clock: VirtualClock;
  readonly deps: AppDeps;
  readonly app: FastifyInstance;
  get(url: string, token?: string | null, headers?: Record<string, string>): Promise<Res>;
  send(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS', url: string, token?: string | null, headers?: Record<string, string>): Promise<Res>;
  ingest(accountId: string, raw: unknown): ReturnType<typeof ingestLedgerEvent>;
  cashflow(accountId: string, raw: unknown): ReturnType<typeof observeCashflow>;
}

export interface Res {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: unknown;
  readonly text: string;
}

export async function makeHarness(options: { corsOrigins?: string[] } = {}): Promise<Harness> {
  const core = loadCoreV1();
  const store = new MemoryStore();
  const clock = new VirtualClock(formatInstant(core.initialClock));
  const deps: AppDeps = { store, catalog: core.catalog, settings: core.settings, clock, calendar: core.calendar };
  await seedCoreV1(store, deps, core, { viewerToken: VIEWER_TOKEN });
  // 다른 주체: SYN-ACCT-2만 읽을 수 있다.
  store.addPrincipal(sha256OfToken(OTHER_TOKEN), { principalId: 'PRN-TEST-OTHER', role: 'VIEWER', accountIds: new Set(['SYN-ACCT-2']) });
  const app = createApp({ deps, corsOrigins: options.corsOrigins ?? [] });

  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS', url: string, token: string | null, headers: Record<string, string>): Promise<Res> => {
    const h: Record<string, string> = { ...headers };
    if (token !== null) h['authorization'] = `Bearer ${token}`;
    const r = await app.inject({ method, url, headers: h });
    let body: unknown;
    try {
      body = r.body === '' ? null : JSON.parse(r.body);
    } catch {
      body = null;
    }
    return { status: r.statusCode, headers: r.headers, body, text: r.body };
  };

  return {
    core,
    store,
    clock,
    deps,
    app,
    get: (url, token = VIEWER_TOKEN, headers = {}) => call('GET', url, token, headers),
    send: (method, url, token = VIEWER_TOKEN, headers = {}) => call(method, url, token, headers),
    ingest: (accountId, raw) => ingestLedgerEvent(deps, accountId, raw),
    cashflow: (accountId, raw) => observeCashflow(deps, accountId, raw),
  };
}

/** "a.b.0.c" 경로로 JSON 값을 꺼낸다(없으면 undefined). */
export function pick(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const key of path.split('.')) {
    if (Array.isArray(cur)) cur = cur[parseInt(key, 10)];
    else if (typeof cur === 'object' && cur !== null) cur = (cur as Record<string, unknown>)[key];
    else return undefined;
  }
  return cur;
}

/** 배열 안에서 field가 같은 항목을 찾는다. */
export function find(value: unknown, path: string, field: string, equals: string): unknown {
  const arr = pick(value, path);
  return Array.isArray(arr) ? arr.find((x: unknown) => pick(x, field) === equals) : undefined;
}

export const cashOf = (body: unknown, currency: string): unknown => find(body, 'data.cash', 'currency', currency);
export const positionOf = (body: unknown, instrumentId: string): unknown => find(body, 'data.positions', 'instrument_id', instrumentId);

/** JSON 안의 number 리프 경로를 모은다. 금액·수량은 문자열이어야 하므로 허용 목록 밖에 있으면 안 된다. */
export function numberLeaves(value: unknown, prefix = ''): string[] {
  if (typeof value === 'number') return [prefix];
  if (Array.isArray(value)) return value.flatMap((v, i) => numberLeaves(v, `${prefix}${prefix === '' ? '' : '.'}${i}`));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => numberLeaves(v, `${prefix}${prefix === '' ? '' : '.'}${k}`));
  }
  return [];
}

// ------------------------------------------------------------------ F01 사건 입력

const AT = '2027-03-10T14:31:00Z';

export function buyFill(fillId: string, qty: string, price: string, fee: string): unknown[] {
  const cost = (BigInt(qty) * BigInt(price.replace('.', ''))).toString().padStart(3, '0');
  const dollars = `${cost.slice(0, -2)}.${cost.slice(-2)}`;
  return [
    { event_id: fillId, event_type: 'TRADE', currency: 'USD', instrument_id: 'SYN-US-A', quantity_delta: qty, settled_cash_delta: `-${dollars}`, economic_at: AT, source_ref: `synbroker:${fillId}` },
    { event_id: `${fillId}-FEE`, event_type: 'FEE', currency: 'USD', instrument_id: 'SYN-US-A', settled_cash_delta: `-${fee}`, economic_at: AT, source_ref: `synbroker:${fillId}`, parent_ref: fillId },
  ];
}

export async function ingestAll(h: Harness, accountId: string, events: unknown[]): Promise<void> {
  for (const e of events) await h.ingest(accountId, e);
}
