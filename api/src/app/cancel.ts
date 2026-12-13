// 취소 요청(FR-19, AC-21, F02). 요청하면 CANCEL_PENDING이 되고 예약은 그대로다. 브로커가 취소를 확인(syncIntent)해야 CANCELED가 되고 잔여 예약이 풀린다.
// 취소 요청 뒤 도착한 늦은 체결은 적법하게 반영된다. UNKNOWN 주문은 접수 여부를 모르므로 먼저 조회로 풀어야 한다.
import { cancelBlockCode, checkOrderTransition } from '../domain/order-state.ts';
import { auditInput, auditRejection, newId, reject, type ExecDeps } from './exec-common.ts';
import { BrokerFault } from './oms-ports.ts';
import type { OwnerAuth } from './approval-service.ts';

export interface CancelResult {
  readonly intentId: string;
  readonly cancelId: string;
  readonly status: 'CANCEL_PENDING' | 'ACCEPTED' | 'PARTIALLY_FILLED';
  readonly brokerAck: 'PENDING' | 'REJECTED' | 'UNKNOWN';
}

export function cancelIntent(deps: ExecDeps, auth: OwnerAuth, input: { accountId: string; intentId: string }): Promise<CancelResult> {
  return auditRejection(deps, auth, 'cancel', input.accountId, 'order_intent', input.intentId, async () => {
    const cancelId = newId('CXL');
    // TX1: 상태 검사 + CANCEL_PENDING + 요청 기록 + outbox (예약은 건드리지 않는다)
    const prior = await deps.oms.transact(async (tx) => {
      if ((await tx.lockAccount(input.accountId)) === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: input.accountId });
      const intent = await tx.intent(input.intentId);
      if (intent === undefined || intent.accountId !== input.accountId) throw reject('NOT_FOUND', 'order intent not found', { intent_id: input.intentId });
      const block = cancelBlockCode(intent.status);
      if (block !== null) {
        const t = checkOrderTransition(intent.status, 'CANCEL_PENDING');
        // 종결된 주문(FILLED 등)에서의 취소는 정의되지 않은 전이다.
        throw reject(block === 'CANCEL_NOT_ALLOWED' && !t.ok && ['FILLED', 'CANCELED', 'REJECTED', 'NOT_RECEIVED'].includes(intent.status) ? 'INVALID_TRANSITION' : block, `order is ${intent.status}`, { status: intent.status });
      }
      if ((await tx.cancels(input.intentId)).some((c) => c.status === 'REQUESTED' || c.status === 'UNKNOWN')) throw reject('CANCEL_NOT_ALLOWED', 'a cancel request is already open');
      const now = deps.clock.now();
      await tx.insertCancel({ cancelId, intentId: input.intentId, requestedBy: auth.principalId, requestedAt: now, status: 'REQUESTED', resolvedAt: null });
      await tx.updateIntent(input.intentId, { status: 'CANCEL_PENDING', updatedAt: now });
      await tx.insertOutbox({ outboxId: newId('OUT'), kind: 'CANCEL_ORDER', refId: cancelId, payload: { intent_id: input.intentId }, status: 'PENDING', createdAt: now, updatedAt: now });
      await tx.audit(auditInput(deps, auth, 'cancel', input.accountId, 'order_intent', input.intentId, 'ALLOWED', null, { cancel_id: cancelId }));
      return intent.status;
    });

    // 커밋 뒤 브로커에 요청한다(단일 egress).
    let ack: CancelResult['brokerAck'];
    try {
      const r = await deps.broker.cancel(input.intentId, input.accountId);
      ack = r.kind === 'PENDING' ? 'PENDING' : 'REJECTED';
    } catch (e) {
      if (!(e instanceof BrokerFault)) throw e;
      ack = 'UNKNOWN'; // 요청이 도달했는지 모른다 — 요청은 열어 두고 조회로 확인한다
    }
    if (ack === 'REJECTED') {
      // 브로커가 취소를 거절했다(이미 체결 등). 요청을 닫고 이전 상태로 돌아간다. 체결 사실은 지우지 않는다.
      await deps.oms.transact(async (tx) => {
        const now = deps.clock.now();
        const cur = await tx.intent(input.intentId);
        await tx.updateCancel(cancelId, { status: 'REJECTED', resolvedAt: now });
        if (cur?.status === 'CANCEL_PENDING') await tx.updateIntent(input.intentId, { status: cur.filledQty > 0n ? 'PARTIALLY_FILLED' : 'ACCEPTED', updatedAt: now });
      });
    } else if (ack === 'UNKNOWN') {
      await deps.oms.transact((tx) => tx.updateCancel(cancelId, { status: 'UNKNOWN', resolvedAt: null }));
    }
    const final = await deps.oms.read((tx) => tx.intent(input.intentId));
    void prior;
    return { intentId: input.intentId, cancelId, status: (final?.status ?? 'CANCEL_PENDING') as CancelResult['status'], brokerAck: ack };
  });
}
