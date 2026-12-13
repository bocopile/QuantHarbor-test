import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { ACCOUNTS, ALL_ORDERS, CANDIDATE_CONSUMED, CANDIDATE_EXPIRED, META, QUOTE_STALE_REASON, RECON_BLOCKED, RECON_READY, SETTLEMENT_PENDING_REASON, assetsAcct2, assetsF01, candidate, candidateDetail, decisionBlocked, decisionNoTrade, envelope, orderDetail } from './fixtures';
import type { Assets, Meta, SessionStatus } from '../src/api/types';

// 개발 서버 전용 가짜 API(vite serve에서만 붙고 빌드에는 들어가지 않는다).
// 실제 API가 만들기 어려운 화면 상태(STALE·403·503·로딩)를 눈으로 확인하기 위한 합성 응답이며,
// 웹 화면에서 `?fake=<시나리오>`를 줄 때만 쓰인다. 기본 경로는 항상 실제 API로 간다.
const PREFIX = '/__fake/';

type Scenario = string;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function errorBody(code: string, reason: string, nextAction: string | null) {
  return { schema_version: 1, request_id: 'req-fake-error', error: { code, reason, next_action: nextAction } };
}

function assetsFor(scenario: Scenario, accountId: string): { status: number; body: unknown; delayMs?: number } {
  if (scenario === 'forbidden') {
    return { status: 403, body: errorBody('ACCOUNT_FORBIDDEN', '이 VIEWER 토큰은 이 계좌를 열람할 수 없습니다.', 'OWNER에게 열람 범위에 이 계좌를 더해 달라고 요청하세요.') };
  }
  if (scenario === 'unavailable') {
    return { status: 503, body: errorBody('DB_UNAVAILABLE', '데이터베이스에 연결할 수 없습니다.', '잠시 뒤 다시 시도하세요.') };
  }
  if (scenario === 'slow') {
    return { status: 200, body: envelope(assetsF01()), delayMs: 120000 };
  }
  const base: Assets = accountId === 'SYN-ACCT-2' ? assetsAcct2() : assetsF01();
  switch (scenario) {
    case 'empty':
      return { status: 200, body: envelope({ ...base, cash: [], positions: [], sleeves: [] }, { state: 'EMPTY' }) };
    case 'stale': {
      const stale: Assets = {
        ...base,
        positions: base.positions.map((p) => ({
          ...p,
          price: { ...p.price, state: 'STALE', reason: QUOTE_STALE_REASON },
          market_value: { state: 'UNKNOWN', amount: null, currency: p.currency, reason: QUOTE_STALE_REASON },
          unrealized_pnl: { state: 'UNKNOWN', amount: null, currency: p.currency, reason: QUOTE_STALE_REASON },
        })),
        blocking_reasons: [QUOTE_STALE_REASON],
      };
      return { status: 200, body: envelope(stale, { state: 'STALE', reasons: [QUOTE_STALE_REASON] }) };
    }
    case 'blocked': {
      const blocked: Assets = {
        ...base,
        reconciliation: { state: 'BLOCKED', recon_id: 'RC-0002', run_at: '2027-03-10T14:25:00Z' },
        blocking_reasons: [
          { code: 'RECON_CASH_MISMATCH', message: '원장 현금과 합성 브로커 현금이 USD에서 일치하지 않습니다(원장 702.00, 브로커 703.00).', next_action: 'qh reconcile로 차이 항목을 확인하고 원인을 해소한 뒤 다시 대사하세요.', retry_after: null },
          SETTLEMENT_PENDING_REASON,
        ],
      };
      return { status: 200, body: envelope(blocked, { state: 'BLOCKED' }) };
    }
    case 'fx-verified':
      return { status: 200, body: envelope({ ...base, combined_net_worth: { state: 'READY', amount: '2001000', currency: 'KRW' } }) };
    default:
      return { status: 200, body: envelope(base) };
  }
}

// UI-03 후보 화면용 가짜 응답. 시나리오 'cand-empty'는 빈 목록이다(계좌 SYN-ACCT-2도 비어 있다).
function candidatesFor(scenario: Scenario, accountId: string) {
  const empty = scenario === 'cand-empty';
  const list = empty || accountId === 'SYN-ACCT-2' ? [] : [candidate(), CANDIDATE_EXPIRED, CANDIDATE_CONSUMED];
  const decisions = empty || accountId === 'SYN-ACCT-2' ? [] : [decisionNoTrade(), decisionBlocked()];
  return { list, decisions };
}

