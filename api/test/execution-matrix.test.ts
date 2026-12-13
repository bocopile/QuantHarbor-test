// AC-18·19·21·22·24 조합 시험(840가지): 실행 직전 재검사 조건 14 × 제출 결과 6 × 체결 통보 5 × 같은 승인 재요청 2.
// 각 칸은 새 memory 실행 환경에서 F01(SYN-US-A BUY 3, 예약 303, 가용 900)을 준비하고, 승인 뒤 조건을 나쁘게 만든 다음 보호 CLI로 실행한다.
// 기대값은 여기서 계산하지 않는다 — 기획서 9.1 F01 수치(303→202→0, 현금 1000→900→702, 가용 597→598→602, 보유 3, 원가 298)와
// 수용 기준 AC-18(나빠진 조건 → 제출 0건 · 이유 코드 · 감사 사건)을 그대로 적는다.
//
// 정규장·최대 주문 금액 단계는 정상 흐름에서는 앞 단계(후보 만료 = min(생성+15분, 그날 종료), 후보 생성 때 한도 검사)가 먼저 막는다.
// 그래서 이 두 단계는 "승인 뒤 바뀐 사실"을 주입해 실행 직전 재검사가 스스로 막는지 본다:
//   - 정규장: 실행 시점에 달력이 닫힘(정규장 밖 · 휴장)을 돌려주도록 바꾼 deps.calendar
//   - 최대 주문 금액: 같은 정책 버전이지만 트랜잭션 안에서 읽는 활성 정책의 max_order_amount가 주문 금액(300)보다 작다(299.00)
import { describe, expect, it } from 'vitest';
import { ingestLedgerEvent } from '../src/app/services.ts';
import { intentIdOf, type ExecDeps } from '../src/app/exec-common.ts';
import type { OmsStore, OmsTx } from '../src/app/oms-ports.ts';
import { runCli, type CliOutcome } from '../src/cli/qh.ts';
import type { Runtime } from '../src/cli/runtime.ts';
import type { Market, MarketCalendar, SessionCheck } from '../src/domain/calendar.ts';
import { formatInstant, type Instant } from '../src/domain/clock.ts';
import { Decimal } from '../src/domain/decimal.ts';
import { approveArgs, dict, makeExec, seedScenario, submitCalls, usd, type ExecHarness } from './helpers/exec.ts';

const ACCT = 'SYN-ACCT-1';

// ── 차원 1: 실행 직전 재검사 조건(14) — 승인 뒤에 나빠진 것과, 그때 나와야 할 이유 코드 ──
type Guard =
  | 'NONE'
  | 'SESSION_STOPPED'
  | 'RECONCILIATION_NOT_READY'
  | 'APPROVAL_REVOKED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_INVALIDATED'
  | 'MARKET_CLOSED_OUTSIDE_SESSION'
  | 'MARKET_HOLIDAY'
  | 'QUOTE_STALE'
  | 'QUOTE_PARTIAL'
  | 'QUOTE_FAILED'
  | 'RISK_MAX_ORDER_AMOUNT_EXCEEDED'
  | 'RISK_CONCENTRATION_EXCEEDED'
  | 'INSUFFICIENT_AVAILABLE_CASH';
const GUARDS: readonly Guard[] = [
  'NONE', 'SESSION_STOPPED', 'RECONCILIATION_NOT_READY', 'APPROVAL_REVOKED', 'APPROVAL_EXPIRED', 'APPROVAL_INVALIDATED',
  'MARKET_CLOSED_OUTSIDE_SESSION', 'MARKET_HOLIDAY', 'QUOTE_STALE', 'QUOTE_PARTIAL', 'QUOTE_FAILED',
  'RISK_MAX_ORDER_AMOUNT_EXCEEDED', 'RISK_CONCENTRATION_EXCEEDED', 'INSUFFICIENT_AVAILABLE_CASH',
];

// ── 차원 2: 합성 브로커의 제출 결과(6) ──
type Submit = 'OK' | 'LOSE_RESPONSE' | 'TIMEOUT' | 'RATE_LIMIT' | 'AUTH_ERROR' | 'REJECT';
const SUBMITS: readonly Submit[] = ['OK', 'LOSE_RESPONSE', 'TIMEOUT', 'RATE_LIMIT', 'AUTH_ERROR', 'REJECT'];

