// 합성 브로커 — 제품이 바깥(브로커)에 닿는 유일한 모듈(단일 egress, ADR-14, AC-33). 실제 증권사·네트워크 호출은 없다.
// 시나리오 스크립트(체결 목록)와 장애 주입 계획(plan)으로 동작한다. 모든 호출은 broker_call_log에 남는다(성공·실패·유실 모두).
// "브로커 쪽 상태"는 문서 하나(BrokerDoc)에 둔다. memory 구현은 프로세스 안, PostgreSQL 구현은 synbroker.sb_state 한 행이다.
import { createHash } from 'node:crypto';
import type {
  BrokerCallRow,
  BrokerFault as BrokerFaultType,
  BrokerFill,
  BrokerOrderStatus,
  BrokerOrderView,
  BrokerPort,
  CancelAck,
  Side,
  SubmitRequest,
  SubmitResult,
} from '../../app/oms-ports.ts';
import { BrokerFault } from '../../app/oms-ports.ts';
import type { Clock } from '../../app/ports.ts';
import { formatInstant, parseInstant, type Instant } from '../../domain/clock.ts';
import { CURRENCY_EXPONENT, Decimal, parseCurrency, type CurrencyCode } from '../../domain/decimal.ts';
import type { BrokerObservation } from '../../domain/reconciliation.ts';

export type PlanOp = 'SUBMIT' | 'QUERY' | 'CANCEL' | 'SNAPSHOT';
export type PlanFault = 'LOSE_RESPONSE' | 'TIMEOUT' | 'RATE_LIMIT' | 'AUTH_ERROR' | 'REJECT' | 'DUPLICATE_FILL' | 'REORDER' | 'PARTIAL_QUERY';
export const PLAN_OPS: readonly PlanOp[] = ['SUBMIT', 'QUERY', 'CANCEL', 'SNAPSHOT'];
export const PLAN_FAULTS: readonly PlanFault[] = ['LOSE_RESPONSE', 'TIMEOUT', 'RATE_LIMIT', 'AUTH_ERROR', 'REJECT', 'DUPLICATE_FILL', 'REORDER', 'PARTIAL_QUERY'];

export interface DocFill {
  fillId: string;
  quantity: string;
  price: string;
  fee: string;
  /** 취소 요청 뒤에도 도착하는 늦은 체결. */
  late: boolean;
  state: 'PENDING' | 'RELEASED' | 'DROPPED';
  brokerSeq: number | null;
  filledAt: string | null;
  settleAt: string | null;
}

export interface DocOrder {
  clientOrderId: string;
  brokerOrderId: string;
  accountId: string;
  instrumentId: string;
  side: Side;
  quantity: string;
  limitPrice: string;
  currency: CurrencyCode;
  cancelState: 'NONE' | 'REQUESTED' | 'DONE';
  /** 이 주문을 브로커가 받은 제출 횟수(재제출이 있었는지 확인용). */
  receivedSubmits: number;
  fills: DocFill[];
}

export interface DocScript {
  matchRef: string;
  fills: { fillId: string; quantity: string; price: string; fee: string; late: boolean }[];
  consumed: boolean;
}

export interface DocPlan {
  planId: string;
  op: PlanOp;
  matchRef: string;
  fault: PlanFault;
  remaining: number;
}

export interface DocBaseline {
  cash: Record<string, { settled: string; unsettled: string }>;
  positions: Record<string, string>;
}

export interface BrokerDoc {
  seq: number;
  orders: Record<string, DocOrder>;
  scripts: DocScript[];
  plans: DocPlan[];
  baseline: Record<string, DocBaseline>;
}

export const emptyBrokerDoc = (): BrokerDoc => ({ seq: 0, orders: {}, scripts: [], plans: [], baseline: {} });

/** 브로커 쪽 문서를 읽고 고쳐 쓰는 저장소. update는 한 번에 하나씩 직렬로 돈다. */
export interface BrokerDocStore {
  update<T>(fn: (doc: BrokerDoc) => T): Promise<T>;
}