function candidateRoute(scenario: Scenario, path: string): { status: number; body: unknown } | null {
  const list = /^\/api\/v1\/accounts\/([A-Z0-9-]+)\/(candidates|rebalances)$/.exec(path);
  if (list && list[1]) {
    const { list: cands, decisions } = candidatesFor(scenario, list[1]);
    return list[2] === 'candidates'
      ? { status: 200, body: envelope(cands, { state: cands.length === 0 ? 'EMPTY' : 'READY', page: { next_cursor: null, complete: true } }) }
      : { status: 200, body: envelope(decisions, { state: decisions.length === 0 ? 'EMPTY' : 'READY', page: { next_cursor: null, complete: true } }) };
  }
  const detail = /^\/api\/v1\/accounts\/([A-Z0-9-]+)\/candidates\/([A-Za-z0-9-]+)$/.exec(path);
  if (detail && detail[1]) {
    const found = candidatesFor(scenario, detail[1]).list.find((c) => c.candidate_id === detail[2]);
    if (!found) return { status: 404, body: errorBody('NOT_FOUND', '이 후보를 찾을 수 없습니다.', '목록을 새로 불러오세요.') };
    return { status: 200, body: envelope(candidateDetail(found)) };
  }
  return null;
}

// UI-04 주문 화면용 가짜 응답. 시나리오 이름에 따라 달라진다:
//  ord(기본: 상태 6종) · ord-empty(빈 목록) · ord-stopped / ord-reconciling / ord-resume(운영 세션 STOPPED / RECONCILING / READY_TO_RESUME)
// 계좌 SYN-ACCT-2는 주문이 없다.
function sessionFor(scenario: Scenario): SessionStatus {
  if (scenario.includes('stopped')) return 'STOPPED';
  if (scenario.includes('reconciling')) return 'RECONCILING';
  if (scenario.includes('resume')) return 'READY_TO_RESUME';
  return 'ACTIVE';
}

function metaFor(scenario: Scenario): Meta {
  const status = sessionFor(scenario);
  return { ...META, session: { status, reason_code: status === 'STOPPED' ? 'UNKNOWN_ORDER' : null, changed_at: META.session.changed_at } };
}

function orderRoute(scenario: Scenario, path: string): { status: number; body: unknown } | null {
  if (!scenario.startsWith('ord')) return null;
  const empty = scenario.includes('empty');
  const list = /^\/api\/v1\/accounts\/([A-Z0-9-]+)\/(orders|reconciliations)$/.exec(path);
  if (list && list[1]) {
    const none = empty || list[1] === 'SYN-ACCT-2';
    const data = list[2] === 'orders' ? (none ? [] : ALL_ORDERS) : none ? [] : [RECON_BLOCKED, RECON_READY];
    return { status: 200, body: envelope(data, { state: data.length === 0 ? 'EMPTY' : 'READY', page: { next_cursor: null, complete: true } }) };
  }
  const detail = /^\/api\/v1\/accounts\/([A-Z0-9-]+)\/orders\/([A-Za-z0-9-]+)$/.exec(path);
  if (detail && detail[1]) {
    const found = empty || detail[1] === 'SYN-ACCT-2' ? undefined : ALL_ORDERS.find((o) => o.intent_id === detail[2]);
    if (!found) return { status: 404, body: errorBody('NOT_FOUND', '이 주문을 찾을 수 없습니다.', '목록을 새로 불러오세요.') };
    return { status: 200, body: envelope(orderDetail(found)) };
  }
  return null;
}

export function fakeApiPlugin(): Plugin {
  return {
    name: 'qh-fake-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const url = req.url ?? '';
        if (!url.startsWith(PREFIX)) return next();
        const rest = url.slice(PREFIX.length).split('?')[0] ?? '';
        const slash = rest.indexOf('/');
        const scenario = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
        const path = slash === -1 ? '' : rest.slice(slash);
        if (req.method !== 'GET') return send(res, 405, errorBody('READ_ONLY_API', '읽기 전용 API입니다.', null));
        if (!req.headers.authorization?.startsWith('Bearer ')) {
          return send(res, 401, errorBody('AUTH_REQUIRED', '토큰이 없습니다.', 'VIEWER 토큰을 보내세요.'));
        }
        if (scenario === 'unauthorized') {
          return send(res, 401, errorBody('AUTH_INVALID', '등록되지 않았거나 회수된 토큰입니다.', 'OWNER가 qh auth viewer add로 토큰을 등록해야 합니다.'));
        }
        if (path === '/api/v1/meta') return send(res, 200, envelope(metaFor(scenario)));
        if (path === '/api/v1/accounts') return send(res, 200, envelope(ACCOUNTS));
        const cr = candidateRoute(scenario, path) ?? orderRoute(scenario, path);
        if (cr) return send(res, cr.status, cr.body);
        const m = /^\/api\/v1\/accounts\/([A-Z0-9-]+)\/assets$/.exec(path);
        if (m && m[1]) {
          const r = assetsFor(scenario, m[1]);
          if (r.delayMs) setTimeout(() => send(res, r.status, r.body), r.delayMs);
          else send(res, r.status, r.body);
          return;
        }
        return send(res, 404, errorBody('NOT_FOUND', '이 가짜 API에 없는 경로입니다.', null));
      });
    },
  };
}
