import type { ReactNode } from 'react';
import { ApiError, type ApiClient } from '../api/client';
import type { CancelRequest, OrderDetail, OrderStatus, OrderSummary, Reconciliation, ReservationEvent } from '../api/types';
import { StateView } from '../components/StateView';
import { StatusBadge } from '../components/StatusBadge';
import { useApiResource } from '../hooks/useApiResource';
import { hashFor } from '../hooks/useHashRoute';
import { Row } from './CandidateDetail';

// UI-04 주문 상세. 서버가 준 값을 그대로 보여 주고 계산하지 않는다(AC-32).
// 상태를 확인하지 못한 주문(UNKNOWN)을 체결·미체결로 줄이지 않는다(AC-30).

interface Guide {
  meaning: string;
  next: string;
}

/** 주문 상태마다 무슨 뜻인지와 사용자가 할 일. UNKNOWN 문구에는 확정을 암시하는 낱말을 쓰지 않는다. */
export const ORDER_GUIDE: Record<OrderStatus, Guide> = {
  RESERVED: {
    meaning: '현금이나 수량만 예약되었고 아직 브로커에 보내지 않았습니다.',
    next: '제출 대기 — 새로고침해 상태가 바뀌는지 보세요.',
  },
  SUBMITTING: {
    meaning: '브로커로 보내는 중이라 결과를 아직 모릅니다.',
    next: '잠시 기다린 뒤 새로고침하세요. 오래 이어지면 UNKNOWN으로 바뀌고 대사를 기다리게 됩니다.',
  },
  UNKNOWN: {
    meaning: '브로커가 이 주문을 받았는지, 체결했는지 아직 확인되지 않았습니다. 이 화면은 어느 쪽으로도 단정하지 않습니다.',
    next: '조회·대사 대기 — 브로커 조회와 대사가 끝날 때까지 기다리세요. OWNER는 보호 CLI에서 qh reconcile로 대사를 실행할 수 있습니다.',
  },
  ACCEPTED: {
    meaning: '브로커가 주문을 접수했고 아직 체결된 수량이 없습니다.',
    next: '체결 대기 — 새로고침해 체결량이 늘어나는지 보세요.',
  },
  PARTIALLY_FILLED: {
    meaning: '일부만 체결되었고 남은 수량(잔량)이 있습니다.',
    next: '잔량 체결 대기 — 체결량과 잔량을 확인하세요. 남은 수량은 아직 예약되어 있을 수 있습니다.',
  },
  FILLED: {
    meaning: '주문 수량이 모두 체결되었습니다.',
    next: '결제·대사 확인 — 아래 대사 결과가 일치인지 확인하세요.',
  },
  CANCEL_PENDING: {
    meaning: '취소를 요청했을 뿐 아직 확정되지 않았습니다. 그사이 더 체결될 수 있습니다.',
    next: '취소 확인 대기 — 취소가 확정되기 전까지 예약이 남아 있습니다. 새로고침해 결과를 확인하세요.',
  },
  CANCELED: {
    meaning: '취소가 확정되었습니다. 남은 수량은 더 이상 체결되지 않습니다.',
    next: '조치 필요 없음 — 이미 체결된 수량이 있으면 체결 내역과 대사 결과를 확인하세요.',
  },
  REJECTED: {
    meaning: '브로커가 주문을 받아들이지 않았습니다.',
    next: '아래 이유를 확인하고, 필요하면 새 후보를 만들어 다시 승인받아야 합니다.',
  },
  NOT_RECEIVED: {
    meaning: '브로커가 이 주문을 받지 않은 것이 확인되었습니다.',
    next: '아래 이유를 확인하고, 필요하면 새 후보를 만들어 다시 승인받아야 합니다.',
  },
};

export function OrderGuide({ status }: { status: OrderStatus }) {
  const guide = ORDER_GUIDE[status];
  if (!guide) {
    return (
      <p className="muted" data-testid="order-guide">
        알 수 없는 주문 상태입니다. 다음 행동: 새로고침하고, 같으면 API와 웹의 계약 버전이 맞는지 확인하세요.
      </p>
    );
  }
  return (
    <dl className="guide" data-testid="order-guide">
      <Row stack label="뜻">{guide.meaning}</Row>
      <Row stack label="다음 행동">{guide.next}</Row>
    </dl>
  );
}

