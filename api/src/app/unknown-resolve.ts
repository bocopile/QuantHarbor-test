// 브로커 조회로 주문 상태를 맞춘다: UNKNOWN 해소, 체결 반영, 취소 확정(FR-18·19·20, AC-21·22, ADR-13·15).
// 제출은 절대 다시 보내지 않는다 — 조회(query)만 한다. 429·timeout은 한도 안에서만 다시 묻고, 인증 오류는 다시 묻지 않는다.
import { Decimal } from '../domain/decimal.ts';
import { checkOrderTransition, ORDER_TERMINAL } from '../domain/order-state.ts';
import { auditInput, reject, SYSTEM_ACTOR, type Actor, type ExecDeps } from './exec-common.ts';
import { applyFill } from './fills.ts';
import { BrokerFault, type BrokerOrderView, type IntentRow, type OmsTx } from './oms-ports.ts';

/** 한 번의 동기화에서 같은 조회를 시도하는 최대 횟수(처음 시도 포함). 이 한도를 넘으면 포기하고 UNKNOWN을 유지한다. */
export const MAX_QUERY_ATTEMPTS = 3;

export interface SyncResult {
  readonly intentId: string;
  readonly status: IntentRow['status'];
  readonly appliedFills: number;
  /** 조회가 끝내 실패했으면 그 이유(BROKER_RATE_LIMITED 등). 성공이면 null. */
  readonly queryFailure: string | null;
}

const FAILURE = { TIMEOUT: 'BROKER_TIMEOUT', LOST_RESPONSE: 'BROKER_TIMEOUT', RATE_LIMIT: 'BROKER_RATE_LIMITED', AUTH_ERROR: 'BROKER_AUTH_ERROR' } as const;

async function queryWithLimit(deps: ExecDeps, intent: IntentRow): Promise<{ view: BrokerOrderView | null } | { failure: string }> {
  let failure: string = 'BROKER_TIMEOUT';
  for (let i = 0; i < MAX_QUERY_ATTEMPTS; i += 1) {
    try {
      return { view: await deps.broker.queryOrder(intent.clientOrderId, intent.accountId) };
    } catch (e) {
      if (!(e instanceof BrokerFault)) throw e;
      failure = FAILURE[e.kind];
      if (e.kind === 'AUTH_ERROR') break; // 인증 오류는 다시 묻는다고 풀리지 않는다
    }
  }
  return { failure };
}

async function releaseReservation(tx: OmsTx, intentId: string, reason: string, now: number): Promise<void> {
  const r = await tx.reservation(intentId);
  if (r === undefined || r.status !== 'ACTIVE') return;
  await tx.updateReservation(intentId, { amountRemaining: r.amountRemaining === null ? null : Decimal.ZERO, qtyRemaining: r.qtyRemaining === null ? null : 0n, status: 'RELEASED', updatedAt: now });
  await tx.addReservationEvent(intentId, {
    eventKind: 'RELEASE',
    amountDelta: r.amountRemaining === null ? null : r.amountRemaining.neg(),
    qtyDelta: r.qtyRemaining === null ? null : -r.qtyRemaining,
    refId: intentId,
    reasonCode: reason,
    at: now,
  });
}

