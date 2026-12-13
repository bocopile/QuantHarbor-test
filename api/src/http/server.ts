// 읽기 전용 HTTP(ADR-18, AC-27, AC-37). GET만 있고 금융 쓰기 경로는 없다 — 쓰기는 보호 CLI(qh)뿐이다.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { seedDemoStates } from '../adapters/memory/demo.ts';
import { seedCoreV1 } from '../adapters/memory/seed.ts';
import { MemoryStore, sha256OfToken } from '../adapters/memory/store.ts';
import { PgStore } from '../adapters/pg/store.ts';
import { MemoryOms } from '../adapters/memory/oms.ts';
import { PgOms } from '../adapters/pg/oms.ts';
import { OWNER_PRINCIPAL_ID } from '../adapters/pg/seed.ts';
import { parseScenario, runScenario } from '../app/scenario-runner.ts';
import { openMemoryRuntime } from '../cli/runtime.ts';
import type { Principal } from '../app/ports.ts';
import { listAccountSummaries, loadAssets, NotFoundError, type AppDeps } from '../app/services.ts';
import { formatInstant, VirtualClock } from '../domain/clock.ts';
import { loadCoreV1 } from '../fixtures/core-v1.ts';
import { authenticate, canRead } from './auth.ts';
import { listCandidates, listDecisions, loadCandidate } from '../app/candidate-queries.ts';
import { listPolicies } from '../app/policy-service.ts';
import { CANDIDATE_STATUSES, type CandidateStatus } from '../domain/candidate.ts';
import { assetsJson, instrumentJson, ledgerEventJson, reasonViewJson } from './views.ts';
import { classifyQuote } from '../domain/market-data.ts';
import { candidateDetailJson, candidateJson, decisionJson, decisionReasonJson, policyVersionJson } from './views-candidates.ts';
import { opsSessionJson, orderDetailJson, orderSummaryJson, reconciliationJson, reportJson } from './views-orders.ts';
import { loadOpsSession } from '../app/ops-session.ts';
import type { OmsStore, ReportRow } from '../app/oms-ports.ts';

type Json = null | boolean | string | number | Json[] | { [k: string]: Json };
type DataState = 'READY' | 'PROVISIONAL' | 'UNKNOWN' | 'EMPTY' | 'ZERO' | 'MISSING' | 'STALE' | 'PARTIAL' | 'FAILED' | 'BLOCKED';
type ErrorCode = 'INVALID_QUERY' | 'AUTH_REQUIRED' | 'AUTH_INVALID' | 'ACCOUNT_FORBIDDEN' | 'NOT_FOUND' | 'READ_ONLY_API' | 'DB_UNAVAILABLE' | 'INTERNAL_ERROR';

export interface AppOptions {
  readonly deps: AppDeps;
  /** 정확한 출처 목록. 비어 있으면 CORS 헤더를 붙이지 않는다. */
  readonly corsOrigins?: readonly string[];
  readonly logger?: boolean;
  /** 주문 관리 저장소(주문·세션 읽기). 없으면 주문은 비어 있고 세션은 STOPPED로 보인다. */
  readonly oms?: OmsStore;
}

const CORRELATION_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const ERRORS: Readonly<Record<ErrorCode, { status: number; reason: string; next: string | null }>> = {
  INVALID_QUERY: { status: 400, reason: '요청의 쿼리 값이 올바르지 않습니다.', next: 'cursor는 이전 응답의 page.next_cursor 그대로, limit는 1~200 정수로 보내세요.' },
  AUTH_REQUIRED: { status: 401, reason: '인증이 필요합니다.', next: 'Authorization: Bearer <viewer token> 헤더를 보내세요.' },
  AUTH_INVALID: { status: 401, reason: '토큰이 올바르지 않거나 회수되었습니다.', next: '유효한 토큰으로 다시 요청하세요.' },
  ACCOUNT_FORBIDDEN: { status: 403, reason: '이 토큰으로 열람할 수 없는 계좌입니다.', next: '열람 권한이 있는 계좌를 요청하세요.' },
  NOT_FOUND: { status: 404, reason: '대상을 찾을 수 없습니다.', next: null },
  READ_ONLY_API: { status: 405, reason: '이 API는 읽기 전용입니다. 금융 쓰기는 보호 CLI(qh)로만 할 수 있습니다.', next: 'GET으로 조회하세요.' },
  DB_UNAVAILABLE: { status: 503, reason: '저장소에 연결할 수 없습니다.', next: '잠시 뒤 다시 시도하세요.' },
  INTERNAL_ERROR: { status: 500, reason: '서버 내부 오류입니다.', next: '잠시 뒤 다시 시도하세요.' },
};