// ── 차원 3: 체결 통보(5) — 없음 · 순서대로 · 역순 · 중복 · 한 건씩 지연 ──
type Delivery = 'NONE' | 'IN_ORDER' | 'REORDER' | 'DUPLICATE' | 'STAGED';
const DELIVERIES: readonly Delivery[] = ['NONE', 'IN_ORDER', 'REORDER', 'DUPLICATE', 'STAGED'];

// ── 차원 4: 같은 승인 재요청(2) — 없음 · 실행 직후 같은 승인 재실행 + 프로세스 재시작 복구 + 다시 재실행 ──
type Retry = 'NO_RETRY' | 'RETRY_AND_RESTART';
const RETRIES: readonly Retry[] = ['NO_RETRY', 'RETRY_AND_RESTART'];

interface Cell {
  readonly guard: Guard;
  readonly submit: Submit;
  readonly delivery: Delivery;
  readonly retry: Retry;
}
const CELLS: readonly Cell[] = GUARDS.flatMap((guard) =>
  SUBMITS.flatMap((submit) => DELIVERIES.flatMap((delivery) => RETRIES.map((retry) => ({ guard, submit, delivery, retry })))),
);

// 브로커가 주문을 받았는가(받았으면 조회로 ACCEPTED 이후가 되고, 못 받았으면 NOT_RECEIVED로 예약이 풀린다).
const BROKER_HAS_ORDER: Readonly<Record<Submit, boolean>> = { OK: true, LOSE_RESPONSE: true, TIMEOUT: false, RATE_LIMIT: false, AUTH_ERROR: false, REJECT: false };
// 실행 직후(조회 전) 주문 상태와 CLI 결과.
const AFTER_EXECUTE: Readonly<Record<Submit, { exit: number; code: string; status: string }>> = {
  OK: { exit: 0, code: 'OK', status: 'ACCEPTED' },
  LOSE_RESPONSE: { exit: 6, code: 'ORDER_STATE_UNKNOWN', status: 'UNKNOWN' },
  TIMEOUT: { exit: 6, code: 'ORDER_STATE_UNKNOWN', status: 'UNKNOWN' },
  RATE_LIMIT: { exit: 6, code: 'ORDER_STATE_UNKNOWN', status: 'UNKNOWN' },
  AUTH_ERROR: { exit: 6, code: 'ORDER_STATE_UNKNOWN', status: 'UNKNOWN' },
  REJECT: { exit: 4, code: 'BROKER_REJECTED', status: 'REJECTED' },
};

// F01 수치(기획서 9.1): [현금, 예약, 가용, 보유]
const F01_RESERVED = ['1000.00', '303.00', '597.00', '0'];
const F01_FIRST_FILL = ['900.00', '202.00', '598.00', '1'];
const F01_FILLED = ['702.00', '0.00', '602.00', '3'];
const RELEASED = ['1000.00', '0.00', '900.00', '0'];

/** 실행 시점의 달력이 닫힘을 돌려준다(승인 뒤 바뀐 사실: 임시 휴장 등). */
function closedCalendar(real: MarketCalendar, code: 'MARKET_CLOSED_OUTSIDE_SESSION' | 'MARKET_HOLIDAY'): MarketCalendar {
  const cal = Object.create(real) as MarketCalendar;
  cal.check = (market: Market, at: Instant): SessionCheck => ({ open: false, market, date: real.check(market, at).date, code, detail: 'closed at execution time (injected)' });
  return cal;
}

/** 트랜잭션 안에서 읽는 활성 정책의 max_order_amount만 낮춘다(같은 정책 버전 · 같은 hash). */
function lowerMaxOrderAmount(real: OmsStore, limit: string): OmsStore {
  const oms = Object.create(real) as OmsStore;
  oms.transact = (fn) =>
    real.transact((tx) => {
      const store = Object.create(tx.store) as OmsTx['store'];
      store.policyHistory = async (accountId) => {
        const h = await tx.store.policyHistory(accountId);
        return {
          ...h,
          versions: h.versions.map((v) => (v.policyVersionId === h.activeVersionId ? { ...v, content: { ...v.content, maxOrderAmount: Decimal.parse(limit) } } : v)),
        };
      };
      const wrapped = Object.create(tx) as OmsTx;
      Object.defineProperty(wrapped, 'store', { value: store });
      return fn(wrapped);
    });
  return oms;
}