export class MemoryBrokerDocStore implements BrokerDocStore {
  private doc: BrokerDoc = emptyBrokerDoc();
  private chain: Promise<unknown> = Promise.resolve();

  update<T>(fn: (doc: BrokerDoc) => T): Promise<T> {
    const run = (): Promise<T> => {
      const copy = structuredClone(this.doc);
      const out = fn(copy);
      this.doc = copy;
      return Promise.resolve(out);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** 호출 기록 입구(OmsStore.logBrokerCall). */
export interface CallLog {
  logBrokerCall(row: BrokerCallRow): Promise<void>;
}

/** 체결 시각 → 결제 시각(체결 다음 합성 거래일 개장). 앱이 달력으로 만든다. */
export type SettleAtFn = (instrumentId: string, filledAt: Instant) => Instant | null;

type Fault = 'TIMEOUT' | 'LOST_RESPONSE' | 'RATE_LIMIT' | 'AUTH_ERROR';

const matches = (matchRef: string, clientOrderId: string | null, accountId: string): boolean =>
  matchRef === '*' || matchRef === clientOrderId || matchRef === `acct:${accountId}`;

function takePlan(doc: BrokerDoc, op: PlanOp, clientOrderId: string | null, accountId: string, faults: readonly PlanFault[]): PlanFault | undefined {
  const plan = doc.plans.find((p) => p.op === op && p.remaining > 0 && faults.includes(p.fault) && matches(p.matchRef, clientOrderId, accountId));
  if (plan === undefined) return undefined;
  plan.remaining -= 1;
  return plan.fault;
}

const dec = (s: string): Decimal => Decimal.parse(s);
const qty = (s: string): bigint => BigInt(s);

function cumReleased(o: DocOrder): bigint {
  return o.fills.filter((f) => f.state === 'RELEASED').reduce((n, f) => n + qty(f.quantity), 0n);
}

function statusOf(o: DocOrder): BrokerOrderStatus {
  const cum = cumReleased(o);
  if (cum >= qty(o.quantity)) return 'FILLED';
  if (o.cancelState === 'DONE') return 'CANCELED';
  if (o.cancelState === 'REQUESTED') return 'CANCEL_PENDING';
  return cum > 0n ? 'PARTIALLY_FILLED' : 'ACCEPTED';
}

const hashOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 24);

export class SyntheticBroker implements BrokerPort {
  private readonly docs: BrokerDocStore;
  private readonly log: CallLog;
  private readonly clock: Clock;
  private readonly settleAtFn: SettleAtFn;

  constructor(docs: BrokerDocStore, log: CallLog, clock: Clock, settleAt: SettleAtFn) {
    this.docs = docs;
    this.log = log;
    this.clock = clock;
    this.settleAtFn = settleAt;
  }

  // ------------------------------------------------------------ 호출 기록

  private async logged<T>(op: BrokerCallRow['op'], accountId: string, clientOrderId: string | null, requestHash: string | null, fn: () => Promise<T>, outcomeOf: (v: T) => BrokerCallRow['outcome']): Promise<T> {
    const startedAt = this.clock.now();
    try {
      const v = await fn();
      await this.log.logBrokerCall({ op, accountId, clientOrderId, requestHash, outcome: outcomeOf(v), errorCode: null, startedAt, finishedAt: this.clock.now() });
      return v;
    } catch (e) {
      if (e instanceof BrokerFault) {
        const outcome = e.kind === 'TIMEOUT' ? 'TIMEOUT' : e.kind === 'LOST_RESPONSE' ? 'LOST_RESPONSE' : 'ERROR';
        await this.log.logBrokerCall({ op, accountId, clientOrderId, requestHash, outcome, errorCode: e.kind, startedAt, finishedAt: this.clock.now() });
      } else {
        await this.log.logBrokerCall({ op, accountId, clientOrderId, requestHash, outcome: 'ERROR', errorCode: 'INTERNAL', startedAt, finishedAt: this.clock.now() });
      }
      throw e;
    }
  }

  // ------------------------------------------------------------ BrokerPort

  submit(req: SubmitRequest): Promise<SubmitResult> {
    const requestHash = hashOf(`${req.clientOrderId}|${req.accountId}|${req.instrumentId}|${req.side}|${req.quantity}|${req.limitPrice.toString()}`);
    return this.logged(
      'SUBMIT',
      req.accountId,
      req.clientOrderId,
      requestHash,
      async () => {
        const out = await this.docs.update((doc): { fault?: Fault; result?: SubmitResult } => {
          const fault = takePlan(doc, 'SUBMIT', req.clientOrderId, req.accountId, ['LOSE_RESPONSE', 'TIMEOUT', 'RATE_LIMIT', 'AUTH_ERROR', 'REJECT']);
          if (fault === 'TIMEOUT' || fault === 'RATE_LIMIT' || fault === 'AUTH_ERROR') return { fault };
          if (fault === 'REJECT') return { result: { kind: 'REJECTED', reason: 'BROKER_REJECTED' } };
          let order = doc.orders[req.clientOrderId];
          if (order === undefined) {
            doc.seq += 1;
            const script = doc.scripts.find((s) => !s.consumed && matches(s.matchRef, req.clientOrderId, req.accountId));
            if (script !== undefined) script.consumed = true;
            order = {
              clientOrderId: req.clientOrderId,
              brokerOrderId: `BRK-${hashOf(req.clientOrderId).slice(0, 12)}`,
              accountId: req.accountId,
              instrumentId: req.instrumentId,
              side: req.side,
              quantity: req.quantity.toString(),
              limitPrice: req.limitPrice.toString(),
              currency: req.currency,
              cancelState: 'NONE',
              receivedSubmits: 0,
              fills: (script?.fills ?? []).map((f) => ({ ...f, state: 'PENDING' as const, brokerSeq: null, filledAt: null, settleAt: null })),
            };
            doc.orders[req.clientOrderId] = order;
          }
          order.receivedSubmits += 1;
          if (fault === 'LOSE_RESPONSE') return { fault: 'LOST_RESPONSE' };
          return { result: { kind: 'ACCEPTED', brokerOrderId: order.brokerOrderId } };
        });
        if (out.fault !== undefined) throw new BrokerFault(out.fault);
        if (out.result === undefined) throw new Error('unreachable');
        return out.result;
      },
      (r) => (r.kind === 'REJECTED' ? 'REJECTED' : 'OK'),
    );
  }

  queryOrder(clientOrderId: string, accountId: string): Promise<BrokerOrderView | null> {
    return this.logged(
      'QUERY',
      accountId,
      clientOrderId,
      null,
      async () => {
        const now = this.clock.now();
        const out = await this.docs.update((doc): { fault?: Fault; view?: BrokerOrderView | null } => {
          const fault = takePlan(doc, 'QUERY', clientOrderId, accountId, ['TIMEOUT', 'RATE_LIMIT', 'AUTH_ERROR']);
          if (fault === 'TIMEOUT' || fault === 'RATE_LIMIT' || fault === 'AUTH_ERROR') return { fault };
          const order = doc.orders[clientOrderId];
          if (order === undefined || order.accountId !== accountId) return { view: null };
          // 취소 요청이 있었으면 이번 조회에서 확정한다: 늦은 체결은 도착하고, 나머지 예정 체결은 사라진다.
          if (order.cancelState === 'REQUESTED') {
            for (const f of order.fills) {
              if (f.state !== 'PENDING') continue;
              if (f.late) this.release(doc, order, f, now);
              else f.state = 'DROPPED';
            }
            order.cancelState = 'DONE';
          }
          const dup = takePlan(doc, 'QUERY', clientOrderId, accountId, ['DUPLICATE_FILL']) !== undefined;
          const reorder = takePlan(doc, 'QUERY', clientOrderId, accountId, ['REORDER']) !== undefined;
          let fills: BrokerFill[] = order.fills
            .filter((f) => f.state === 'RELEASED')
            .map((f) => ({ fillId: f.fillId, quantity: qty(f.quantity), price: dec(f.price), fee: dec(f.fee), brokerSeq: f.brokerSeq ?? 0, filledAt: parseInstant(f.filledAt) }));
          if (dup) fills = fills.flatMap((f) => [f, f]);
          if (reorder) fills = [...fills].reverse();
          return {
            view: { brokerOrderId: order.brokerOrderId, status: statusOf(order), cumFilledQty: cumReleased(order), lastBrokerSeq: Math.max(0, ...order.fills.map((f) => f.brokerSeq ?? 0)), fills },
          };
        });
        if (out.fault !== undefined) throw new BrokerFault(out.fault);
        return out.view ?? null;
      },
      () => 'OK',
    );
  }

  cancel(clientOrderId: string, accountId: string): Promise<CancelAck> {
    return this.logged(
      'CANCEL',
      accountId,
      clientOrderId,
      null,
      async () => {
        const out = await this.docs.update((doc): { fault?: Fault; ack?: CancelAck } => {
          const fault = takePlan(doc, 'CANCEL', clientOrderId, accountId, ['TIMEOUT', 'RATE_LIMIT', 'AUTH_ERROR', 'REJECT']);
          if (fault === 'TIMEOUT' || fault === 'RATE_LIMIT' || fault === 'AUTH_ERROR') return { fault };
          if (fault === 'REJECT') return { ack: { kind: 'REJECTED', reason: 'BROKER_REJECTED' } };
          const order = doc.orders[clientOrderId];
          if (order === undefined || order.accountId !== accountId) return { ack: { kind: 'REJECTED', reason: 'ORDER_UNKNOWN_TO_BROKER' } };
          if (statusOf(order) === 'FILLED') return { ack: { kind: 'REJECTED', reason: 'TOO_LATE_ALREADY_FILLED' } };
          if (order.cancelState === 'NONE') order.cancelState = 'REQUESTED';
          return { ack: { kind: 'PENDING' } };
        });
        if (out.fault !== undefined) throw new BrokerFault(out.fault);
        if (out.ack === undefined) throw new Error('unreachable');
        return out.ack;
      },
      (a) => (a.kind === 'REJECTED' ? 'REJECTED' : 'OK'),
    );
  }

  snapshot(accountId: string): Promise<BrokerObservation> {
    return this.logged(
      'SNAPSHOT',
      accountId,
      null,
      null,
      async () => {
        const now = this.clock.now();
        const out = await this.docs.update((doc): { fault?: Fault; obs?: BrokerObservation } => {
          const fault = takePlan(doc, 'SNAPSHOT', null, accountId, ['TIMEOUT', 'RATE_LIMIT', 'AUTH_ERROR']);
          if (fault === 'TIMEOUT' || fault === 'RATE_LIMIT' || fault === 'AUTH_ERROR') return { fault };
          const partial = takePlan(doc, 'SNAPSHOT', null, accountId, ['PARTIAL_QUERY']) !== undefined;
          return { obs: this.observe(doc, accountId, now, partial) };
        });
        if (out.fault !== undefined) throw new BrokerFault(out.fault);
        if (out.obs === undefined) throw new Error('unreachable');
        return out.obs;
      },
      () => 'OK',
    );
  }

  // ------------------------------------------------------------ 내부: 체결 방출·관측

  private release(doc: BrokerDoc, order: DocOrder, f: DocFill, now: Instant): void {
    doc.seq += 1;
    f.state = 'RELEASED';
    f.brokerSeq = doc.seq;
    f.filledAt = formatInstant(now);
    const settle = order.side === 'SELL' ? this.settleAtFn(order.instrumentId, now) : null;
    f.settleAt = settle === null ? null : formatInstant(settle);
  }

  private observe(doc: BrokerDoc, accountId: string, now: Instant, partial: boolean): BrokerObservation {
    const base = doc.baseline[accountId] ?? { cash: {}, positions: {} };
    const cash = new Map<CurrencyCode, { settled: Decimal; unsettled: Decimal }>();
    for (const [c, v] of Object.entries(base.cash)) cash.set(parseCurrency(c), { settled: dec(v.settled), unsettled: dec(v.unsettled) });
    const positions = new Map<string, bigint>(Object.entries(base.positions).map(([id, q]) => [id, qty(q)]));
    for (const o of Object.values(doc.orders)) {
      if (o.accountId !== accountId) continue;
      const cur = o.currency;
      let c = cash.get(cur) ?? { settled: Decimal.ZERO, unsettled: Decimal.ZERO };
      for (const f of o.fills) {
        if (f.state !== 'RELEASED') continue;
        const q = qty(f.quantity);
        const gross = dec(f.price).mul(Decimal.of(q, 0));
        const fee = dec(f.fee);
        if (o.side === 'BUY') {
          c = { settled: c.settled.sub(gross).sub(fee), unsettled: c.unsettled };
          positions.set(o.instrumentId, (positions.get(o.instrumentId) ?? 0n) + q);
        } else {
          const settledNow = f.settleAt !== null && now >= parseInstant(f.settleAt);
          c = settledNow ? { settled: c.settled.add(gross).sub(fee), unsettled: c.unsettled } : { settled: c.settled.sub(fee), unsettled: c.unsettled.add(gross) };
          positions.set(o.instrumentId, (positions.get(o.instrumentId) ?? 0n) - q);
        }
      }
      cash.set(cur, c);
    }
    const exp = (cur: CurrencyCode) => CURRENCY_EXPONENT[cur];
    const fixed = new Map([...cash].map(([cur, v]) => [cur, { settled: v.settled.rescale(exp(cur), 'HALF_EVEN'), unsettled: v.unsettled.rescale(exp(cur), 'HALF_EVEN') }]));
    // 부분 조회: 현금만 알려 주고 보유는 모른다(없는 항목은 "모름").
    return partial ? { queryStatus: 'PARTIAL', observedAt: now, cash: fixed, positions: new Map() } : { queryStatus: 'COMPLETE', observedAt: now, cash: fixed, positions };
  }

  // ------------------------------------------------------------ 시나리오 제어(합성 전용, 성공 플래그 아님)

  /** 브로커 쪽 시작 잔고. 같은 계좌를 다시 심어도 그대로다(이미 있으면 건너뜀). */
  seedAccount(accountId: string, baseline: DocBaseline): Promise<void> {
    return this.docs.update((doc) => {
      if (doc.baseline[accountId] === undefined) doc.baseline[accountId] = baseline;
    });
  }

  addPlan(op: PlanOp, matchRef: string, fault: PlanFault, remaining = 1): Promise<string> {
    return this.docs.update((doc) => {
      const planId = `PLAN-${doc.plans.length + 1}`;
      doc.plans.push({ planId, op, matchRef, fault, remaining });
      return planId;
    });
  }

  /** 다음에 접수되는 주문(matchRef가 맞는 첫 주문)에 붙일 체결 스크립트. */
  addScript(matchRef: string, fills: { fillId: string; quantity: string; price: string; fee: string; late?: boolean }[]): Promise<void> {
    return this.docs.update((doc) => {
      doc.scripts.push({ matchRef, consumed: false, fills: fills.map((f) => ({ ...f, late: f.late === true })) });
    });
  }

  /** 아직 방출되지 않은 체결을 count개 방출한다(브로커가 체결했다). 방출된 체결 수를 돌려준다. */
  releaseFills(clientOrderId: string, count: number): Promise<number> {
    const now = this.clock.now();
    return this.docs.update((doc) => {
      const order = doc.orders[clientOrderId];
      if (order === undefined) return 0;
      let n = 0;
      for (const f of order.fills) {
        if (n >= count) break;
        if (f.state === 'PENDING') {
          this.release(doc, order, f, now);
          n += 1;
        }
      }
      return n;
    });
  }

  /** 시험·점검용: 브로커가 이 주문 제출을 몇 번 받았나. */
  receivedSubmits(clientOrderId: string): Promise<number> {
    return this.docs.update((doc) => doc.orders[clientOrderId]?.receivedSubmits ?? 0);
  }
}

export type { BrokerFaultType };