export function parseCorsOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const list = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  for (const o of list) {
    if (o === '*' || !/^https?:\/\/[^/\s*]+$/.test(o)) throw new RangeError('QH_CORS_ORIGINS must be exact origins like http://127.0.0.1:5173 (no wildcard)');
  }
  return list;
}

function encodeCursor(seq: number): string {
  return Buffer.from(`s:${seq}`, 'utf8').toString('base64url');
}

function decodeCursor(raw: string): number | undefined {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(raw)) return undefined;
  const m = /^s:([0-9]{1,15})$/.exec(Buffer.from(raw, 'base64url').toString('utf8'));
  return m?.[1] === undefined ? undefined : parseInt(m[1], 10);
}

export function createApp(options: AppOptions): FastifyInstance {
  const { deps } = options;
  const origins = new Set(options.corsOrigins ?? []);
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => `req-${randomUUID()}`,
    exposeHeadRoutes: false,
  });

  const correlationOf = (req: FastifyRequest): string => {
    const h = req.headers['x-correlation-id'];
    return typeof h === 'string' && CORRELATION_RE.test(h) ? h : req.id;
  };

  function fail(req: FastifyRequest, reply: FastifyReply, code: ErrorCode): FastifyReply {
    const e = ERRORS[code];
    const body: Json = {
      schema_version: 1,
      request_id: req.id,
      correlation_id: correlationOf(req),
      error: { code, reason: e.reason, next_action: e.next },
    };
    if (code === 'READ_ONLY_API') void reply.header('allow', 'GET, OPTIONS');
    return reply.code(e.status).send(body);
  }

  function ok(
    req: FastifyRequest,
    reply: FastifyReply,
    e: { state: DataState; dataVersion: string; data: Json; page?: { nextCursor: string | null; complete: boolean }; reasons?: Json[] },
  ): FastifyReply {
    const body: Json = {
      schema_version: 1,
      request_id: req.id,
      correlation_id: correlationOf(req),
      as_of: formatInstant(deps.clock.now()),
      state: e.state,
      data_version: e.dataVersion,
      source_ref: deps.store.sourceRef,
      data: e.data,
      page: { next_cursor: e.page?.nextCursor ?? null, complete: e.page?.complete ?? true },
      reasons: e.reasons ?? [],
    };
    return reply.code(200).send(body);
  }

  // ---- 모든 요청 공통: CORS 사전 요청(204), GET 이외 메서드는 405, 캐시 금지
  app.addHook('onRequest', async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    void reply.header('x-content-type-options', 'nosniff');
    if (req.method === 'OPTIONS') {
      // 인증 없이, 저장소를 읽거나 쓰지 않고 응답한다.
      const origin = req.headers.origin;
      if (typeof origin === 'string' && origins.has(origin)) {
        void reply
          .header('access-control-allow-origin', origin)
          .header('access-control-allow-methods', 'GET')
          .header('access-control-allow-headers', 'Authorization')
          .header('access-control-max-age', '600')
          .header('vary', 'Origin');
      }
      return reply.code(204).send();
    }
    if (req.method !== 'GET') return fail(req, reply, 'READ_ONLY_API');
    return undefined;
  });

  app.addHook('onSend', async (req, reply, payload) => {
    const origin = req.headers.origin;
    if (req.method !== 'OPTIONS' && typeof origin === 'string' && origins.has(origin)) {
      void reply.header('access-control-allow-origin', origin).header('vary', 'Origin');
    }
    return payload;
  });

  app.setNotFoundHandler((req, reply) => fail(req, reply, 'NOT_FOUND'));
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NotFoundError) return fail(req, reply, 'NOT_FOUND');
    const status = (err as { statusCode?: unknown }).statusCode;
    if (status === 400) return fail(req, reply, 'INVALID_QUERY');
    // 내부 예외는 서버 로그에만 남기고 응답에는 이유 코드만 낸다(스택·메시지 비노출).
    req.log.error({ err }, 'unhandled error');
    return fail(req, reply, 'INTERNAL_ERROR');
  });

  /** 인증과 계좌 범위. 실패하면 응답을 이미 보냈으므로 undefined. */
  async function guard(req: FastifyRequest, reply: FastifyReply, accountId?: string): Promise<Principal | undefined> {
    const auth = await authenticate(req.headers.authorization, deps.store);
    if (!auth.ok) {
      fail(req, reply, auth.code);
      return undefined;
    }
    if (accountId !== undefined && !canRead(auth.principal, accountId)) {
      fail(req, reply, 'ACCOUNT_FORBIDDEN');
      return undefined;
    }
    return auth.principal;
  }

  // ---- health (인증 없음, 금융 데이터 없음)
  async function healthData(): Promise<{ up: boolean; ready: boolean; data: Json; state: DataState }> {
    let up: boolean;
    let migration: string | null = null;
    let serverVersion: string | null = null;
    let pending = false;
    try {
      const h = await deps.store.health();
      up = h.up;
      migration = h.migration;
      serverVersion = h.serverVersion ?? null;
      pending = h.migrationPending ?? false;
    } catch {
      up = false;
    }
    const memory = deps.store.kind === 'memory';
    // 마이그레이션이 남았으면 DB에는 닿지만 서비스는 준비되지 않았다(MIGRATION_PENDING).
    const ready = up && !pending;
    const state: DataState = !up ? 'FAILED' : pending ? 'BLOCKED' : memory ? 'PROVISIONAL' : 'READY';
    // 계약의 db는 PostgreSQL 연결 여부다. memory는 PostgreSQL이 아니므로 DOWN이지만 서비스는 준비되어 있다(readiness).
    const data: Json = {
      status: !up ? 'DB_UNAVAILABLE' : pending ? 'MIGRATION_PENDING' : 'OK',
      environment: 'SYNTHETIC',
      db: !memory && up ? 'UP' : 'DOWN',
      migration,
      migration_version: migration === null ? null : parseInt(migration.slice(0, 4), 10),
      server_version: serverVersion,
      store: deps.store.kind,
      readiness: ready ? 'READY' : 'NOT_READY',
      state,
    };
    return { up, ready, data, state };
  }

  app.get('/health', async (_req, reply) => {
    const h = await healthData();
    return reply.code(h.ready ? 200 : 503).send(h.data);
  });

  app.get('/api/v1/health', async (req, reply) => {
    const h = await healthData();
    if (!h.ready) return fail(req, reply, 'DB_UNAVAILABLE');
    return ok(req, reply, { state: h.state, dataVersion: `store:${deps.store.kind}`, data: h.data });
  });

  // ---- UI-08 공통 헤더: 환경·가상 시계·운영 세션·주체·설정
  app.get<{ Querystring: Record<string, unknown> }>('/api/v1/meta', async (req, reply) => {
    const principal = await guard(req, reply);
    if (principal === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    const s = options.oms === undefined ? { status: 'STOPPED' as const, reasonCode: 'NO_OMS', changedBy: null, changedAt: null, accounts: [] } : await loadOpsSession({ oms: options.oms });
    const now = deps.clock.now();
    return ok(req, reply, {
      state: s.status === 'ACTIVE' ? 'READY' : 'BLOCKED',
      dataVersion: `session:${s.status}/clock:${now}`,
      data: {
        environment: 'SYNTHETIC',
        clock_now: formatInstant(now),
        session: { status: s.status, reason_code: s.reasonCode, ...(s.changedAt === null ? {} : { changed_at: formatInstant(s.changedAt) }) },
        principal: { principal_id: principal.principalId, role: principal.role },
        accounts: [...principal.accountIds].sort(),
        settings: {
          quote_freshness_seconds: deps.settings.quoteFreshnessSeconds,
          analysis_slot_minutes: deps.settings.analysisSlotMinutes,
          candidate_ttl_minutes: deps.settings.candidateTtlMinutes,
        },
      },
    });
  });

  // ---- 종목 카탈로그(AC-4)와 종목별 최신 시세 상태(AC-9). 시세가 READY가 아니면 가격을 내지 않는다.
  app.get<{ Querystring: Record<string, unknown> }>('/api/v1/instruments', async (req, reply) => {
    if ((await guard(req, reply)) === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    const now = deps.clock.now();
    const items = deps.catalog.list();
    const data = [];
    for (const i of items) data.push(instrumentJson(i, classifyQuote(i.instrumentId, await deps.store.quote(i.instrumentId), now, deps.settings)));
    return ok(req, reply, { state: items.length === 0 ? 'EMPTY' : 'READY', dataVersion: `instruments:${items.length}`, data });
  });

  // ---- 계좌
  app.get('/api/v1/accounts', async (req, reply) => {
    const principal = await guard(req, reply);
    if (principal === undefined) return reply;
    const rows = await listAccountSummaries(deps, principal.accountIds);
    return ok(req, reply, {
      state: rows.length === 0 ? 'EMPTY' : 'READY',
      dataVersion: `accounts:${rows.length}`,
      data: rows.map((r) => ({
        account_id: r.account.accountId,
        environment: 'SYNTHETIC',
        display_name: r.account.displayName,
        currencies: [...r.account.currencies],
        reconciliation_state: r.reconciliation,
      })),
    });
  });

  app.get<{ Params: { accountId: string } }>('/api/v1/accounts/:accountId/assets', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    const v = await loadAssets(deps, accountId);
    const state: DataState = v.reconciliation.state;
    return ok(req, reply, {
      state,
      dataVersion: `ledger_seq:${v.ledgerSeq}/recon:${v.reconciliation.reconId ?? 'none'}`,
      data: assetsJson(v),
      reasons: v.envelopeReasons.map(reasonViewJson),
    });
  });

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/ledger', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;

    const q = req.query;
    for (const [k, v] of Object.entries(q)) {
      if ((k !== 'cursor' && k !== 'limit') || typeof v !== 'string') return fail(req, reply, 'INVALID_QUERY');
    }
    let limit = DEFAULT_LIMIT;
    if (q['limit'] !== undefined) {
      const raw = q['limit'] as string;
      limit = /^[0-9]{1,6}$/.test(raw) ? parseInt(raw, 10) : 0;
      if (limit < 1 || limit > MAX_LIMIT) return fail(req, reply, 'INVALID_QUERY');
    }
    let afterSeq = 0;
    if (q['cursor'] !== undefined) {
      const c = decodeCursor(q['cursor'] as string);
      if (c === undefined) return fail(req, reply, 'INVALID_QUERY');
      afterSeq = c;
    }

    if ((await deps.store.account(accountId)) === undefined) return fail(req, reply, 'NOT_FOUND');
    const page = await deps.store.ledgerPage(accountId, afterSeq, limit);
    const last = page.events[page.events.length - 1];
    return ok(req, reply, {
      state: page.lastSeq === 0 ? 'EMPTY' : 'READY',
      dataVersion: `ledger_seq:${page.lastSeq}`,
      data: page.events.map(ledgerEventJson),
      page: { nextCursor: page.hasMore && last !== undefined ? encodeCursor(last.seq) : null, complete: !page.hasMore },
    });
  });

  // ---- 정책 · 후보 · 판단 (M3). 쓰기는 보호 CLI뿐이고 여기는 읽기만 한다.
  interface Paging {
    readonly limit: number;
    readonly offset: number;
  }
  /** 허용한 쿼리 키만 받는다. 값이 이상하면 undefined(호출자가 400). limit·cursor는 ledger와 같은 규칙이다. */
  function parsePaging(q: Record<string, unknown>, allowed: readonly string[]): Paging | undefined {
    for (const [k, v] of Object.entries(q)) if (!allowed.includes(k) || typeof v !== 'string') return undefined;
    let limit = DEFAULT_LIMIT;
    if (q['limit'] !== undefined) {
      const raw = q['limit'] as string;
      limit = /^[0-9]{1,6}$/.test(raw) ? parseInt(raw, 10) : 0;
      if (limit < 1 || limit > MAX_LIMIT) return undefined;
    }
    let offset = 0;
    if (q['cursor'] !== undefined) {
      const c = decodeCursor(q['cursor'] as string);
      if (c === undefined) return undefined;
      offset = c;
    }
    return { limit, offset };
  }
  function pageOf<T>(rows: readonly T[], p: Paging): { items: T[]; page: { nextCursor: string | null; complete: boolean } } {
    const items = rows.slice(p.offset, p.offset + p.limit);
    const more = p.offset + p.limit < rows.length;
    return { items, page: { nextCursor: more ? encodeCursor(p.offset + p.limit) : null, complete: !more } };
  }

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/policies', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    const list = await listPolicies(deps, accountId);
    return ok(req, reply, {
      state: list.versions.length === 0 ? 'EMPTY' : 'READY',
      dataVersion: `policy:${list.activeVersionId ?? 'none'}`,
      data: list.versions.map((v) => policyVersionJson(v, list.activeVersionId)),
      reasons: list.activeVersionId === null ? [decisionReasonJson({ code: 'POLICY_NOT_ACTIVE', detail: {} })] : [],
    });
  });

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/candidates', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    const paging = parsePaging(req.query, ['status', 'cursor', 'limit']);
    const status = req.query['status'];
    if (paging === undefined || (status !== undefined && !(CANDIDATE_STATUSES as readonly unknown[]).includes(status))) return fail(req, reply, 'INVALID_QUERY');
    const rows = await listCandidates(deps, accountId, status as CandidateStatus | undefined);
    const { items, page } = pageOf(rows, paging);
    return ok(req, reply, {
      state: rows.length === 0 ? 'EMPTY' : 'READY',
      dataVersion: `candidates:${rows.length}`,
      data: items.map(candidateJson),
      page,
    });
  });

  app.get<{ Params: { accountId: string; candidateId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/candidates/:candidateId', async (req, reply) => {
    const { accountId, candidateId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    const v = await loadCandidate(deps, accountId, candidateId);
    return ok(req, reply, { state: 'READY', dataVersion: `candidate:${v.record.candidate.contentHash.slice(0, 16)}/${v.status}`, data: candidateDetailJson(v) });
  });

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/rebalances', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    const paging = parsePaging(req.query, ['cursor', 'limit']);
    if (paging === undefined) return fail(req, reply, 'INVALID_QUERY');
    const rows = await listDecisions(deps, accountId);
    const history = await deps.store.policyHistory(accountId);
    const currencyOf = (versionId: string) => history.versions.find((v) => v.policyVersionId === versionId)?.content.sleeveCurrency ?? 'USD';
    const { items, page } = pageOf(rows, paging);
    return ok(req, reply, {
      state: rows.length === 0 ? 'EMPTY' : 'READY',
      dataVersion: `rebalances:${rows.length}`,
      data: items.map((d) => decisionJson(d, currencyOf(d.policyVersionId))),
      page,
    });
  });

  // ---- 주문 · 대사 · 운영 세션 (M4). 쓰기(승인·실행·취소·중단·재개)는 보호 CLI뿐이고 여기는 읽기만 한다.
  const oms = options.oms;

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/orders', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    const paging = parsePaging(req.query, ['cursor', 'limit']);
    if (paging === undefined) return fail(req, reply, 'INVALID_QUERY');
    if ((await deps.store.account(accountId)) === undefined) return fail(req, reply, 'NOT_FOUND');
    const rows = oms === undefined ? [] : await oms.read(async (tx) => (await tx.intents(accountId)).slice().reverse());
    const res = oms === undefined ? new Map() : await oms.read(async (tx) => new Map(await Promise.all(rows.map(async (i) => [i.intentId, await tx.reservation(i.intentId)] as const))));
    const { items, page } = pageOf(rows, paging);
    return ok(req, reply, {
      state: rows.length === 0 ? 'EMPTY' : 'READY',
      dataVersion: `orders:${rows.length}/${rows[0]?.updatedAt ?? 0}`,
      data: items.map((i) => orderSummaryJson(i, res.get(i.intentId))),
      page,
    });
  });

  app.get<{ Params: { accountId: string; intentId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/orders/:intentId', async (req, reply) => {
    const { accountId, intentId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    if (oms === undefined) return fail(req, reply, 'NOT_FOUND');
    const detail = await oms.read(async (tx) => {
      const intent = await tx.intent(intentId);
      if (intent === undefined || intent.accountId !== accountId) return undefined;
      const fills = await tx.fills(intentId);
      const ledger = await tx.store.ledgerAll(accountId);
      const tradeIds = new Set(ledger.filter((e) => e.parentRef === intentId).map((e) => e.eventId));
      const ledgerEventIds = ledger.filter((e) => e.parentRef === intentId || (e.parentRef !== null && tradeIds.has(e.parentRef))).map((e) => e.eventId);
      return {
        intent,
        reservation: await tx.reservation(intentId),
        attempt: await tx.attempt(intentId),
        brokerOrder: await tx.brokerOrder(intentId),
        fills,
        cancels: await tx.cancels(intentId),
        reservationEvents: await tx.reservationEvents(intentId),
        ledgerEventIds,
      };
    });
    if (detail === undefined) return fail(req, reply, 'NOT_FOUND');
    return ok(req, reply, { state: 'READY', dataVersion: `order:${intentId}/${detail.intent.status}/${detail.intent.filledQty}`, data: orderDetailJson(detail) });
  });

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/reconciliations', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    const paging = parsePaging(req.query, ['cursor', 'limit']);
    if (paging === undefined) return fail(req, reply, 'INVALID_QUERY');
    if ((await deps.store.account(accountId)) === undefined) return fail(req, reply, 'NOT_FOUND');
    const rows = (await deps.store.reconciliations(accountId)).slice().reverse();
    const { items, page } = pageOf(rows, paging);
    return ok(req, reply, {
      state: rows.length === 0 ? 'EMPTY' : rows[0]?.status ?? 'UNKNOWN',
      dataVersion: `recon:${rows[0]?.reconId ?? 'none'}`,
      data: items.map(reconciliationJson),
      page,
    });
  });

  // ---- 보고(FR-23). 읽기뿐이다 — 조회가 주문을 다시 내거나 보고를 만들지 않는다.
  const reportState = (r: ReportRow | undefined): DataState => (r === undefined ? 'EMPTY' : r.deliveryStatus !== 'DELIVERED' ? 'FAILED' : r.finality === 'FINAL' ? 'READY' : 'PROVISIONAL');

  app.get<{ Params: { accountId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/reports', async (req, reply) => {
    const { accountId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    const paging = parsePaging(req.query, ['cursor', 'limit']);
    if (paging === undefined) return fail(req, reply, 'INVALID_QUERY');
    if ((await deps.store.account(accountId)) === undefined) return fail(req, reply, 'NOT_FOUND');
    const rows = oms === undefined ? [] : (await oms.reports(accountId)).slice().reverse();
    const { items, page } = pageOf(rows, paging);
    return ok(req, reply, {
      state: reportState(rows[0]),
      dataVersion: `reports:${rows.length}/${rows[0]?.reportId ?? 'none'}`,
      data: items.map((r) => reportJson(r, false)),
      page,
    });
  });

  app.get<{ Params: { accountId: string; reportId: string }; Querystring: Record<string, unknown> }>('/api/v1/accounts/:accountId/reports/:reportId', async (req, reply) => {
    const { accountId, reportId } = req.params;
    if ((await guard(req, reply, accountId)) === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    const row = oms === undefined ? undefined : (await oms.reports(accountId)).find((r) => r.reportId === reportId);
    if (row === undefined) return fail(req, reply, 'NOT_FOUND');
    return ok(req, reply, { state: reportState(row), dataVersion: `report:${row.reportId}/${row.contentHash.slice(0, 16)}`, data: reportJson(row, true) });
  });

  app.get<{ Querystring: Record<string, unknown> }>('/api/v1/ops/session', async (req, reply) => {
    const principal = await guard(req, reply);
    if (principal === undefined) return reply;
    if (Object.keys(req.query).length > 0) return fail(req, reply, 'INVALID_QUERY');
    const s = oms === undefined ? { status: 'STOPPED' as const, reasonCode: 'NO_OMS', changedBy: null, changedAt: null, accounts: [] } : await loadOpsSession({ oms });
    return ok(req, reply, { state: s.status === 'ACTIVE' ? 'READY' : 'BLOCKED', dataVersion: `session:${s.status}/${s.changedAt ?? 0}`, data: opsSessionJson(s, principal.accountIds) });
  });

  return app;
}

// ------------------------------------------------------------------ 실행

/** DATABASE_URL이 없을 때 memory 저장소로 뜬다. health가 PROVISIONAL을 알린다. */
export async function buildMemoryApp(env: NodeJS.ProcessEnv, logger: boolean): Promise<FastifyInstance> {
  if (env['QH_MEMORY_SHOWCASE'] === '1') return buildShowcaseApp(env, logger);
  const core = loadCoreV1();
  const store = new MemoryStore();
  const clock = new VirtualClock(formatInstant(core.initialClock));
  const deps: AppDeps = { store, catalog: core.catalog, settings: core.settings, clock, calendar: core.calendar };
  const viewerToken = readFileSync(new URL('../../fixtures/core-v1/preview-viewer.token', import.meta.url), 'utf8').trim();
  await seedCoreV1(store, deps, core, { viewerToken });
  // 상태별 데모 계좌(F01 단계·시세·원가·대사 상태)는 memory 저장소에서만 켜진다. QH_MEMORY_DEMO=0이면 끈다.
  if (env['QH_MEMORY_DEMO'] !== '0') store.grantAccounts(sha256OfToken(viewerToken), await seedDemoStates(store, deps, core));
  return createApp({ deps, corsOrigins: parseCorsOrigins(env['QH_CORS_ORIGINS']), logger, oms: new MemoryOms(store) });
}

/**
 * `QH_MEMORY_SHOWCASE=1`: DB 없이 화면 상태용 showcase 시나리오(후보 EXPIRED·DENIED·철회·CONSUMED, 주문 FILLED·PARTIALLY_FILLED·CANCEL_PENDING·UNKNOWN, 세션 STOPPED)를
 * 실제 유스케이스로 돌린 메모리 서버를 띄운다. 시나리오가 가상 시계를 16분 옮기므로 기본 데모 계좌(14:30 시세)는 함께 켜지 않는다.
 */
async function buildShowcaseApp(env: NodeJS.ProcessEnv, logger: boolean): Promise<FastifyInstance> {
  const rt = openMemoryRuntime();
  const viewerToken = readFileSync(new URL('../../fixtures/core-v1/preview-viewer.token', import.meta.url), 'utf8').trim();
  await rt.initFixture({ ownerTokenSha256: sha256OfToken(randomUUID() + randomUUID()), viewerToken });
  const file = parseScenario(JSON.parse(readFileSync(new URL('../../fixtures/scenarios/showcase.json', import.meta.url), 'utf8')));
  await runScenario({ deps: rt.deps, broker: rt.broker, core: rt.core, auth: { principalId: OWNER_PRINCIPAL_ID }, setClock: (ms) => rt.setClock(ms), putQuote: (o) => rt.putQuote(o) }, file);
  return createApp({ deps: rt.deps, corsOrigins: parseCorsOrigins(env['QH_CORS_ORIGINS']), logger, oms: rt.oms });
}

/** DATABASE_URL이 있으면 postgres, 없으면 memory. 있는데 조용히 memory로 떨어지지 않는다. */
export function storeKindFor(env: NodeJS.ProcessEnv): 'memory' | 'postgres' {
  return (env['DATABASE_URL'] ?? '') !== '' ? 'postgres' : 'memory';
}

/**
 * DATABASE_URL이 있으면 PostgreSQL 저장소로 뜬다. 표는 만들지 않는다 — `npm run migrate`가 먼저 적용돼 있어야 하고,
 * 아니면 health가 MIGRATION_PENDING(503)을 낸다. DB에는 데이터를 심지 않는다(seed:preview가 한다).
 */
export function buildPgApp(env: NodeJS.ProcessEnv, logger: boolean): { app: FastifyInstance; store: PgStore } {
  const url = env['DATABASE_URL'] ?? '';
  if (url === '') throw new RangeError('DATABASE_URL is required for the PostgreSQL store');
  const core = loadCoreV1();
  const store = PgStore.connect(url);
  const clock = new VirtualClock(formatInstant(core.initialClock));
  const deps: AppDeps = { store, catalog: core.catalog, settings: core.settings, clock, calendar: core.calendar };
  return { app: createApp({ deps, corsOrigins: parseCorsOrigins(env['QH_CORS_ORIGINS']), logger, oms: new PgOms(store) }), store };
}

async function main(): Promise<void> {
  const port = /^[0-9]{1,5}$/.test(process.env['PORT'] ?? '4310') ? parseInt(process.env['PORT'] ?? '4310', 10) : 0;
  if (port < 1 || port > 65535) throw new RangeError('PORT must be 1..65535');
  const built = storeKindFor(process.env) === 'postgres' ? buildPgApp(process.env, true) : undefined;
  const app = built?.app ?? (await buildMemoryApp(process.env, true));
  if (built !== undefined) app.addHook('onClose', async () => built.store.close());
  process.once('SIGTERM', () => void app.close().then(() => process.exit(0)));
  await app.listen({ port, host: process.env['HOST'] ?? '0.0.0.0' });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : 'startup failed');
    process.exit(1);
  });
}