const withDeps = (rt: Runtime, patch: Partial<ExecDeps>): Runtime => ({ ...rt, deps: { ...rt.deps, ...patch } });

interface Prepared {
  readonly approvalId: string;
  /** 실행에 쓸 실행 환경(조건에 따라 달력·정책 읽기가 바뀐다). */
  readonly rt: Runtime;
  /** 조건을 만든 뒤 실행 전의 [현금, 예약, 가용, 보유]. 거부되면 이 값이 그대로여야 한다. */
  readonly before: string[];
  readonly approvalStatusAfterReject: readonly string[];
}

const row = async (h: ExecHarness): Promise<string[]> => {
  const a = await usd(h, ACCT);
  return [a.settled, a.reserved, a.available ?? 'null', a.qty];
};

/** F01을 준비하고 승인한 뒤 guard 조건을 만든다. */
async function prepare(h: ExecHarness, guard: Guard): Promise<Prepared> {
  const labels = await seedScenario(h, 'f01');
  let label = labels['f01'] ?? {};
  if (guard === 'RISK_CONCENTRATION_EXCEEDED') {
    // 목표 최대 비중 0.60인 SYN-US-A 7주: 매수 뒤 700 > 600(= 0.60 × 총자산 1000). 주문 금액 700은 한도 이내.
    const c = await h.qhOk(['candidate', 'propose', '--account', ACCT, '--instrument', 'SYN-US-A', '--side', 'BUY', '--qty', '7', '--intent', 'MX-CONC']);
    label = { ...(c as Record<string, string>), qty: '7' };
  }
  const extra: string[] = [];
  if (guard === 'APPROVAL_EXPIRED') extra.push('--valid-until', formatInstant(h.rt.deps.clock.now() + 30_000));
  const approvalId = String((await h.qhOk(approveArgs(ACCT, label, extra)))['approval_id']);

  let rt = h.rt;
  let approvalStatusAfterReject: readonly string[] = ['APPROVED'];
  switch (guard) {
    case 'NONE':
    case 'RISK_CONCENTRATION_EXCEEDED':
      break;
    case 'SESSION_STOPPED':
      await h.qhOk(['stop']);
      break;
    case 'RECONCILIATION_NOT_READY':
      // 대사 뒤에 원장 사건(합성 입금)이 들어왔다 — 옛 대사는 지금 원장의 확정이 아니다.
      await ingestLedgerEvent(h.rt.deps, ACCT, {
        event_id: 'MX-DEP-AFTER-RECON', event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: '1.00', economic_at: formatInstant(h.rt.deps.clock.now()), source_ref: 'test:matrix',
      });
      break;
    case 'APPROVAL_REVOKED':
      await h.qhOk(['revoke', '--approval', approvalId, '--account', ACCT]);
      approvalStatusAfterReject = ['REVOKED'];
      break;
    case 'APPROVAL_EXPIRED':
      await h.qhOk(['clock', 'advance', '30s']); // 승인 유효기간 끝 = 지금(후보는 15분까지 유효)
      approvalStatusAfterReject = ['APPROVED', 'EXPIRED'];
      break;
    case 'APPROVAL_INVALIDATED':
      await h.qhOk(['auth', 'rotate', '--account', ACCT]); // 권한 세대가 바뀌었다. 새 owner 토큰으로 실행한다.
      approvalStatusAfterReject = ['INVALIDATED'];
      break;
    case 'MARKET_CLOSED_OUTSIDE_SESSION':
    case 'MARKET_HOLIDAY':
      rt = withDeps(h.rt, { calendar: closedCalendar(h.rt.deps.calendar, guard) });
      break;
    case 'QUOTE_STALE':
      await h.qhOk(['clock', 'advance', '61s']); // 신선도 한도 60초를 넘었다
      break;
    case 'QUOTE_PARTIAL':
    case 'QUOTE_FAILED': {
      const now = h.rt.deps.clock.now();
      await h.rt.putQuote({
        instrumentId: 'SYN-US-A', sourceId: 'test:matrix', fetch: guard === 'QUOTE_FAILED' ? 'FAILED' : 'OK', rows: 1, complete: guard !== 'QUOTE_PARTIAL',
        price: Decimal.parse('100.00'), asOf: now, receivedAt: now,
      });
      break;
    }
    case 'RISK_MAX_ORDER_AMOUNT_EXCEEDED':
      rt = withDeps(h.rt, { oms: lowerMaxOrderAmount(h.rt.oms, '299.00') }); // 주문 금액 300 > 299
      break;
    case 'INSUFFICIENT_AVAILABLE_CASH': {
      // 다른 후보(6주, 예약 606)가 먼저 실행돼 가용이 294가 됐다 — F01의 303을 잡을 수 없다.
      const x = await h.qhOk(['candidate', 'propose', '--account', ACCT, '--instrument', 'SYN-US-A', '--side', 'BUY', '--qty', '6', '--intent', 'MX-CASH']);
      const xApproval = String((await h.qhOk(approveArgs(ACCT, { ...(x as Record<string, string>), qty: '6' })))['approval_id']);
      await h.qhOk(['execute', '--approval', xApproval, '--account', ACCT]);
      break;
    }
  }
  return { approvalId, rt, before: await row(h), approvalStatusAfterReject };
}

