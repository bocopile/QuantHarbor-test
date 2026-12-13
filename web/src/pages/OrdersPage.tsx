import { useEffect, useMemo, useState } from 'react';
import type { ApiClient } from '../api/client';
import type { OrderStatus, OrderSummary, Reason, Reconciliation } from '../api/types';
import type { ViewStatus } from '../components/Header';
import { StateView } from '../components/StateView';
import { StatusBadge } from '../components/StatusBadge';
import { useApiResource } from '../hooks/useApiResource';
import { Row } from './CandidateDetail';
import { ReasonView } from './CandidatesPage';
import { OrderDetailView, OrderGuide, orderQuantities } from './OrderDetail';

// UI-04 주문·체결·대사 목록. 금액·수량은 서버 문자열 그대로이며 웹이 계산하지 않는다(AC-32).
// 상태를 확인하지 못한 주문(UNKNOWN)은 성공·실패로 줄이지 않고 다음 행동을 보여 준다(AC-30).

type FilterValue = 'ALL' | OrderStatus;

const STATUSES: OrderStatus[] = ['RESERVED', 'SUBMITTING', 'UNKNOWN', 'ACCEPTED', 'PARTIALLY_FILLED', 'FILLED', 'CANCEL_PENDING', 'CANCELED', 'REJECTED', 'NOT_RECEIVED'];

const STATUS_HELP: Record<OrderStatus, string> = {
  RESERVED: '예약됨(미제출)',
  SUBMITTING: '제출 중',
  UNKNOWN: '확인되지 않음',
  ACCEPTED: '브로커 접수',
  PARTIALLY_FILLED: '일부 체결',
  FILLED: '전량 체결',
  CANCEL_PENDING: '취소 요청됨(미확정)',
  CANCELED: '취소 확정',
  REJECTED: '거절됨',
  NOT_RECEIVED: '브로커 미수신',
};

function isOrderList(data: unknown): data is OrderSummary[] {
  return Array.isArray(data) && data.every((o) => typeof o === 'object' && o !== null && typeof (o as OrderSummary).intent_id === 'string' && typeof (o as OrderSummary).status === 'string');
}

function isReconList(data: unknown): data is Reconciliation[] {
  return Array.isArray(data) && data.every((r) => typeof r === 'object' && r !== null && typeof (r as Reconciliation).recon_id === 'string' && Array.isArray((r as Reconciliation).items));
}

function sortNewest<T>(items: T[], key: (t: T) => string): T[] {
  // ISO-8601 UTC 문자열은 사전순이 곧 시간순이다. 시간 값만 비교하고 금액은 건드리지 않는다.
  return [...items].sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
}

const ITEM_TEXT: Record<'MATCH' | 'MISMATCH' | 'UNKNOWN', string> = {
  MATCH: '일치',
  MISMATCH: '불일치',
  UNKNOWN: '확인되지 않음',
};

