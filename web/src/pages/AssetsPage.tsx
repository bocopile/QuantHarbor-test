import { useEffect, type ReactNode } from 'react';
import { ApiError, type ApiClient } from '../api/client';
import type { Assets, CashBalance, Envelope, MaybeMoney, Position, QuoteStatus, Reason, Sleeve } from '../api/types';
import type { ViewStatus } from '../components/Header';
import { StateView } from '../components/StateView';
import { StatusBadge } from '../components/StatusBadge';
import { useApiResource } from '../hooks/useApiResource';

// UI-01 자산·현금·위험. 모든 금액·수량·비중은 서버가 준 문자열을 그대로 보여 준다(계산·반올림·형식 변환 없음).

export const FX_UNKNOWN_TEXT = 'UNKNOWN — 검증된 환율 없음';

function isAssets(data: unknown): data is Assets {
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Partial<Assets>;
  return (
    typeof d.account_id === 'string' &&
    Array.isArray(d.cash) &&
    Array.isArray(d.positions) &&
    Array.isArray(d.blocking_reasons) &&
    typeof d.reconciliation === 'object' &&
    d.reconciliation !== null &&
    typeof d.combined_net_worth === 'object' &&
    d.combined_net_worth !== null
  );
}

/** 금액은 숫자 문자열 한 칸, 통화는 옆 칸으로 나눠 서버 문자열이 그대로 보이게 한다. */
function Amount({ value, currency }: { value: string; currency: string }) {
  return (
    <>
      <span className="amount">{value}</span> <span className="cur">{currency}</span>
    </>
  );
}

function Unknown({ text, reason }: { text: string; reason?: Reason | null }) {
  return (
    <>
      <span className="unknown">{text}</span>
      {reason?.message ? <small className="unknown__why"> {reason.message}</small> : null}
    </>
  );
}

function MoneyValue({ money }: { money: MaybeMoney }) {
  if (money.state === 'READY' && money.amount !== null) return <Amount value={money.amount} currency={money.currency} />;
  return <Unknown text="UNKNOWN" reason={money.reason} />;
}

function PriceValue({ quote, currency }: { quote: QuoteStatus; currency: string }) {
  return (
    <>
      {quote.price !== null ? <Amount value={quote.price} currency={currency} /> : <span className="unknown">UNKNOWN</span>}{' '}
      <StatusBadge value={quote.state} />
      {quote.reason?.message ? <small className="unknown__why"> {quote.reason.message}</small> : null}
    </>
  );
}