const execute = (h: ExecHarness, rt: Runtime, approvalId: string): Promise<CliOutcome> =>
  runCli(['execute', '--approval', approvalId, '--account', ACCT], rt, { QH_HOME: h.home });

async function deliver(h: ExecHarness, intentId: string, delivery: Delivery): Promise<string[][]> {
  const seen: string[][] = [];
  const reconcile = async (): Promise<void> => {
    await h.qhOk(['reconcile', '--account', ACCT]);
    seen.push(await row(h));
  };
  switch (delivery) {
    case 'NONE':
      await reconcile();
      break;
    case 'IN_ORDER':
      await h.rt.broker.releaseFills(intentId, 2);
      await reconcile();
      break;
    case 'REORDER':
      await h.rt.broker.releaseFills(intentId, 2);
      await h.rt.broker.addPlan('QUERY', intentId, 'REORDER', 1);
      await reconcile();
      break;
    case 'DUPLICATE':
      await h.rt.broker.releaseFills(intentId, 2);
      await h.rt.broker.addPlan('QUERY', intentId, 'DUPLICATE_FILL', 1);
      await reconcile();
      await reconcile(); // 같은 통보를 한 번 더 받아도 효과 0
      break;
    case 'STAGED':
      await h.rt.broker.releaseFills(intentId, 1);
      await reconcile();
      await h.rt.broker.releaseFills(intentId, 1);
      await reconcile();
      await reconcile();
      break;
  }
  return seen;
}

/** 조회 뒤 기대 행: 브로커가 주문을 가졌으면 체결 통보에 따라, 아니면 예약이 풀린다. */
function expectedRows(cell: Cell): string[][] {
  if (!BROKER_HAS_ORDER[cell.submit]) {
    const n = { NONE: 1, IN_ORDER: 1, REORDER: 1, DUPLICATE: 2, STAGED: 3 }[cell.delivery];
    return Array.from({ length: n }, () => RELEASED);
  }
  switch (cell.delivery) {
    case 'NONE':
      return [F01_RESERVED];
    case 'IN_ORDER':
    case 'REORDER':
      return [F01_FILLED];
    case 'DUPLICATE':
      return [F01_FILLED, F01_FILLED];
    case 'STAGED':
      return [F01_FIRST_FILL, F01_FILLED, F01_FILLED];
  }
}

function expectedFinalStatus(cell: Cell): string {
  if (cell.submit === 'REJECT') return 'REJECTED';
  if (!BROKER_HAS_ORDER[cell.submit]) return 'NOT_RECEIVED';
  return cell.delivery === 'NONE' ? 'ACCEPTED' : 'FILLED';
}