const CANCEL_TEXT: Record<CancelRequest['status'], string> = {
  REQUESTED: '취소 요청됨 — 아직 확정되지 않았습니다',
  CONFIRMED: '취소 완료 — 취소가 확정되었습니다',
  REJECTED: '취소 거절 — 취소되지 않았습니다',
  UNKNOWN: '취소 결과 미확인 — 취소되었다고 단정하지 않습니다',
};

const RESERVATION_TEXT: Record<ReservationEvent['event_kind'], string> = {
  RESERVE: '예약',
  CONSUME_FILL: '체결로 소비',
  RELEASE: '해제',
};

function isDetail(data: unknown): data is OrderDetail {
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Partial<OrderDetail>;
  return (
    typeof d.intent_id === 'string' &&
    typeof d.status === 'string' &&
    typeof d.attempt === 'object' &&
    d.attempt !== null &&
    Array.isArray(d.fills) &&
    Array.isArray(d.cancel_requests) &&
    Array.isArray(d.reservation_events) &&
    Array.isArray(d.ledger_event_ids)
  );
}

/** 같은 화면 안의 항목으로 이동(키보드 가능). 주소(해시)는 건드리지 않는다. */
function jumpTo(elementId: string): void {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.scrollIntoView?.({ block: 'nearest' });
  el.focus();
}

function JumpButton({ target, children, label }: { target: string; children: ReactNode; label: string }) {
  return (
    <button type="button" className="linklike" aria-label={label} onClick={() => jumpTo(target)}>
      {children}
    </button>
  );
}

export function orderQuantities(o: OrderSummary): Array<[string, string]> {
  return [
    ['주문 수량', o.quantity],
    ['체결량', o.filled_qty],
    ['잔량', o.leaves_qty],
    ['남은 예약', `${o.reservation_remaining} ${o.currency}`],
  ];
}

export interface OrderDetailViewProps {
  client: ApiClient;
  accountId: string;
  intentId: string;
  /** 계좌의 가장 최근 대사 실행(없으면 null). ID 사슬의 마지막 칸에 쓴다. */
  latestRecon: Reconciliation | null;
  /** 목록 카드가 이미 상태 안내를 보여 주면 false로 둬 같은 문구를 두 번 쓰지 않는다. */
  showGuide?: boolean;
}