function Row({ label, children, stack }: { label: string; children: ReactNode; stack?: boolean }) {
  return (
    <div className={stack ? 'row row--stack' : 'row'}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function CashCard({ cash }: { cash: CashBalance }) {
  return (
    <article className="card" aria-label={`${cash.currency} 현금`}>
      <h4 className="card__title">{cash.currency} 현금</h4>
      <dl>
        <Row label="원장 현금(결제 완료)">
          <Amount value={cash.settled_cash} currency={cash.currency} />
        </Row>
        <Row label="예약">
          <Amount value={cash.reserved} currency={cash.currency} />
        </Row>
        <Row label="현금 하한">
          {cash.cash_floor !== null ? <Amount value={cash.cash_floor} currency={cash.currency} /> : <Unknown text="UNKNOWN — 활성 정책 없음" />}
        </Row>
        <Row label="가용금">
          {cash.available !== null ? <Amount value={cash.available} currency={cash.currency} /> : <Unknown text="UNKNOWN" />}
        </Row>
        <Row label="미결제 매도대금">
          <Amount value={cash.unsettled_proceeds} currency={cash.currency} />
        </Row>
        {cash.next_settlement_at ? <Row label="다음 결제 시점">{cash.next_settlement_at}</Row> : null}
      </dl>
    </article>
  );
}

function PositionCard({ position }: { position: Position }) {
  return (
    <article className="card" aria-label={`보유 ${position.instrument_id}`}>
      <h4 className="card__title">{position.instrument_id}</h4>
      <dl>
        <Row label="보유 수량">{position.quantity}</Row>
        <Row label="예약 수량">{position.reserved_quantity}</Row>
        <Row label="원가">
          <MoneyValue money={position.cost_basis} />
        </Row>
        <Row label="현재가">
          <PriceValue quote={position.price} currency={position.currency} />
        </Row>
        <Row label="평가액">
          <MoneyValue money={position.market_value} />
        </Row>
        <Row label="평가 손익">
          <MoneyValue money={position.unrealized_pnl} />
        </Row>
      </dl>
    </article>
  );
}

function SleeveCard({ sleeve }: { sleeve: Sleeve }) {
  return (
    <article className="card" aria-label={`${sleeve.currency} 비중`}>
      <h4 className="card__title">{sleeve.currency} 비중</h4>
      <dl>
        <Row label="총자산(현금 포함)">
          <MoneyValue money={sleeve.total_assets} />
        </Row>
      </dl>
      {sleeve.weights.length === 0 ? (
        <p className="muted">정책이 없어 표시할 목표 비중이 없습니다. 다음 행동: OWNER가 정책을 적용하면 표시됩니다.</p>
      ) : (
        <ul className="weights">
          {sleeve.weights.map((w) => (
            <li key={w.key}>
              <strong>{w.key}</strong>
              <dl>
                <Row label="현재 비중">{w.actual ?? 'UNKNOWN'}</Row>
                <Row label="목표 비중">{w.target ?? 'UNKNOWN'}</Row>
                <Row label="편차">{w.deviation ?? 'UNKNOWN'}</Row>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

export interface AssetsPageProps {
  client: ApiClient;
  accountId: string | null;
  onView: (view: ViewStatus | null) => void;
}

export function AssetsPage({ client, accountId, onView }: AssetsPageProps) {
  const path = accountId ? `/accounts/${encodeURIComponent(accountId)}/assets` : null;
  const { state, reload } = useApiResource<Assets>(client, path, accountId);

  const asOf = state.status === 'ready' ? state.envelope.as_of : undefined;
  const dataState = state.status === 'ready' ? state.envelope.state : undefined;
  const phase = state.status;
  useEffect(() => {
    if (accountId === null) onView(null);
    else onView({ phase, asOf, state: dataState });
  }, [accountId, phase, asOf, dataState, onView]);

  return (
    <section className="page" aria-labelledby="assets-title" data-region="assets-page">
      <div className="page__head">
        <h2 id="assets-title">자산·현금·위험 <span className="nav__ui">UI-01</span></h2>
        {state.status === 'ready' ? (
          <button type="button" className="button button--quiet" onClick={reload} disabled={state.refreshing}>
            {state.refreshing ? '갱신 중…' : '새로고침'}
          </button>
        ) : null}
      </div>

      {accountId === null ? (
        <StateView
          kind="empty"
          region="assets-empty"
          title="표시할 계좌가 없습니다"
          reason="선택된 계좌가 없습니다."
          nextAction="헤더의 계좌 선택에서 계좌를 고르세요. 계좌 목록을 불러오지 못했다면 헤더의 안내를 따르고, 목록이 비어 있으면 OWNER에게 열람 권한을 요청하세요."
        />
      ) : state.status === 'loading' ? (
        <StateView
          kind="loading"
          region="assets-loading"
          title={`${accountId} 자산을 불러오는 중입니다`}
          reason="서버에서 원장·평가·대사 값을 읽고 있습니다."
          nextAction="잠시 기다려 주세요. 오래 걸리면 다시 시도하세요."
        />
      ) : state.status === 'error' ? (
        <StateView
          kind="error"
          region="assets-error"
          title={state.error.title}
          reason={state.error.reason}
          nextAction={state.error.nextAction}
          retryAfter={null}
          onRetry={state.error.kind === 'forbidden' || state.error.kind === 'unauthorized' ? undefined : reload}
        />
      ) : !isAssets(state.envelope.data) ? (
        <StateView
          kind="error"
          region="assets-error"
          title={new ApiError('protocol').title}
          reason={new ApiError('protocol').reason}
          nextAction={new ApiError('protocol').nextAction}
          retryAfter={null}
          onRetry={reload}
        />
      ) : (
        <AssetsBody envelope={state.envelope} assets={state.envelope.data} />
      )}
    </section>
  );
}

function AssetsBody({ envelope, assets }: { envelope: Envelope<Assets>; assets: Assets }) {
  const fx = assets.combined_net_worth;
  const envReasons = envelope.reasons ?? [];
  const fxUnknown = fx.state !== 'READY' || fx.amount === null;
  const fxText = fx.reason && fx.reason.code !== 'FX_UNVERIFIED' ? `UNKNOWN — ${fx.reason.message}` : FX_UNKNOWN_TEXT;

  return (
    <>
      {envelope.state === 'STALE' ? (
        <StateView
          kind="stale"
          region="assets-stale"
          title="이 화면의 값이 오래되었을 수 있습니다"
          reason={envReasons[0]?.message ?? '서버가 이 응답을 STALE(오래됨)로 표시했습니다.'}
          nextAction={envReasons[0]?.next_action ?? '새로고침으로 최신 값을 다시 읽으세요. 계속 STALE이면 시세·원장 입력을 확인해야 합니다.'}
          retryAfter={envReasons[0]?.retry_after ?? null}
        />
      ) : envelope.state !== 'READY' && envelope.state !== 'UNKNOWN' ? (
        <StateView
          kind={envelope.state === 'BLOCKED' || envelope.state === 'FAILED' ? 'error' : 'unknown'}
          region="assets-notice"
          title={`서버가 이 응답을 ${envelope.state} 상태로 표시했습니다`}
          reason={envReasons[0]?.message ?? '일부 값이 확정되지 않았습니다.'}
          nextAction={envReasons[0]?.next_action ?? '아래 차단 이유와 대사 상태를 확인하세요.'}
          retryAfter={envReasons[0]?.retry_after ?? null}
        />
      ) : null}

      <section className="block" aria-labelledby="net-title" data-region="assets-net-worth">
        <h3 id="net-title">통합 순자산</h3>
        <p className="net">
          {fxUnknown ? (
            <>
              <span className="unknown" data-testid="net-worth-unknown">
                {fxText}
              </span>
              {fx.reason?.next_action ? (
                <small className="unknown__why">
                  {' '}
                  다음 행동: {fx.reason.next_action}
                </small>
              ) : null}
            </>
          ) : (
            <MoneyValue money={fx} />
          )}
        </p>
      </section>

      <section className="block" aria-labelledby="cash-title" data-region="assets-cash">
        <h3 id="cash-title">통화별 현금</h3>
        {assets.cash.length === 0 ? (
          <StateView kind="empty" title="현금 잔액이 없습니다" reason="이 계좌에 기록된 통화별 현금이 없습니다." nextAction="OWNER가 기초 현금을 도입(qh account import)하면 표시됩니다." />
        ) : (
          <div className="cards">
            {assets.cash.map((c) => (
              <CashCard key={c.currency} cash={c} />
            ))}
          </div>
        )}
      </section>

      <section className="block" aria-labelledby="pos-title" data-region="assets-positions">
        <h3 id="pos-title">보유 종목</h3>
        {assets.positions.length === 0 ? (
          <StateView kind="empty" title="보유 종목이 없습니다" reason="이 계좌의 원장에 보유 수량이 있는 종목이 없습니다." nextAction="체결이 반영되면 이곳에 수량·원가·평가가 표시됩니다." />
        ) : (
          <div className="cards">
            {assets.positions.map((p) => (
              <PositionCard key={p.instrument_id} position={p} />
            ))}
          </div>
        )}
      </section>

      {assets.sleeves && assets.sleeves.length > 0 ? (
        <section className="block" aria-labelledby="sleeve-title" data-region="assets-weights">
          <h3 id="sleeve-title">통화별 비중</h3>
          <div className="cards">
            {assets.sleeves.map((s) => (
              <SleeveCard key={s.currency} sleeve={s} />
            ))}
          </div>
        </section>
      ) : null}

      <section className="block" aria-labelledby="recon-title" data-region="assets-reconciliation">
        <h3 id="recon-title">대사 상태</h3>
        <p>
          <StatusBadge value={assets.reconciliation.state} />
        </p>
        <dl>
          <Row stack label="대사 실행 ID">{assets.reconciliation.recon_id ?? '없음'}</Row>
          <Row stack label="대사 실행 시각">{assets.reconciliation.run_at ?? '없음'}</Row>
        </dl>
      </section>

      <section className="block" aria-labelledby="block-title" data-region="assets-blocking">
        <h3 id="block-title">신규 제출 차단 이유</h3>
        {assets.blocking_reasons.length === 0 ? (
          <p className="muted">지금 신규 제출을 막는 이유가 없습니다.</p>
        ) : (
          <ul className="reasons">
            {assets.blocking_reasons.map((r, i) => (
              <li key={`${r.code}-${i}`}>
                <p className="reasons__message">{r.message}</p>
                <dl>
                  <Row stack label="사유 코드">
                    <code>{r.code}</code>
                  </Row>
                  <Row stack label="다음 행동">{r.next_action ?? '없음'}</Row>
                  <Row stack label="재시도 가능 시점">{r.retry_after ?? '없음'}</Row>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="footnote" data-region="assets-footnote">
        원장 순번 <span data-testid="ledger-seq">{assets.ledger_seq}</span> · 데이터 버전 {envelope.data_version} · 출처 {envelope.source_ref}
      </p>
    </>
  );
}
