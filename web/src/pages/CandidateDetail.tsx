import type { ReactNode } from 'react';
import { ApiError, type ApiClient } from '../api/client';
import type { ApprovalRecord, AuditEvent, CandidateDetail } from '../api/types';
import { StateView } from '../components/StateView';
import { StatusBadge } from '../components/StatusBadge';
import { useApiResource } from '../hooks/useApiResource';
import { hashFor } from '../hooks/useHashRoute';

// UI-03 후보 상세. 서버가 준 값을 그대로 보여 주고 계산하지 않는다(AC-32). 승인·거절·철회 버튼은 없다(AC-29).

export const CLI_ONLY_TEXT = '승인은 보호 CLI(qh approve)에서만 할 수 있습니다. 이 화면은 읽기 전용이라 승인·거절·철회 버튼이 없습니다.';

function isDetail(data: unknown): data is CandidateDetail {
  if (typeof data !== 'object' || data === null) return false;
  const d = data as Partial<CandidateDetail>;
  return typeof d.candidate_id === 'string' && Array.isArray(d.approvals) && typeof d.approval_status === 'string';
}

export function Row({ label, children, stack }: { label: string; children: ReactNode; stack?: boolean }) {
  return (
    <div className={stack ? 'row row--stack' : 'row'}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const DECISION_TEXT: Record<ApprovalRecord['decision'], string> = {
  APPROVE: '승인 결정',
  DENY: '거절 결정',
};

function show(value: unknown): string {
  if (value === null || value === undefined) return '없음';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function ApprovalItem({ approval }: { approval: ApprovalRecord }) {
  return (
    <li className="history__item" data-testid="approval-item">
      <p className="history__head">
        <strong>{approval.approval_id}</strong> <StatusBadge value={approval.status} />
      </p>
      <dl>
        <Row stack label="결정">{DECISION_TEXT[approval.decision] ?? approval.decision}</Row>
        <Row stack label="결정 시각">{approval.decided_at ?? '없음'}</Row>
        <Row stack label="상태 변경 시각">{approval.status_at ?? '없음'}</Row>
        <Row stack label="유효 기한">{approval.valid_until ?? '없음'}</Row>
        <Row stack label="결정한 주체">{approval.principal_id ?? '없음'}</Row>
        <Row stack label="권한 세대">{approval.authority_generation ?? '없음'}</Row>
        <Row stack label="상태 사유">{approval.status_reason ?? '없음'}</Row>
      </dl>
    </li>
  );
}

function RejectedItem({ event }: { event: AuditEvent }) {
  return (
    <li className="history__item">
      <p className="history__head">
        <strong>{event.action}</strong> <span className="muted">{event.outcome}</span>
      </p>
      <dl>
        <Row stack label="발생 시각">{event.occurred_at}</Row>
        <Row stack label="이유 코드">{event.reason_code ? <code>{event.reason_code}</code> : '없음'}</Row>
      </dl>
    </li>
  );
}

export interface CandidateDetailViewProps {
  client: ApiClient;
  accountId: string;
  candidateId: string;
}

export function CandidateDetailView({ client, accountId, candidateId }: CandidateDetailViewProps) {
  const path = `/accounts/${encodeURIComponent(accountId)}/candidates/${encodeURIComponent(candidateId)}`;
  const { state, reload } = useApiResource<CandidateDetail>(client, path, accountId);

  if (state.status === 'loading') {
    return (
      <StateView
        kind="loading"
        region="candidate-detail-loading"
        title={`${candidateId} 상세를 불러오는 중입니다`}
        reason="서버에서 후보와 승인 이력을 읽고 있습니다."
        nextAction="잠시 기다려 주세요. 오래 걸리면 상세를 닫았다가 다시 여세요."
      />
    );
  }
  if (state.status === 'error') {
    return (
      <StateView
        kind="error"
        region="candidate-detail-error"
        title={state.error.title}
        reason={state.error.reason}
        nextAction={state.error.nextAction}
        onRetry={state.error.kind === 'forbidden' || state.error.kind === 'unauthorized' ? undefined : reload}
      />
    );
  }
  const data = state.envelope.data;
  if (!isDetail(data)) {
    const e = new ApiError('protocol');
    return <StateView kind="error" region="candidate-detail-error" title={e.title} reason={e.reason} nextAction={e.nextAction} onRetry={reload} />;
  }

  const rationale = data.rationale ? Object.entries(data.rationale) : [];
  const rejected = data.rejected_attempts ?? [];

  return (
    <div className="detail" data-region="candidate-detail" role="group" aria-label={`후보 ${data.candidate_id} 상세`}>
      <section className="detail__block" aria-labelledby={`d-fields-${data.candidate_id}`}>
        <h4 id={`d-fields-${data.candidate_id}`}>후보 내용</h4>
        <dl>
          <Row label="후보 ID">{data.candidate_id}</Row>
          <Row label="계좌">{data.account_id}</Row>
          <Row label="환경">{data.environment}</Row>
          <Row label="종목">{data.instrument_id}</Row>
          <Row label="방향">{data.side}</Row>
          <Row label="수량">{data.quantity}</Row>
          <Row label="통화">{data.currency}</Row>
          <Row label="가격 상한">{data.limit_price} {data.currency}</Row>
          <Row label="비용 상한">{data.fee_cap} {data.currency}</Row>
          {data.reservation_amount !== undefined ? <Row label="예약 금액">{data.reservation_amount} {data.currency}</Row> : null}
          <Row label="생성 시각">{data.created_at}</Row>
          <Row label="만료 시각">{data.expires_at}</Row>
          <Row label="후보 상태">
            {data.status} {data.status_reason ? <span className="muted">— {data.status_reason}</span> : null}
          </Row>
          <Row label="승인 상태"><StatusBadge value={data.approval_status} /></Row>
          <Row label="주문 의도">
            {data.intent_id ? (
              <a href={hashFor({ page: 'orders', account: accountId, open: data.intent_id })} aria-label={`주문 ${data.intent_id} 상세로 이동`}>
                {data.intent_id}
              </a>
            ) : (
              '아직 없음'
            )}
          </Row>
        </dl>
      </section>

      <section className="detail__block" aria-labelledby={`d-ver-${data.candidate_id}`}>
        <h4 id={`d-ver-${data.candidate_id}`}>버전·해시</h4>
        <dl>
          <Row stack label="정책 버전">{data.policy_version_id}</Row>
          <Row stack label="정책 hash"><code className="wrap">{data.policy_hash}</code></Row>
          <Row stack label="시세 스냅샷 hash"><code className="wrap">{data.market_snapshot_hash}</code></Row>
          <Row stack label="후보 hash"><code className="wrap">{data.content_hash}</code></Row>
          <Row stack label="원장 순번">{data.ledger_seq}</Row>
          <Row stack label="판단 ID">{data.decision_id ?? '없음'}</Row>
        </dl>
      </section>

      <section className="detail__block" aria-labelledby={`d-why-${data.candidate_id}`}>
        <h4 id={`d-why-${data.candidate_id}`}>근거</h4>
        {rationale.length === 0 ? (
          <p className="muted">서버가 이 후보의 근거를 주지 않았습니다. 정책 버전과 시세 스냅샷 hash로 판단 시점을 추적하세요.</p>
        ) : (
          <dl>
            {rationale.map(([k, v]) => (
              <Row stack key={k} label={k}>
                <span className="wrap">{show(v)}</span>
              </Row>
            ))}
          </dl>
        )}
      </section>

      <section className="detail__block" aria-labelledby={`d-hist-${data.candidate_id}`} data-region="candidate-approvals">
        <h4 id={`d-hist-${data.candidate_id}`}>승인 이력</h4>
        {data.approvals.length === 0 ? (
          <p className="muted">
            승인 이력이 없습니다. {data.approval_status === 'PENDING' ? '아직 보호 CLI에서 결정하지 않아 PENDING(결정 없음)입니다.' : `후보의 승인 상태는 ${data.approval_status}입니다.`}
          </p>
        ) : (
          <ul className="history">
            {data.approvals.map((a) => (
              <ApprovalItem key={a.approval_id} approval={a} />
            ))}
          </ul>
        )}
        {rejected.length > 0 ? (
          <>
            <h5>거부된 승인·실행 시도</h5>
            <ul className="history">
              {rejected.map((e) => (
                <RejectedItem key={e.audit_id} event={e} />
              ))}
            </ul>
          </>
        ) : null}
      </section>

      <section className="detail__block" aria-labelledby={`d-cli-${data.candidate_id}`} data-region="candidate-cli-hint">
        <h4 id={`d-cli-${data.candidate_id}`}>보호 CLI 안내</h4>
        <p>{CLI_ONLY_TEXT}</p>
        <p>
          서버가 알려 준 명령: <code className="wrap">{data.cli_hint}</code>
        </p>
        <p className="muted">웹 금융 제어: {data.web_controls}(비활성)</p>
      </section>
    </div>
  );
}