/** 이 주문을 브로커에 조회하고 결과를 반영한다. */
export async function syncIntent(deps: ExecDeps, actor: Actor, accountId: string, intentId: string): Promise<SyncResult> {
  const before = await deps.oms.read((tx) => tx.intent(intentId));
  if (before === undefined || before.accountId !== accountId) throw reject('NOT_FOUND', 'order intent not found', { intent_id: intentId });
  if (ORDER_TERMINAL.includes(before.status) || before.status === 'RESERVED' || before.status === 'SUBMITTING') {
    return { intentId, status: before.status, appliedFills: 0, queryFailure: null };
  }
  const q = await queryWithLimit(deps, before);
  if ('failure' in q) {
    await deps.oms.audit(auditInput(deps, actor, 'broker.sync', accountId, 'order_intent', intentId, 'REJECTED', q.failure, { attempts: String(MAX_QUERY_ATTEMPTS) }));
    return { intentId, status: before.status, appliedFills: 0, queryFailure: q.failure };
  }
  const view = q.view;

  return deps.oms.transact(async (tx) => {
    await tx.lockAccount(accountId);
    const now = deps.clock.now();
    let intent = (await tx.intent(intentId)) ?? before;
    let applied = 0;

    if (view === null) {
      // 브로커가 모르는 주문: 접수되지 않았다(제출이 도달하지 못했다). 예약을 풀고 종결한다.
      if (intent.status === 'UNKNOWN') {
        await tx.updateIntent(intentId, { status: 'NOT_RECEIVED', statusReason: 'BROKER_HAS_NO_SUCH_ORDER', updatedAt: now });
        await tx.updateAttempt(intentId, { status: 'NOT_RECEIVED', resolvedAt: now });
        await releaseReservation(tx, intentId, 'NOT_RECEIVED', now);
        await tx.audit(auditInput(deps, actor, 'broker.sync', accountId, 'order_intent', intentId, 'INFO', 'NOT_RECEIVED', {}));
        return { intentId, status: 'NOT_RECEIVED' as const, appliedFills: 0, queryFailure: null };
      }
      return { intentId, status: intent.status, appliedFills: 0, queryFailure: null };
    }

    await tx.upsertBrokerOrder({
      brokerOrderId: view.brokerOrderId,
      intentId,
      brokerStatus: view.status,
      cumFilledQty: view.cumFilledQty,
      leavesQty: intent.quantity - view.cumFilledQty,
      lastBrokerSeq: view.lastBrokerSeq,
      observedAt: now,
    });

    if (intent.status === 'UNKNOWN') {
      const to = view.status === 'REJECTED' ? 'REJECTED' : 'ACCEPTED';
      const t = checkOrderTransition('UNKNOWN', to);
      if (!t.ok) throw reject(t.code, 'cannot resolve UNKNOWN');
      await tx.updateIntent(intentId, { status: to, statusReason: null, updatedAt: now });
      await tx.updateAttempt(intentId, { status: to, brokerOrderId: view.brokerOrderId, resolvedAt: now });
      if (to === 'REJECTED') await releaseReservation(tx, intentId, 'BROKER_REJECTED', now);
      await tx.audit(auditInput(deps, actor, 'broker.sync', accountId, 'order_intent', intentId, 'INFO', 'UNKNOWN_RESOLVED', { to }));
      intent = (await tx.intent(intentId)) ?? intent;
    }

    // 체결: 브로커 순번(brokerSeq)으로 정렬해도 결과는 같다. 중복은 효과 0이다.
    for (const f of view.fills) {
      const cur = (await tx.intent(intentId)) ?? intent;
      if (ORDER_TERMINAL.includes(cur.status) && (await tx.fill(f.fillId)) === undefined) continue;
      const out = await applyFill(deps, tx, cur, view.brokerOrderId, f);
      if (out.applied) applied += 1;
    }
    intent = (await tx.intent(intentId)) ?? intent;

    // 취소 확정: 브로커가 CANCELED로 확인했을 때만 잔여 예약을 푼다. 늦은 체결은 위에서 이미 반영됐다.
    if (view.status === 'CANCELED' && (intent.status === 'CANCEL_PENDING' || intent.status === 'ACCEPTED' || intent.status === 'PARTIALLY_FILLED')) {
      const t = checkOrderTransition(intent.status, 'CANCELED');
      if (!t.ok) throw reject(t.code, 'cannot confirm cancel');
      await tx.updateIntent(intentId, { status: 'CANCELED', statusReason: 'CANCEL_CONFIRMED', updatedAt: now });
      await releaseReservation(tx, intentId, 'CANCEL_CONFIRMED', now);
      for (const c of await tx.cancels(intentId)) {
        if (c.status === 'REQUESTED' || c.status === 'UNKNOWN') await tx.updateCancel(c.cancelId, { status: 'CONFIRMED', resolvedAt: now });
      }
      await tx.audit(auditInput(deps, actor, 'cancel.confirm', accountId, 'order_intent', intentId, 'ALLOWED', null, {}));
    }
    const finalIntent = (await tx.intent(intentId)) ?? intent;
    if (finalIntent.status === 'FILLED') {
      for (const c of await tx.cancels(intentId)) {
        if (c.status === 'REQUESTED' || c.status === 'UNKNOWN') await tx.updateCancel(c.cancelId, { status: 'REJECTED', resolvedAt: now });
      }
    }
    return { intentId, status: finalIntent.status, appliedFills: applied, queryFailure: null };
  });
}

export interface AccountSync {
  readonly results: readonly SyncResult[];
  readonly failures: readonly string[];
}

/** 계좌의 열린 주문(UNKNOWN 포함)을 모두 조회해 맞춘다. */
export async function syncAccount(deps: ExecDeps, actor: Actor, accountId: string): Promise<AccountSync> {
  const intents = await deps.oms.read((tx) => tx.intents(accountId));
  const open = intents.filter((i) => !ORDER_TERMINAL.includes(i.status) && i.status !== 'RESERVED' && i.status !== 'SUBMITTING');
  const results: SyncResult[] = [];
  for (const i of open) results.push(await syncIntent(deps, actor, accountId, i.intentId));
  return { results, failures: results.flatMap((r) => (r.queryFailure === null ? [] : [r.queryFailure])) };
}

export { SYSTEM_ACTOR };
