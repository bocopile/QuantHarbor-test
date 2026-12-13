import { useEffect, useMemo, useState } from 'react';
import type { ApiClient } from '../api/client';
import type { Candidate, RebalanceDecision, Reason } from '../api/types';
import type { ViewStatus } from '../components/Header';
import { StateView } from '../components/StateView';
import { StatusBadge } from '../components/StatusBadge';
import { useApiResource } from '../hooks/useApiResource';
import { CLI_ONLY_TEXT, CandidateDetailView, Row } from './CandidateDetail';

// UI-03 후보·승인 이력 목록. 후보(candidates)와 리밸런싱 판단(rebalances)을 한 목록으로 보여 준다.
//  - 결과 CANDIDATE: 후보 중 status=ACTIVE. EXPIRED·INVALIDATED·DENIED·CONSUMED는 후보의 종료 상태.
//  - 결과 NO_TRADE: 판단 result=NONE(거래 없음). 결과 BLOCKED: 판단 result=BLOCKED(차단 이유 포함).
// 금액·수량은 서버 문자열을 그대로 보여 주고 웹이 계산하지 않는다(AC-32).

export type Outcome = 'CANDIDATE' | 'NO_TRADE' | 'BLOCKED' | 'EXPIRED' | 'INVALIDATED' | 'DENIED' | 'CONSUMED';
type FilterValue = 'ALL' | Outcome;
type SortValue = 'newest' | 'oldest' | 'expiry';

const OUTCOMES: Outcome[] = ['CANDIDATE', 'NO_TRADE', 'BLOCKED', 'EXPIRED', 'INVALIDATED', 'DENIED', 'CONSUMED'];

const OUTCOME_HELP: Record<Outcome, string> = {
  CANDIDATE: '후보 — 승인 대기 중',
  NO_TRADE: '거래 없음',
  BLOCKED: '차단',
  EXPIRED: '만료',
  INVALIDATED: '무효화',
  DENIED: '거절',
  CONSUMED: '소비(주문에 사용)',
};

interface Entry {
  key: string;
  outcome: Outcome;
  createdAt: string;
  expiresAt: string | null;
  candidate?: Candidate;
  decision?: RebalanceDecision;
}

function isCandidateList(data: unknown): data is Candidate[] {
  return Array.isArray(data) && data.every((c) => typeof c === 'object' && c !== null && typeof (c as Candidate).candidate_id === 'string');
}

function isDecisionList(data: unknown): data is RebalanceDecision[] {
  return Array.isArray(data) && data.every((d) => typeof d === 'object' && d !== null && typeof (d as RebalanceDecision).decision_id === 'string');
}

function candidateOutcome(c: Candidate): Outcome {
  return c.status === 'ACTIVE' ? 'CANDIDATE' : c.status;
}

export function buildEntries(candidates: Candidate[], decisions: RebalanceDecision[]): Entry[] {
  const entries: Entry[] = candidates.map((c) => ({
    key: `c:${c.candidate_id}`,
    outcome: candidateOutcome(c),
    createdAt: c.created_at,
    expiresAt: c.expires_at,
    candidate: c,
  }));
  // result=CANDIDATE인 판단은 그 후보들이 이미 목록에 있으므로 중복해서 올리지 않는다.
  for (const d of decisions) {
    if (d.result === 'CANDIDATE') continue;
    entries.push({ key: `d:${d.decision_id}`, outcome: d.result === 'NONE' ? 'NO_TRADE' : 'BLOCKED', createdAt: d.created_at, expiresAt: null, decision: d });
  }
  return entries;
}

function sortEntries(entries: Entry[], sort: SortValue): Entry[] {
  const out = [...entries];
  // ISO-8601 UTC 문자열은 사전순이 곧 시간순이다. 시간 값만 비교하고 금액은 건드리지 않는다.
  if (sort === 'newest') out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  else if (sort === 'oldest') out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  else {
    out.sort((a, b) => {
      if (a.expiresAt === b.expiresAt) return 0;
      if (a.expiresAt === null) return 1;
      if (b.expiresAt === null) return -1;
      return a.expiresAt < b.expiresAt ? -1 : 1;
    });
  }
  return out;
}

export function ReasonView({ reason }: { reason: Reason }) {
  return (
    <li className="reasons__item">
      <p className="reasons__message">{reason.message}</p>
      <dl>
        <Row stack label="다음 행동">{reason.next_action ?? '서버가 다음 행동을 알려 주지 않았습니다. 자산 화면(UI-01)의 대사·차단 이유를 확인하세요.'}</Row>
        <Row stack label="재시도 가능 시점">{reason.retry_after ?? '없음'}</Row>
        <Row stack label="사유 코드">
          <code>{reason.code}</code>
        </Row>
      </dl>
    </li>
  );
}