export function OrderDetailView({ client, accountId, intentId, latestRecon, showGuide = true }: OrderDetailViewProps) {
  const path = `/accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(intentId)}`;
  const { state, reload } = useApiResource<OrderDetail>(client, path, accountId);

  if (state.status === 'loading') {
    return (
      <StateView
        kind="loading"
        region="order-detail-loading"
        title={`${intentId} 주문 상세를 불러오는 중입니다`}
        reason="서버에서 주문 시도·체결·취소·예약 이력을 읽고 있습니다."
        nextAction="잠시 기다려 주세요. 오래 걸리면 상세를 닫았다가 다시 여세요."
      />
    );
  }
  if (state.status === 'error') {
    return (
      <StateView
        kind="error"
        region="order-detail-error"
        title={state.error.title}
        reason={state.error.reason}
        nextAction={state.error.nextAction}
        onRetry={state.error.kind === 'forbidden' || state.error.kind === 'unauthorized' ? undefined : reload}
      />
    );
  }
  const d = state.envelope.data;
  if (!isDetail(d)) {
    const e = new ApiError('protocol');
    return <StateView kind="error" region="order-detail-error" title={e.title} reason={e.reason} nextAction={e.nextAction} onRetry={reload} />;
  }

  const base = `ord-${d.intent_id}`;
  const candidateHref = hashFor({ page: 'candidates', account: accountId, open: d.candidate_id });

  return (
    <div className="detail" data-region="order-detail" role="group" aria-label={`주문 ${d.intent_id} 상세`}>
      <section className="detail__block" aria-labelledby={`${base}-chain`} data-region="order-id-chain">
        <h4 id={`${base}-chain`}>ID 연결</h4>
        <p className="muted">후보 → 승인 → 주문 의도 → 시도 → 브로커 주문 → 체결 → 원장 → 대사 순서입니다. ID를 누르면 해당 항목으로 이동합니다.</p>
        <ol className="chain">
          <li>
            <span className="chain__label">후보</span>
            <a href={candidateHref} aria-label={`후보 ${d.candidate_id} 상세로 이동`}>
              {d.candidate_id}
            </a>
          </li>
          <li>
            <span className="chain__label">승인</span>
            <a href={candidateHref} aria-label={`승인 ${d.approval_id}의 후보 상세로 이동`}>
              {d.approval_id}
            </a>
          </li>
          <li>
            <span className="chain__label">주문 의도</span>
            <span>{d.intent_id}</span>
          </li>
          <li>
            <span className="chain__label">시도</span>
            <JumpButton target={`${base}-attempt`} label={`시도 ${d.attempt.attempt_id} 항목으로 이동`}>
              {d.attempt.attempt_id}
            </JumpButton>
          </li>
          <li>
            <span className="chain__label">브로커 주문</span>
            {d.broker_order ? (
              <JumpButton target={`${base}-broker`} label={`브로커 주문 ${d.broker_order.broker_order_id} 항목으로 이동`}>
                {d.broker_order.broker_order_id}
              </JumpButton>
            ) : (
              <span>아직 없음</span>
            )}
          </li>
          <li>
            <span className="chain__label">체결</span>
            {d.fills.length === 0 ? (
              <span>아직 없음</span>
            ) : (
              <span className="chain__ids">
                {d.fills.map((f) => (
                  <JumpButton key={f.fill_id} target={`${base}-fill-${f.fill_id}`} label={`체결 ${f.fill_id} 항목으로 이동`}>
                    {f.fill_id}
                  </JumpButton>
                ))}
              </span>
            )}
          </li>
          <li>
            <span className="chain__label">원장 사건</span>
            {d.ledger_event_ids.length === 0 ? (
              <span>아직 없음</span>
            ) : (
              <span className="chain__ids">
                {d.ledger_event_ids.map((id) => (
                  <JumpButton key={id} target={`${base}-ledger-${id}`} label={`원장 사건 ${id} 항목으로 이동`}>
                    {id}
                  </JumpButton>
                ))}
              </span>
            )}
          </li>
          <li>
            <span className="chain__label">대사(계좌 최신)</span>
            {latestRecon ? (
              <JumpButton target={`recon-${latestRecon.recon_id}`} label={`대사 ${latestRecon.recon_id} 항목으로 이동`}>
                {latestRecon.recon_id}
              </JumpButton>
            ) : (
              <span>대사 기록 없음</span>
            )}
          </li>
        </ol>
      </section>

      <section className="detail__block" aria-labelledby={`${base}-state`} data-region="order-state">
        <h4 id={`${base}-state`}>상태와 수량</h4>
        <p>
          <StatusBadge value={d.status} />
        </p>
        {showGuide ? <OrderGuide status={d.status} /> : null}
        {showGuide && d.status_reason ? (
          <dl>
            <Row stack label="서버가 알려 준 사유">{d.status_reason}</Row>
          </dl>
        ) : null}
        <dl>
          {orderQuantities(d).map(([label, value]) => (
            <Row key={label} label={label}>
              {value}
            </Row>
          ))}
          <Row label="종목">{d.instrument_id}</Row>
          <Row label="방향">{d.side}</Row>
          <Row label="갱신 시각">{d.updated_at}</Row>
        </dl>
      </section>

      <section className="detail__block" id={`${base}-attempt`} tabIndex={-1} aria-labelledby={`${base}-attempt-h`}>
        <h4 id={`${base}-attempt-h`}>시도</h4>
        <dl>
          <Row label="시도 ID">{d.attempt.attempt_id}</Row>
          <Row label="시도 상태"><StatusBadge value={d.attempt.status} /></Row>
          <Row label="오류 코드">{d.attempt.error_code ? <code>{d.attempt.error_code}</code> : '없음'}</Row>
          <Row label="준비 시각">{d.attempt.prepared_at}</Row>
          <Row label="전송 시각">{d.attempt.sent_at ?? '아직 보내지 않음'}</Row>
          <Row label="결과 확인 시각">{d.attempt.resolved_at ?? '아직 확인되지 않음'}</Row>
        </dl>
      </section>

      <section className="detail__block" id={`${base}-broker`} tabIndex={-1} aria-labelledby={`${base}-broker-h`}>
        <h4 id={`${base}-broker-h`}>브로커 주문</h4>
        {d.broker_order ? (
          <dl>
            <Row label="브로커 주문 ID">{d.broker_order.broker_order_id}</Row>
            <Row label="브로커 상태">{d.broker_order.broker_status}</Row>
            <Row label="누적 체결량">{d.broker_order.cum_filled_qty}</Row>
            <Row label="브로커 잔량">{d.broker_order.leaves_qty}</Row>
            <Row label="관찰 시각">{d.broker_order.observed_at}</Row>
          </dl>
        ) : (
          <p className="muted">브로커 주문이 아직 확인되지 않았습니다. 다음 행동: 조회·대사가 끝난 뒤 새로고침하세요.</p>
        )}
      </section>

      <section className="detail__block" aria-labelledby={`${base}-fills-h`} data-region="order-fills">
        <h4 id={`${base}-fills-h`}>체결 내역</h4>
        {d.fills.length === 0 ? (
          <p className="muted">체결 내역이 없습니다. 아직 체결된 수량이 없거나 확인되지 않았습니다. 다음 행동: 상태 안내를 따르세요.</p>
        ) : (
          <ul className="history">
            {d.fills.map((f) => (
              <li className="history__item" key={f.fill_id} id={`${base}-fill-${f.fill_id}`} tabIndex={-1} data-testid="fill-item">
                <p className="history__head">
                  <strong>{f.fill_id}</strong>
                </p>
                <dl>
                  <Row stack label="체결 수량">{f.quantity}</Row>
                  <Row stack label="체결 가격">{f.price} {d.currency}</Row>
                  <Row stack label="비용">{f.fee} {d.currency}</Row>
                  <Row stack label="체결 시각">{f.filled_at}</Row>
                  <Row stack label="결제 예정">{f.settle_at ?? '없음'}</Row>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="detail__block" aria-labelledby={`${base}-cancel-h`} data-region="order-cancels">
        <h4 id={`${base}-cancel-h`}>취소 요청</h4>
        {d.cancel_requests.length === 0 ? (
          <p className="muted">취소를 요청한 기록이 없습니다.</p>
        ) : (
          <ul className="history">
            {d.cancel_requests.map((c) => (
              <li className="history__item" key={c.cancel_id} data-testid="cancel-item">
                <p className="history__head">
                  <strong>{c.cancel_id}</strong> <StatusBadge value={c.status} />
                </p>
                <p>{CANCEL_TEXT[c.status] ?? '취소 상태를 알 수 없습니다'}</p>
                <dl>
                  <Row stack label="요청 시각">{c.requested_at}</Row>
                  <Row stack label="결과 확인 시각">{c.resolved_at ?? '아직 확인되지 않음'}</Row>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="detail__block" aria-labelledby={`${base}-resv-h`} data-region="order-reservations">
        <h4 id={`${base}-resv-h`}>예약 이력</h4>
        {d.reservation_events.length === 0 ? (
          <p className="muted">예약 이력이 없습니다.</p>
        ) : (
          <ul className="history">
            {d.reservation_events.map((r, i) => (
              <li className="history__item" key={`${r.ref_id}-${r.event_kind}-${i}`}>
                <p className="history__head">
                  <strong>{RESERVATION_TEXT[r.event_kind] ?? r.event_kind}</strong>
                </p>
                <dl>
                  <Row stack label="금액 변화">{r.amount_delta === null ? 'UNKNOWN' : `${r.amount_delta} ${d.currency}`}</Row>
                  <Row stack label="근거 ID">{r.ref_id}</Row>
                  <Row stack label="시각">{r.at}</Row>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="detail__block" aria-labelledby={`${base}-ledger-h`} data-region="order-ledger">
        <h4 id={`${base}-ledger-h`}>연결된 원장 사건</h4>
        {d.ledger_event_ids.length === 0 ? (
          <p className="muted">연결된 원장 사건이 없습니다. 체결·결제가 기록되면 여기에 나타납니다.</p>
        ) : (
          <ul className="history">
            {d.ledger_event_ids.map((id) => (
              <li className="history__item" key={id} id={`${base}-ledger-${id}`} tabIndex={-1}>
                <strong>{id}</strong>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