async function runCell(cell: Cell): Promise<void> {
  const h = await makeExec();
  try {
    const p = await prepare(h, cell.guard);
    const intentId = intentIdOf(p.approvalId);
    // 제출 결과는 이 승인의 의도에만 건다(다른 주문은 정상).
    if (cell.submit !== 'OK') await h.rt.broker.addPlan('SUBMIT', intentId, cell.submit, 1);
    const auditsBefore = (await h.rt.oms.audits()).length;

    const out = await execute(h, p.rt, p.approvalId);

    if (cell.guard !== 'NONE') {
      // AC-18: 나빠진 조건 → 0이 아닌 종료 코드(내부 오류 1이 아님) · 그 이유 코드 · 감사 사건 · 제출 0건 · 부분 반영 0
      expect(out.result.code, JSON.stringify(cell)).toBe(cell.guard);
      expect(out.exitCode).not.toBe(0);
      expect(out.exitCode).not.toBe(1);
      const rejected = (await h.rt.oms.audits()).slice(auditsBefore).filter((a) => a.action === 'execute' && a.outcome === 'REJECTED' && a.reasonCode === cell.guard);
      expect(rejected).toHaveLength(1);
      expect(await submitCalls(h, intentId)).toBe(0);
      expect(await h.rt.oms.read((tx) => tx.intent(intentId))).toBeUndefined();
      expect(await row(h)).toEqual(p.before);
      if (cell.retry === 'RETRY_AND_RESTART') {
        expect((await execute(h, p.rt, p.approvalId)).result.code).toBe(cell.guard);
        await h.rt.oms.recoverInterrupted(h.rt.deps.clock.now());
        expect((await execute(h, p.rt, p.approvalId)).result.code).toBe(cell.guard);
      }
      const seen = await deliver(h, intentId, cell.delivery);
      expect(seen.every((r) => r[1] === p.before[1])).toBe(true); // 예약은 그대로(이 승인이 잡은 것 0)
      expect(await submitCalls(h, intentId)).toBe(0);
      expect(p.approvalStatusAfterReject).toContain((await h.rt.oms.read((tx) => tx.approval(p.approvalId)))?.status);
      return;
    }

    // 재검사 통과: 커밋 뒤 단일 egress로 정확히 한 번 제출하고, 실패 유형에 따라 상태가 정해진다.
    const want = AFTER_EXECUTE[cell.submit];
    expect([out.exitCode, out.result.code, dict(out.result.data)['status']], JSON.stringify(cell)).toEqual([want.exit, want.code, want.status]);
    expect(await submitCalls(h, intentId)).toBe(1);
    expect((await h.rt.oms.read((tx) => tx.approval(p.approvalId)))?.status).toBe('CONSUMED');
    expect(await row(h)).toEqual(cell.submit === 'REJECT' ? RELEASED : F01_RESERVED); // UNKNOWN이면 예약 303·가용 597 유지

    if (cell.retry === 'RETRY_AND_RESTART') {
      const again = await execute(h, p.rt, p.approvalId);
      expect([again.exitCode, again.result.code]).toEqual([5, 'APPROVAL_ALREADY_CONSUMED']);
      await h.rt.oms.recoverInterrupted(h.rt.deps.clock.now());
      const again2 = await execute(h, p.rt, p.approvalId);
      expect(again2.exitCode).not.toBe(0);
      expect(await submitCalls(h, intentId)).toBe(1); // 재요청 · 재시작 뒤에도 제출은 1회
      expect(await h.rt.broker.receivedSubmits(intentId)).toBe(BROKER_HAS_ORDER[cell.submit] ? 1 : 0);
    }

    expect(await deliver(h, intentId, cell.delivery)).toEqual(expectedRows(cell));
    expect(await submitCalls(h, intentId)).toBe(1); // 조회·대사로만 해소한다 — 제출 재전송 없음
    const order = dict(dict((await h.get(`/api/v1/accounts/${ACCT}/orders/${intentId}`)).body)['data']);
    expect(order['status']).toBe(expectedFinalStatus(cell));
    if (expectedFinalStatus(cell) === 'FILLED') {
      expect((order['fills'] as unknown[]).length).toBe(2); // fill_id마다 한 번
      expect((await usd(h, ACCT)).cost).toBe('298.00');
    }
  } finally {
    await h.close();
  }
}