function CandidateSummary({ c }: { c: Candidate }) {
  return (
    <dl>
      <Row label="종목">{c.instrument_id}</Row>
      <Row label="방향">{c.side}</Row>
      <Row label="수량">{c.quantity}</Row>
      <Row label="가격 상한">{c.limit_price} {c.currency}</Row>
      <Row label="비용 상한">{c.fee_cap} {c.currency}</Row>
      <Row label="통화">{c.currency}</Row>
      <Row label="만료 시각">{c.expires_at}</Row>
      <Row label="정책 버전">{c.policy_version_id}</Row>
      <Row label="승인 상태"><StatusBadge value={c.approval_status} /></Row>
      {c.status_reason ? <Row label="상태 사유">{c.status_reason}</Row> : null}
      <Row label="판단 ID">{c.decision_id ?? '없음'}</Row>
    </dl>
  );
}

function DecisionSummary({ d }: { d: RebalanceDecision }) {
  const legs = d.snapshot.legs ?? [];
  return (
    <>
      <dl>
        <Row label="판단 시각 슬롯">{d.slot_start}</Row>
        <Row label="트리거">{d.trigger_type}</Row>
        <Row label="정책 버전">{d.policy_version_id}</Row>
        <Row label="최대 절대 편차">{d.snapshot.max_abs_deviation ?? 'UNKNOWN'}</Row>
        <Row label="편도 turnover">{d.snapshot.turnover ?? 'UNKNOWN'}</Row>
        <Row label="연결된 후보">{d.candidate_ids.length > 0 ? d.candidate_ids.join(', ') : '없음'}</Row>
      </dl>
      <h5>{d.result === 'BLOCKED' ? '차단 이유' : '거래하지 않은 이유'}</h5>
      {d.reasons.length === 0 ? (
        <p className="muted">서버가 이유를 주지 않았습니다. 다음 행동: 자산 화면(UI-01)의 대사 상태와 정책 버전을 확인하세요.</p>
      ) : (
        <ul className="reasons">
          {d.reasons.map((r, i) => (
            <ReasonView key={`${r.code}-${i}`} reason={r} />
          ))}
        </ul>
      )}
      {legs.length > 0 ? (
        <>
          <h5>주문 다리</h5>
          <ul className="history">
            {legs.map((l, i) => (
              <li className="history__item" key={`${l.instrument_id}-${l.side}-${i}`}>
                <p className="history__head">
                  <strong>{l.instrument_id}</strong> {l.side} {l.quantity} <StatusBadge value={l.status} />
                </p>
                {l.reason && !d.reasons.some((r) => r.code === l.reason?.code && r.message === l.reason?.message) ? (
                  <ul className="reasons">
                    <ReasonView reason={l.reason} />
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}

interface EntryCardProps {
  entry: Entry;
  client: ApiClient;
  accountId: string;
  open: boolean;
  onToggle: (candidateId: string) => void;
}

function EntryCard({ entry, client, accountId, open, onToggle }: EntryCardProps) {
  const c = entry.candidate;
  const d = entry.decision;
  const id = c?.candidate_id ?? d?.decision_id ?? entry.key;
  const detailId = `detail-${id}`;
  return (
    <li className={open ? 'entry entry--open' : 'entry'} data-outcome={entry.outcome} data-testid="entry">
      <article aria-label={`${c ? '후보' : '판단'} ${id}`}>
        <div className="entry__head">
          <h4 className="entry__title">{id}</h4>
          <span className="entry__badges">
            <StatusBadge value={entry.outcome} />
          </span>
        </div>
        <p className="muted entry__meta">
          {c ? `생성 ${c.created_at}` : d ? `판단 ${d.created_at}` : ''}
        </p>
        {c ? <CandidateSummary c={c} /> : d ? <DecisionSummary d={d} /> : null}
        {c ? (
          <>
            <button
              type="button"
              className="button button--quiet"
              aria-expanded={open}
              aria-controls={detailId}
              aria-label={`${open ? '상세 닫기' : '상세 보기'}: ${c.candidate_id}`}
              onClick={() => onToggle(c.candidate_id)}
            >
              {open ? '상세 닫기' : '상세 보기'}
            </button>
            {open ? (
              <div id={detailId}>
                <CandidateDetailView client={client} accountId={accountId} candidateId={c.candidate_id} />
              </div>
            ) : null}
          </>
        ) : null}
      </article>
    </li>
  );
}

export interface CandidatesPageProps {
  client: ApiClient;
  accountId: string | null;
  /** 주소의 open=<candidate_id>로 처음부터 펼칠 후보(주문 화면의 ID 사슬 링크) */
  openId?: string | null;
  onView: (view: ViewStatus | null) => void;
}

export function CandidatesPage({ client, accountId, openId, onView }: CandidatesPageProps) {
  const candPath = accountId ? `/accounts/${encodeURIComponent(accountId)}/candidates` : null;
  const decPath = accountId ? `/accounts/${encodeURIComponent(accountId)}/rebalances` : null;
  const cands = useApiResource<Candidate[]>(client, candPath, accountId);
  const decs = useApiResource<RebalanceDecision[]>(client, decPath, accountId);

  const phase: ViewStatus['phase'] =
    cands.state.status === 'error' ? 'error' : cands.state.status === 'loading' || decs.state.status === 'loading' ? 'loading' : 'ready';
  const asOf = cands.state.status === 'ready' ? cands.state.envelope.as_of : undefined;
  const dataState = cands.state.status === 'ready' ? cands.state.envelope.state : undefined;
  useEffect(() => {
    if (accountId === null) onView(null);
    else onView({ phase, asOf, state: dataState });
  }, [accountId, phase, asOf, dataState, onView]);

  const reload = () => {
    cands.reload();
    decs.reload();
  };
  const refreshing = (cands.state.status === 'ready' && cands.state.refreshing) || (decs.state.status === 'ready' && decs.state.refreshing);

  return (
    <section className="page" aria-labelledby="cand-title" data-region="candidates-page">
      <div className="page__head">
        <h2 id="cand-title">후보·승인 이력 <span className="nav__ui">UI-03</span></h2>
        {cands.state.status === 'ready' ? (
          <button type="button" className="button button--quiet" onClick={reload} disabled={refreshing}>
            {refreshing ? '갱신 중…' : '새로고침'}
          </button>
        ) : null}
      </div>

      <div className="notice" data-region="candidates-cli-notice">
        <p>{CLI_ONLY_TEXT}</p>
        <p>
          사용법: <code>qh approve &lt;candidate_id&gt;</code> (정확한 인자는 후보 상세의 안내를 따르세요)
        </p>
      </div>

      {accountId === null ? (
        <StateView
          kind="empty"
          region="candidates-empty"
          title="표시할 계좌가 없습니다"
          reason="선택된 계좌가 없어 후보를 조회할 수 없습니다."
          nextAction="헤더의 계좌 선택에서 계좌를 고르세요. 목록이 비어 있으면 OWNER에게 열람 권한을 요청하세요."
        />
      ) : cands.state.status === 'error' ? (
        <StateView
          kind="error"
          region="candidates-error"
          title={cands.state.error.title}
          reason={cands.state.error.reason}
          nextAction={cands.state.error.nextAction}
          retryAfter={null}
          onRetry={cands.state.error.kind === 'forbidden' || cands.state.error.kind === 'unauthorized' ? undefined : reload}
        />
      ) : phase === 'loading' || cands.state.status !== 'ready' ? (
        <StateView
          kind="loading"
          region="candidates-loading"
          title={`${accountId} 후보를 불러오는 중입니다`}
          reason="서버에서 후보와 리밸런싱 판단을 읽고 있습니다."
          nextAction="잠시 기다려 주세요. 오래 걸리면 새로고침하세요."
        />
      ) : (
        <CandidatesBody
          // 계좌가 바뀌면 필터·펼침 상태도 처음으로 돌린다.
          key={accountId}
          client={client}
          accountId={accountId}
          candidates={cands.state.envelope.data}
          candidatesState={cands.state.envelope.state}
          candidatesReasons={cands.state.envelope.reasons ?? []}
          incomplete={cands.state.envelope.page?.complete === false}
          initialOpen={openId ?? null}
          decisions={decs.state.status === 'ready' ? decs.state.envelope.data : null}
          decisionsError={decs.state.status === 'error' ? decs.state.error : null}
          onRetryDecisions={decs.reload}
        />
      )}
    </section>
  );
}

interface BodyProps {
  client: ApiClient;
  accountId: string;
  candidates: unknown;
  candidatesState: string;
  candidatesReasons: Reason[];
  incomplete: boolean;
  initialOpen: string | null;
  decisions: unknown;
  decisionsError: { title: string; reason: string; nextAction: string } | null;
  onRetryDecisions: () => void;
}

function CandidatesBody({ client, accountId, candidates, candidatesState, candidatesReasons, incomplete, initialOpen, decisions, decisionsError, onRetryDecisions }: BodyProps) {
  const [filter, setFilter] = useState<FilterValue>('ALL');
  const [sort, setSort] = useState<SortValue>('newest');
  const [openId, setOpenId] = useState<string | null>(initialOpen);

  const candList = useMemo(() => (isCandidateList(candidates) ? candidates : null), [candidates]);
  const decList = useMemo(() => (decisions === null ? [] : isDecisionList(decisions) ? decisions : null), [decisions]);

  const entries = useMemo(() => (candList && decList ? buildEntries(candList, decList) : []), [candList, decList]);
  const shown = useMemo(() => sortEntries(entries.filter((e) => filter === 'ALL' || e.outcome === filter), sort), [entries, filter, sort]);

  if (candList === null || decList === null) {
    return (
      <StateView
        kind="error"
        region="candidates-error"
        title="서버 응답을 해석할 수 없습니다"
        reason="후보 목록이 계약과 다른 모양이라 값을 화면에 쓰지 않았습니다."
        nextAction="새로고침하고, 같으면 API와 웹의 계약 버전이 맞는지 확인하세요."
        retryAfter={null}
      />
    );
  }

  const notice =
    candidatesState === 'STALE' || candidatesState === 'PARTIAL' || candidatesState === 'FAILED' || candidatesState === 'BLOCKED' ? (
      <StateView
        kind={candidatesState === 'STALE' ? 'stale' : candidatesState === 'FAILED' || candidatesState === 'BLOCKED' ? 'error' : 'unknown'}
        region="candidates-notice"
        title={`서버가 이 응답을 ${candidatesState} 상태로 표시했습니다`}
        reason={candidatesReasons[0]?.message ?? '일부 값이 확정되지 않았습니다.'}
        nextAction={candidatesReasons[0]?.next_action ?? '새로고침해 최신 값을 다시 읽으세요.'}
        retryAfter={candidatesReasons[0]?.retry_after ?? null}
      />
    ) : null;

  return (
    <>
      {notice}
      {decisionsError ? (
        <StateView
          kind="error"
          region="candidates-decisions-error"
          title="거래 없음·차단 판단을 불러오지 못했습니다"
          reason={`${decisionsError.title}. ${decisionsError.reason} 아래 목록에는 후보만 있고 NO_TRADE·BLOCKED 항목은 빠져 있습니다.`}
          nextAction={decisionsError.nextAction}
          retryAfter={null}
          onRetry={onRetryDecisions}
          retryLabel="판단 다시 불러오기"
        />
      ) : null}

      <div className="controls" data-region="candidates-controls">
        <div className="field">
          <label htmlFor="cand-filter">상태 필터</label>
          <select id="cand-filter" value={filter} onChange={(e) => setFilter(e.target.value as FilterValue)}>
            <option value="ALL">전체</option>
            {OUTCOMES.map((o) => (
              <option key={o} value={o}>
                {o} — {OUTCOME_HELP[o]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cand-sort">정렬</label>
          <select id="cand-sort" value={sort} onChange={(e) => setSort(e.target.value as SortValue)}>
            <option value="newest">최신순</option>
            <option value="oldest">오래된순</option>
            <option value="expiry">만료 빠른순</option>
          </select>
        </div>
      </div>

      {openId !== null && !entries.some((e) => e.candidate?.candidate_id === openId) ? (
        <section className="detail__block" aria-label={`연결된 후보 ${openId}`} data-region="candidates-linked">
          <h3>연결된 후보 {openId}</h3>
          <p className="muted">이 후보는 아래 목록에 없어서(목록의 첫 페이지 밖일 수 있습니다) 상세만 따로 보여 줍니다.</p>
          <CandidateDetailView client={client} accountId={accountId} candidateId={openId} />
        </section>
      ) : null}

      {entries.length === 0 ? (
        <StateView
          kind="empty"
          region="candidates-empty"
          title="후보 없음"
          reason="이 계좌에는 아직 생성된 후보도, 거래 없음·차단 판단 기록도 없습니다."
          nextAction="OWNER가 정책을 적용하고 보호 CLI에서 qh rebalance를 실행하면 판단과 후보가 생깁니다. 자산 화면(UI-01)에서 정책과 대사 상태를 먼저 확인하세요."
        />
      ) : shown.length === 0 ? (
        <StateView
          kind="empty"
          region="candidates-empty-filter"
          title={`${filter} 상태의 항목이 없습니다`}
          reason={`현재 불러온 ${entries.length}건 중 이 상태인 후보·판단이 없습니다.`}
          nextAction="상태 필터를 '전체'로 바꾸면 모든 항목이 보입니다."
        />
      ) : (
        <ul className="entries" data-region="candidates-list" aria-label={`후보·판단 ${shown.length}건`}>
          {shown.map((e) => (
            <EntryCard key={e.key} entry={e} client={client} accountId={accountId} open={e.candidate?.candidate_id === openId} onToggle={(id) => setOpenId((cur) => (cur === id ? null : id))} />
          ))}
        </ul>
      )}

      {incomplete ? (
        <p className="muted" role="status">
          서버가 후보 목록을 일부만 보냈습니다(마지막 페이지가 아님). 오래된 후보는 이 화면에 아직 나오지 않습니다.
        </p>
      ) : null}
    </>
  );
}
