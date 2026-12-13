// 주문·대사·운영 세션 응답 본문(UI-04·UI-08). 계산은 하지 않고 모양만 바꾼다 — 금액·수량은 전부 decimal 문자열이다.
import type { CancelRow, FillRow, IntentRow, ReservationEventRow, ReservationRow, AttemptRow, BrokerOrderRow, ReportRow } from '../app/oms-ports.ts';
import type { OpsSessionView } from '../app/ops-session.ts';
import { formatInstant, type Instant } from '../domain/clock.ts';
import { Decimal } from '../domain/decimal.ts';
import type { ReconResult } from '../domain/reconciliation.ts';
import { formatAmount } from '../domain/valuation.ts';

type Json = null | boolean | string | number | Json[] | { [k: string]: Json };

const at = (ms: Instant | null): string | null => (ms === null ? null : formatInstant(ms));

/** 예약 남은 값: 매수는 통화 금액, 매도는 수량(정수 문자열). 예약이 없으면 0. */
function reservationRemaining(i: IntentRow, r: ReservationRow | undefined): string {
  if (r === undefined || r.status !== 'ACTIVE') return i.side === 'BUY' ? formatAmount(Decimal.ZERO, i.currency) : '0';
  if (r.kind === 'CASH' && r.amountRemaining !== null) return formatAmount(r.amountRemaining, i.currency);
  return (r.qtyRemaining ?? 0n).toString();
}

export function orderSummaryJson(i: IntentRow, r: ReservationRow | undefined): Json {
  return {
    intent_id: i.intentId,
    candidate_id: i.candidateId,
    approval_id: i.approvalId,
    instrument_id: i.instrumentId,
    side: i.side,
    quantity: i.quantity.toString(),
    filled_qty: i.filledQty.toString(),
    leaves_qty: (i.quantity - i.filledQty).toString(),
    status: i.status,
    status_reason: i.statusReason,
    reservation_remaining: reservationRemaining(i, r),
    currency: i.currency,
    updated_at: formatInstant(i.updatedAt),
  };
}

export interface OrderDetailParts {
  readonly intent: IntentRow;
  readonly reservation: ReservationRow | undefined;
  readonly attempt: AttemptRow | undefined;
  readonly brokerOrder: BrokerOrderRow | undefined;
  readonly fills: readonly FillRow[];
  readonly cancels: readonly CancelRow[];
  readonly reservationEvents: readonly ReservationEventRow[];
  readonly ledgerEventIds: readonly string[];
}

export function orderDetailJson(p: OrderDetailParts): Json {
  const cur = p.intent.currency;
  return {
    ...(orderSummaryJson(p.intent, p.reservation) as { [k: string]: Json }),
    attempt:
      p.attempt === undefined
        ? null
        : { attempt_id: p.attempt.attemptId, status: p.attempt.status, error_code: p.attempt.errorCode, prepared_at: formatInstant(p.attempt.preparedAt), sent_at: at(p.attempt.sentAt), resolved_at: at(p.attempt.resolvedAt) },
    broker_order:
      p.brokerOrder === undefined
        ? null
        : { broker_order_id: p.brokerOrder.brokerOrderId, broker_status: p.brokerOrder.brokerStatus, cum_filled_qty: p.brokerOrder.cumFilledQty.toString(), leaves_qty: p.brokerOrder.leavesQty.toString(), observed_at: formatInstant(p.brokerOrder.observedAt) },
    fills: p.fills.map((f) => ({
      fill_id: f.fillId,
      quantity: f.quantity.toString(),
      price: f.price.scale < 2 ? f.price.rescale(2, 'DOWN').toString() : f.price.toString(),
      fee: formatAmount(f.fee, cur),
      filled_at: formatInstant(f.filledAt),
      settle_at: at(f.settleAt),
    })),
    cancel_requests: p.cancels.map((c) => ({ cancel_id: c.cancelId, status: c.status, requested_at: formatInstant(c.requestedAt), resolved_at: at(c.resolvedAt) })),
    reservation_events: p.reservationEvents.map((e) => ({
      event_kind: e.eventKind,
      amount_delta: e.amountDelta === null ? (e.qtyDelta === null ? null : e.qtyDelta.toString()) : formatAmount(e.amountDelta, cur),
      ref_id: e.refId,
      at: formatInstant(e.at),
    })),
    ledger_event_ids: [...p.ledgerEventIds],
  };
}

export function reconciliationJson(r: ReconResult): Json {
  return {
    recon_id: r.reconId,
    account_id: r.accountId,
    status: r.status,
    final: r.final,
    broker_query_status: r.brokerQueryStatus,
    ledger_seq: r.ledgerSeq,
    reasons: r.reasons.map((x) => ({ code: x.code, message: x.message, next_action: '합성 브로커 조회가 완전한 상태에서 대사를 다시 실행하세요.', retry_after: null, detail: {} })),
    items: r.items.map((i) => ({ item_key: i.itemKey, ledger_value: i.ledgerValue, broker_value: i.brokerValue, status: i.status })),
    run_at: formatInstant(r.runAt),
  };
}

export function opsSessionJson(s: OpsSessionView, visible: ReadonlySet<string>): Json {
  return {
    environment: 'SYNTHETIC',
    status: s.status,
    reason_code: s.reasonCode,
    changed_by: s.changedBy,
    changed_at: at(s.changedAt),
    accepts_new_submissions: s.status === 'ACTIVE',
    resume_hint: s.status === 'ACTIVE' ? null : '대사가 READY가 된 뒤 인증된 owner가 `qh resume`으로만 재개합니다(웹·HTTP에는 재개가 없습니다).',
    accounts: s.accounts
      .filter((a) => visible.has(a.accountId))
      .map((a) => ({ account_id: a.accountId, reconciliation_state: a.reconciliation, open_orders: a.openOrders, unknown_orders: a.unknownOrders })),
  };
}

/** 보고 응답(계약 Report). 목록은 content 없이, 상세는 content를 담는다. 파일 경로(서버 내부 경로)는 내지 않는다. */
export function reportJson(r: ReportRow, withContent: boolean): Json {
  return {
    report_id: r.reportId,
    account_id: r.accountId,
    trading_date: r.tradingDate,
    finality: r.finality,
    recon_id: r.reconId,
    content_hash: r.contentHash,
    ...(withContent ? { content: r.content as Json } : {}),
    delivery_status: r.deliveryStatus,
    created_at: formatInstant(r.createdAt),
  };
}
