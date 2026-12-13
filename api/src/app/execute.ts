// 승인된 후보 실행(FR-16~18·20, AC-18·19·20, ADR-13).
//  TX1: 계좌 행 잠금 → 재검사(guard) → 승인 CONSUMED(조건부) · 후보 CONSUMED · 예약 · order_intent · attempt · outbox · 감사 — 한 번에 커밋. 중간 실패면 부분 반영 0.
//  커밋 뒤: 합성 브로커 제출을 의도당 정확히 1회(단일 egress). 응답이 유실·timeout이면 UNKNOWN으로 두고 재전송하지 않는다.
//  TX2: ACCEPTED / REJECTED / UNKNOWN을 기록한다. TX2 전에 프로세스가 죽으면 SUBMITTING이 남고, 다음 시작 때 UNKNOWN이 된다(recoverInterrupted).
import { checkOrderTransition, type OrderStatus } from '../domain/order-state.ts';
import { Decimal } from '../domain/decimal.ts';
import { auditInput, auditRejection, intentIdOf, newId, reject, type ExecDeps } from './exec-common.ts';
import { BrokerFault, type IntentRow, type OmsTx, type ReservationRow, type SubmitRequest } from './oms-ports.ts';
import type { OwnerAuth } from './approval-service.ts';
import { runGuard } from './guard.ts';

export interface ExecuteResult {
  readonly intentId: string;
  readonly approvalId: string;
  readonly status: OrderStatus;
  /** 브로커 응답 상태: ACCEPTED | REJECTED | UNKNOWN. */
  readonly brokerOutcome: 'ACCEPTED' | 'REJECTED' | 'UNKNOWN';
  readonly reasonCode: string | null;
}

const FAULT_CODE = { TIMEOUT: 'BROKER_TIMEOUT', LOST_RESPONSE: 'BROKER_TIMEOUT', RATE_LIMIT: 'BROKER_RATE_LIMITED', AUTH_ERROR: 'BROKER_AUTH_ERROR' } as const;

export function executeApproval(deps: ExecDeps, auth: OwnerAuth, input: { accountId: string; approvalId: string }): Promise<ExecuteResult> {
  return auditRejection(deps, auth, 'execute', input.accountId, 'approval', input.approvalId, async () => {
    const req = await deps.oms.transact((tx) => prepare(deps, auth, tx, input));
    return submitAndRecord(deps, auth, req);
  });
}

async function prepare(deps: ExecDeps, auth: OwnerAuth, tx: OmsTx, input: { accountId: string; approvalId: string }): Promise<SubmitRequest> {
  const lock = await tx.lockAccount(input.accountId);
  if (lock === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: input.accountId });
  const approval = await tx.approval(input.approvalId);
  if (approval === undefined) throw reject('APPROVAL_NOT_FOUND', 'approval not found');
  if (approval.accountId !== input.accountId) throw reject('ACCOUNT_MISMATCH', 'the approval belongs to another account');
  const { record } = await runGuard(deps, tx, approval, lock.authorityGeneration);
  const c = record.candidate;
  const now = deps.clock.now();

  // 승인 소비는 조건부 갱신이다. 같은 승인을 동시에 소비하려는 쪽은 하나만 true를 받는다.
  if (!(await tx.setApprovalStatus(approval.approvalId, ['APPROVED'], 'CONSUMED', null, now))) throw reject('APPROVAL_ALREADY_CONSUMED', 'approval was consumed concurrently');
  if (!(await tx.setCandidateStatus(c.candidateId, ['ACTIVE'], 'CONSUMED', 'CANDIDATE_CONSUMED', now))) throw reject('CANDIDATE_CONSUMED', 'candidate was consumed concurrently');

  const intentId = intentIdOf(approval.approvalId);
  const t = checkOrderTransition('RESERVED', 'SUBMITTING');
  if (!t.ok) throw reject(t.code, 'cannot start submitting');
  const intent: IntentRow = {
    intentId,
    clientOrderId: intentId,
    approvalId: approval.approvalId,
    candidateId: c.candidateId,
    accountId: c.accountId,
    instrumentId: c.instrumentId,
    side: c.side,
    quantity: c.quantity,
    limitPrice: c.limitPrice,
    feeCap: c.feeCap,
    currency: c.currency,
    status: 'SUBMITTING',
    filledQty: 0n,
    statusReason: null,
    createdAt: now,
    updatedAt: now,
  };
  await tx.insertIntent(intent);

  const reservation: ReservationRow =
    c.side === 'BUY'
      ? {
          reservationId: newId('RSV'),
          intentId,
          accountId: c.accountId,
          kind: 'CASH',
          currency: c.currency,
          amountInitial: c.reservationAmount ?? c.limitPrice.mul(Decimal.of(c.quantity, 0)).add(c.feeCap),
          amountRemaining: c.reservationAmount ?? c.limitPrice.mul(Decimal.of(c.quantity, 0)).add(c.feeCap),
          instrumentId: null,
          qtyInitial: null,
          qtyRemaining: null,
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        }
      : {
          reservationId: newId('RSV'),
          intentId,
          accountId: c.accountId,
          kind: 'POSITION',
          currency: null,
          amountInitial: null,
          amountRemaining: null,
          instrumentId: c.instrumentId,
          qtyInitial: c.quantity,
          qtyRemaining: c.quantity,
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        };
  await tx.insertReservation(reservation);
  await tx.addReservationEvent(intentId, { eventKind: 'RESERVE', amountDelta: reservation.amountInitial, qtyDelta: reservation.qtyInitial, refId: intentId, reasonCode: null, at: now });
  await tx.insertAttempt({ attemptId: newId('ATT'), intentId, status: 'SUBMITTING', brokerOrderId: null, errorCode: null, preparedAt: now, sentAt: null, resolvedAt: null });
  await tx.insertOutbox({ outboxId: newId('OUT'), kind: 'SUBMIT_ORDER', refId: intentId, payload: { intent_id: intentId, account_id: c.accountId }, status: 'PENDING', createdAt: now, updatedAt: now });
  await tx.audit(auditInput(deps, auth, 'execute', c.accountId, 'order_intent', intentId, 'ALLOWED', null, { approval_id: approval.approvalId, candidate_id: c.candidateId }));

  return { clientOrderId: intentId, accountId: c.accountId, instrumentId: c.instrumentId, side: c.side, quantity: c.quantity, limitPrice: c.limitPrice, currency: c.currency };
}