function ReconCard({ recon, latest }: { recon: Reconciliation; latest: boolean }) {
  return (
    <article className="recon" id={`recon-${recon.recon_id}`} tabIndex={-1} aria-label={`대사 ${recon.recon_id}`} data-testid="recon-card">
      <div className="entry__head">
        <h4 className="entry__title">{recon.recon_id}</h4>
        <span className="entry__badges">
          <StatusBadge value={recon.status} />
        </span>
      </div>
      <dl>
        <Row label="구분">{latest ? '가장 최근 대사' : '이전 대사'}</Row>
        <Row label="브로커 조회"><StatusBadge value={recon.broker_query_status} /></Row>
        <Row label="최종 여부">{recon.final ? '최종(READY)' : '최종 아님'}</Row>
        <Row label="원장 순번">{recon.ledger_seq}</Row>
        <Row label="실행 시각">{recon.run_at}</Row>
      </dl>
      {recon.reasons.length > 0 ? (
        <>
          <h5>이유</h5>
          <ul className="reasons">
            {recon.reasons.map((r: Reason, i) => (
              <ReasonView key={`${r.code}-${i}`} reason={r} />
            ))}
          </ul>
        </>
      ) : null}
      {recon.items.length === 0 ? (
        <p className="muted">비교한 항목이 없습니다.</p>
      ) : (
        <ul className="history">
          {recon.items.map((it) => (
            <li className="history__item" key={it.item_key} data-status={it.status}>
              <p className="history__head">
                <strong>{it.item_key}</strong> <StatusBadge value={it.status} />
              </p>
              <dl>
                <Row stack label="원장 값">{it.ledger_value ?? 'UNKNOWN'}</Row>
                <Row stack label="브로커 값">{it.broker_value ?? 'UNKNOWN'}</Row>
                <Row stack label="판정">{ITEM_TEXT[it.status] ?? '확인 필요'}</Row>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

interface OrderCardProps {
  order: OrderSummary;
  client: ApiClient;
  accountId: string;
  open: boolean;
  onToggle: (intentId: string) => void;
  latestRecon: Reconciliation | null;
}

function OrderCard({ order, client, accountId, open, onToggle, latestRecon }: OrderCardProps) {
  const detailId = `detail-${order.intent_id}`;
  return (
    <li className={open ? 'entry entry--open' : 'entry'} data-status={order.status} data-testid="order">
      <article aria-label={`주문 ${order.intent_id}`}>
        <div className="entry__head">
          <h4 className="entry__title">{order.intent_id}</h4>
          <span className="entry__badges">
            <StatusBadge value={order.status} />
          </span>
        </div>
        <p className="muted entry__meta">갱신 {order.updated_at}</p>
        <dl>
          <Row label="종목">{order.instrument_id}</Row>
          <Row label="방향">{order.side}</Row>
          {orderQuantities(order).map(([label, value]) => (
            <Row key={label} label={label}>
              {value}
            </Row>
          ))}
          <Row label="후보 ID">{order.candidate_id}</Row>
        </dl>
        <OrderGuide status={order.status} />
        {order.status_reason ? <p className="muted">서버가 알려 준 사유: {order.status_reason}</p> : null}
        <button
          type="button"
          className="button button--quiet"
          aria-expanded={open}
          aria-controls={detailId}
          aria-label={`${open ? '상세 닫기' : '상세 보기'}: ${order.intent_id}`}
          onClick={() => onToggle(order.intent_id)}
        >
          {open ? '상세 닫기' : '상세 보기'}
        </button>
        {open ? (
          <div id={detailId}>
            <OrderDetailView client={client} accountId={accountId} intentId={order.intent_id} latestRecon={latestRecon} showGuide={false} />
          </div>
        ) : null}
      </article>
    </li>
  );
}

export interface OrdersPageProps {
  client: ApiClient;
  accountId: string | null;
  /** 주소의 open=<intent_id>로 처음부터 펼칠 주문 */
  openId?: string | null;
  onView: (view: ViewStatus | null) => void;
}

export function OrdersPage({ client, accountId, openId, onView }: OrdersPageProps) {
  const ordersPath = accountId ? `/accounts/${encodeURIComponent(accountId)}/orders` : null;
  const reconPath = accountId ? `/accounts/${encodeURIComponent(accountId)}/reconciliations` : null;
  const orders = useApiResource<OrderSummary[]>(client, ordersPath, accountId);
  const recons = useApiResource<Reconciliation[]>(client, reconPath, accountId);

  const phase: ViewStatus['phase'] =
    orders.state.status === 'error' ? 'error' : orders.state.status === 'loading' ? 'loading' : 'ready';
  const asOf = orders.state.status === 'ready' ? orders.state.envelope.as_of : undefined;
  const dataState = orders.state.status === 'ready' ? orders.state.envelope.state : undefined;
  useEffect(() => {
    if (accountId === null) onView(null);
    else onView({ phase, asOf, state: dataState });
  }, [accountId, phase, asOf, dataState, onView]);

  const reload = () => {
    orders.reload();
    recons.reload();
  };
  const refreshing = (orders.state.status === 'ready' && orders.state.refreshing) || (recons.state.status === 'ready' && recons.state.refreshing);

  return (
    <section className="page" aria-labelledby="orders-title" data-region="orders-page">
      <div className="page__head">
        <h2 id="orders-title">주문·체결·대사 <span className="nav__ui">UI-04</span></h2>
        {orders.state.status === 'ready' ? (
          <button type="button" className="button button--quiet" onClick={reload} disabled={refreshing}>
            {refreshing ? '갱신 중…' : '새로고침'}
          </button>
        ) : null}
      </div>

      {accountId === null ? (
        <StateView
          kind="empty"
          region="orders-empty"
          title="표시할 계좌가 없습니다"
          reason="선택된 계좌가 없어 주문을 조회할 수 없습니다."
          nextAction="헤더의 계좌 선택에서 계좌를 고르세요. 목록이 비어 있으면 OWNER에게 열람 권한을 요청하세요."
        />
      ) : orders.state.status === 'error' ? (
        <StateView
          kind="error"
          region="orders-error"
          title={orders.state.error.title}
          reason={orders.state.error.reason}
          nextAction={orders.state.error.nextAction}
          retryAfter={null}
          onRetry={orders.state.error.kind === 'forbidden' || orders.state.error.kind === 'unauthorized' ? undefined : reload}
        />
      ) : orders.state.status !== 'ready' ? (
        <StateView
          kind="loading"
          region="orders-loading"
          title={`${accountId} 주문을 불러오는 중입니다`}
          reason="서버에서 주문 의도·체결·대사 결과를 읽고 있습니다."
          nextAction="잠시 기다려 주세요. 오래 걸리면 새로고침하세요."
        />
      ) : (
        <OrdersBody
          // 계좌가 바뀌면 필터·펼침 상태도 처음으로 돌린다.
          key={accountId}
          client={client}
          accountId={accountId}
          orders={orders.state.envelope.data}
          ordersState={orders.state.envelope.state}
          ordersReasons={orders.state.envelope.reasons ?? []}
          incomplete={orders.state.envelope.page?.complete === false}
          initialOpen={openId ?? null}
          recons={recons.state.status === 'ready' ? recons.state.envelope.data : null}
          reconsLoading={recons.state.status === 'loading'}
          reconsError={recons.state.status === 'error' ? recons.state.error : null}
          onRetryRecons={recons.reload}
        />
      )}
    </section>
  );
}

interface BodyProps {
  client: ApiClient;
  accountId: string;
  orders: unknown;
  ordersState: string;
  ordersReasons: Reason[];
  incomplete: boolean;
  initialOpen: string | null;
  recons: unknown;
  reconsLoading: boolean;
  reconsError: { title: string; reason: string; nextAction: string } | null;
  onRetryRecons: () => void;
}

function OrdersBody({ client, accountId, orders, ordersState, ordersReasons, incomplete, initialOpen, recons, reconsLoading, reconsError, onRetryRecons }: BodyProps) {
  const [filter, setFilter] = useState<FilterValue>('ALL');
  const [openId, setOpenId] = useState<string | null>(initialOpen);

  const orderList = useMemo(() => (isOrderList(orders) ? orders : null), [orders]);
  const reconList = useMemo(() => (recons === null ? [] : isReconList(recons) ? sortNewest(recons, (r) => r.run_at) : null), [recons]);
  const shown = useMemo(() => (orderList ? sortNewest(orderList.filter((o) => filter === 'ALL' || o.status === filter), (o) => o.updated_at) : []), [orderList, filter]);

  if (orderList === null || reconList === null) {
    return (
      <StateView
        kind="error"
        region="orders-error"
        title="서버 응답을 해석할 수 없습니다"
        reason="주문 또는 대사 목록이 계약과 다른 모양이라 값을 화면에 쓰지 않았습니다."
        nextAction="새로고침하고, 같으면 API와 웹의 계약 버전이 맞는지 확인하세요."
        retryAfter={null}
      />
    );
  }

  const latestRecon = reconList[0] ?? null;
  const notice =
    ordersState === 'STALE' || ordersState === 'PARTIAL' || ordersState === 'FAILED' || ordersState === 'BLOCKED' ? (
      <StateView
        kind={ordersState === 'STALE' ? 'stale' : ordersState === 'FAILED' || ordersState === 'BLOCKED' ? 'error' : 'unknown'}
        region="orders-notice"
        title={`서버가 이 응답을 ${ordersState} 상태로 표시했습니다`}
        reason={ordersReasons[0]?.message ?? '일부 값이 확정되지 않았습니다.'}
        nextAction={ordersReasons[0]?.next_action ?? '새로고침해 최신 값을 다시 읽으세요.'}
        retryAfter={ordersReasons[0]?.retry_after ?? null}
      />
    ) : null;

  // 주소로 열라고 한 주문이 목록(이 페이지)에 없으면 상세만 따로 보여 준다.
  const linkedOutsideList = openId !== null && !orderList.some((o) => o.intent_id === openId);
  const toggle = (id: string) => setOpenId((cur) => (cur === id ? null : id));

  return (
    <>
      {notice}

      <div className="controls" data-region="orders-controls">
        <div className="field">
          <label htmlFor="order-filter">상태 필터</label>
          <select id="order-filter" value={filter} onChange={(e) => setFilter(e.target.value as FilterValue)}>
            <option value="ALL">전체</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s} — {STATUS_HELP[s]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {linkedOutsideList && openId ? (
        <section className="detail__block" aria-label={`연결된 주문 ${openId}`} data-region="orders-linked">
          <h3>연결된 주문 {openId}</h3>
          <p className="muted">이 주문은 아래 목록에 없어서(목록의 첫 페이지 밖일 수 있습니다) 상세만 따로 보여 줍니다.</p>
          <OrderDetailView client={client} accountId={accountId} intentId={openId} latestRecon={latestRecon} />
        </section>
      ) : null}

      {orderList.length === 0 ? (
        <StateView
          kind="empty"
          region="orders-empty"
          title="주문 없음"
          reason="이 계좌에는 아직 승인된 후보로 만든 주문 의도가 없습니다."
          nextAction="후보·승인 화면(UI-03)에서 후보를 확인하고, OWNER가 보호 CLI(qh approve)로 승인하면 주문이 생깁니다."
        />
      ) : shown.length === 0 ? (
        <StateView
          kind="empty"
          region="orders-empty-filter"
          title={`${filter} 상태의 주문이 없습니다`}
          reason={`현재 불러온 ${orderList.length}건 중 이 상태인 주문이 없습니다.`}
          nextAction="상태 필터를 '전체'로 바꾸면 모든 주문이 보입니다."
        />
      ) : (
        <ul className="entries" data-region="orders-list" aria-label={`주문 ${shown.length}건`}>
          {shown.map((o) => (
            <OrderCard key={o.intent_id} order={o} client={client} accountId={accountId} open={o.intent_id === openId} onToggle={toggle} latestRecon={latestRecon} />
          ))}
        </ul>
      )}

      {incomplete ? (
        <p className="muted" role="status">
          서버가 주문 목록을 일부만 보냈습니다(마지막 페이지가 아님). 오래된 주문은 이 화면에 아직 나오지 않습니다.
        </p>
      ) : null}

      <section className="recon-section" aria-labelledby="recon-title" data-region="orders-reconciliation">
        <h3 id="recon-title">대사 결과</h3>
        {reconsLoading ? (
          <StateView kind="loading" region="orders-recon-loading" title="대사 결과를 불러오는 중입니다" reason="서버에서 대사 실행 이력을 읽고 있습니다." nextAction="잠시 기다려 주세요." />
        ) : reconsError ? (
          <StateView
            kind="error"
            region="orders-recon-error"
            title="대사 결과를 불러오지 못했습니다"
            reason={`${reconsError.title}. ${reconsError.reason} 위 주문 목록은 그대로 볼 수 있지만 대사 결과는 비어 있습니다.`}
            nextAction={reconsError.nextAction}
            retryAfter={null}
            onRetry={onRetryRecons}
            retryLabel="대사 다시 불러오기"
          />
        ) : reconList.length === 0 ? (
          <StateView
            kind="empty"
            region="orders-recon-empty"
            title="대사 기록 없음"
            reason="이 계좌는 아직 대사를 실행한 적이 없어 원장과 브로커의 일치 여부를 알 수 없습니다."
            nextAction="OWNER가 보호 CLI에서 qh reconcile을 실행하세요."
          />
        ) : (
          <div className="recons">
            {reconList.map((r, i) => (
              <ReconCard key={r.recon_id} recon={r} latest={i === 0} />
            ))}
          </div>
        )}
      </section>
    </>
  );
}