describe('실행 조합 840가지 (AC-18·19·21·22·24)', () => {
  it('조합 수는 재검사 조건 14 × 제출 결과 6 × 체결 통보 5 × 재요청 2 = 840가지다', () => {
    expect([GUARDS.length, SUBMITS.length, DELIVERIES.length, RETRIES.length, CELLS.length]).toEqual([14, 6, 5, 2, 840]);
    expect(new Set(CELLS.map((c) => JSON.stringify(c))).size).toBe(840);
  });

  for (const guard of GUARDS) {
    it(`재검사 조건 ${guard}: 제출 결과 6 × 체결 통보 5 × 재요청 2 = 60가지가 모두 기대와 같다`, async () => {
      const cells = CELLS.filter((c) => c.guard === guard);
      expect(cells).toHaveLength(60);
      for (const cell of cells) await runCell(cell);
    }, 120_000);
  }
});

describe('AC-18 실행 직전 재검사 — 정상 흐름에서 앞 단계가 막는 두 단계', () => {
  it('정규장: 승인 뒤 실행 시점에 달력이 휴장이면 MARKET_HOLIDAY, 정규장 밖이면 MARKET_CLOSED_OUTSIDE_SESSION으로 거부하고 제출 0건·감사 사건이 남는다', async () => {
    for (const code of ['MARKET_HOLIDAY', 'MARKET_CLOSED_OUTSIDE_SESSION'] as const) {
      const h = await makeExec();
      try {
        const p = await prepare(h, code);
        const out = await execute(h, p.rt, p.approvalId);
        expect([out.exitCode, out.result.code]).toEqual([4, code]);
        expect(dict(dict(out.result.data)['detail'])['market']).toBe('US');
        expect((await h.rt.oms.audits()).filter((a) => a.action === 'execute' && a.outcome === 'REJECTED' && a.reasonCode === code)).toHaveLength(1);
        expect(await submitCalls(h)).toBe(0);
        expect((await h.rt.oms.read((tx) => tx.approval(p.approvalId)))?.status).toBe('APPROVED');
        // 같은 승인은 달력이 열린 실행 환경에서는 그대로 실행된다(거부가 승인을 소비하지 않았다).
        expect((await h.qh(['execute', '--approval', p.approvalId, '--account', ACCT])).exitCode).toBe(0);
        expect(await submitCalls(h)).toBe(1);
      } finally {
        await h.close();
      }
    }
  });

  it('최대 주문 금액: 실행 시점의 활성 정책 한도(299.00)가 주문 금액(300.00)보다 작으면 RISK_MAX_ORDER_AMOUNT_EXCEEDED로 거부하고 제출 0건·감사 사건이 남는다', async () => {
    const h = await makeExec();
    try {
      const p = await prepare(h, 'RISK_MAX_ORDER_AMOUNT_EXCEEDED');
      const out = await execute(h, p.rt, p.approvalId);
      expect([out.exitCode, out.result.code]).toEqual([4, 'RISK_MAX_ORDER_AMOUNT_EXCEEDED']);
      expect(dict(dict(out.result.data)['detail'])).toMatchObject({ amount: '300.00', limit: '299.00' });
      expect((await h.rt.oms.audits()).filter((a) => a.action === 'execute' && a.outcome === 'REJECTED' && a.reasonCode === 'RISK_MAX_ORDER_AMOUNT_EXCEEDED')).toHaveLength(1);
      expect(await submitCalls(h)).toBe(0);
      expect((await usd(h, ACCT)).reserved).toBe('0.00');
      // 한도 경계: 주문 금액과 한도가 같으면(300.00) 초과가 아니다.
      const atLimit = await execute(h, withDeps(h.rt, { oms: lowerMaxOrderAmount(h.rt.oms, '300.00') }), p.approvalId);
      expect(atLimit.exitCode).toBe(0);
      expect(await submitCalls(h)).toBe(1);
    } finally {
      await h.close();
    }
  });
});