async function submitAndRecord(deps: ExecDeps, auth: OwnerAuth, req: SubmitRequest): Promise<ExecuteResult> {
  const intentId = req.clientOrderId;
  const approvalId = `APR-${intentId.replace(/^INT-/, '')}`;
  let outcome: ExecuteResult['brokerOutcome'];
  let brokerOrderId: string | null = null;
  let reasonCode: string | null = null;
  try {
    const r = await deps.broker.submit(req); // 커밋 뒤, 트랜잭션 밖, 의도당 1회
    if (r.kind === 'ACCEPTED') {
      outcome = 'ACCEPTED';
      brokerOrderId = r.brokerOrderId;
    } else {
      outcome = 'REJECTED';
      reasonCode = 'BROKER_REJECTED';
    }
  } catch (e) {
    if (!(e instanceof BrokerFault)) throw e;
    outcome = 'UNKNOWN';
    reasonCode = FAULT_CODE[e.kind];
  }

  await deps.oms.transact(async (tx) => {
    const now = deps.clock.now();
    const cur = await tx.intent(intentId);
    if (cur === undefined || cur.status !== 'SUBMITTING') return; // 이미 다른 경로(복구)가 처리했다
    const to: OrderStatus = outcome === 'ACCEPTED' ? 'ACCEPTED' : outcome === 'REJECTED' ? 'REJECTED' : 'UNKNOWN';
    const t = checkOrderTransition('SUBMITTING', to);
    if (!t.ok) throw reject(t.code, 'invalid transition after submit');
    await tx.updateIntent(intentId, { status: to, statusReason: reasonCode, updatedAt: now });
    await tx.updateAttempt(intentId, {
      status: outcome === 'ACCEPTED' ? 'ACCEPTED' : outcome === 'REJECTED' ? 'REJECTED' : 'UNKNOWN',
      brokerOrderId,
      errorCode: reasonCode,
      sentAt: now,
      resolvedAt: outcome === 'UNKNOWN' ? null : now,
    });
    if (outcome === 'ACCEPTED' && brokerOrderId !== null) {
      await tx.upsertBrokerOrder({ brokerOrderId, intentId, brokerStatus: 'ACCEPTED', cumFilledQty: 0n, leavesQty: req.quantity, lastBrokerSeq: 0, observedAt: now });
    }
    if (outcome === 'REJECTED') {
      const r = await tx.reservation(intentId);
      if (r !== undefined && r.status === 'ACTIVE') {
        await tx.updateReservation(intentId, { amountRemaining: r.amountRemaining === null ? null : Decimal.ZERO, qtyRemaining: r.qtyRemaining === null ? null : 0n, status: 'RELEASED', updatedAt: now });
        await tx.addReservationEvent(intentId, { eventKind: 'RELEASE', amountDelta: r.amountRemaining === null ? null : r.amountRemaining.neg(), qtyDelta: r.qtyRemaining === null ? null : -r.qtyRemaining, refId: intentId, reasonCode, at: now });
      }
    }
    await tx.audit(auditInput(deps, auth, 'submit', req.accountId, 'order_intent', intentId, outcome === 'REJECTED' ? 'REJECTED' : 'INFO', reasonCode, { broker_outcome: outcome }));
  });

  const final = await deps.oms.read((tx) => tx.intent(intentId));
  return { intentId, approvalId, status: final?.status ?? 'UNKNOWN', brokerOutcome: outcome, reasonCode };
}
