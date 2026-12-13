import type { AccountSummary, Meta, SessionStatus } from '../api/types';
import type { ResourceState } from '../hooks/useApiResource';
import type { Page } from '../hooks/useHashRoute';
import { StatusBadge } from './StatusBadge';

export interface ViewStatus {
  phase: 'loading' | 'error' | 'ready';
  asOf?: string;
  state?: string;
}

interface HeaderProps {
  meta: ResourceState<Meta>;
  accounts: ResourceState<AccountSummary[]>;
  selectedAccount: string | null;
  onSelectAccount: (accountId: string) => void;
  view: ViewStatus | null;
  page: Page;
  onNavigate: (page: Page) => void;
}

const NAV: Array<{ page: Page; label: string; ui: string }> = [
  { page: 'assets', label: '자산·현금', ui: 'UI-01' },
  { page: 'candidates', label: '후보·승인', ui: 'UI-03' },
  { page: 'orders', label: '주문·체결·대사', ui: 'UI-04' },
];

// 운영 세션이 ACTIVE가 아니면 신규 주문 제출이 막혀 있다. 재개는 사람이 보호 CLI에서만 한다(자동 재개 없음).
const SESSION_HINT: Partial<Record<SessionStatus, string>> = {
  STOPPED:
    '운영이 중지되어 새 주문을 제출하지 않습니다. 다음 행동: OWNER가 보호 CLI에서 qh reconcile로 대사를 끝낸 뒤 qh resume으로 재개하세요(자동으로 재개되지 않습니다).',
  RECOVERY_REQUIRED:
    '복구가 필요해 새 주문을 제출하지 않습니다. 다음 행동: OWNER가 보호 CLI에서 qh reconcile로 대사를 시작하고, 끝나면 qh resume으로 재개하세요.',
  RECONCILING:
    '대사 중이라 새 주문을 제출하지 않습니다. 다음 행동: 대사가 끝나 READY_TO_RESUME가 될 때까지 기다리세요. 그다음 OWNER가 보호 CLI에서 qh resume을 실행해야 재개됩니다.',
  READY_TO_RESUME:
    '대사가 끝나 재개할 수 있지만 아직 재개되지 않았습니다. 다음 행동: OWNER가 보호 CLI에서 qh resume을 실행하세요(자동으로 재개되지 않습니다).',
};

/** UI-08 공통 헤더: SYNTHETIC 환경 · 계좌 · 기준 시점 · 현재 상태 + 화면 이동. */
export function Header({ meta, accounts, selectedAccount, onSelectAccount, view, page, onNavigate }: HeaderProps) {
  const list = accounts.status === 'ready' && Array.isArray(accounts.envelope.data) ? accounts.envelope.data : [];
  const listed = list.some((a) => a.account_id === selectedAccount);

  const envText =
    meta.status === 'ready'
      ? meta.envelope.data.environment
      : meta.status === 'loading'
        ? '환경 확인 중'
        : '환경 확인 불가';

  let asOf: string;
  let asOfNote = '';
  if (view?.phase === 'ready' && view.asOf) {
    asOf = view.asOf;
  } else if (meta.status === 'ready') {
    asOf = meta.envelope.data.clock_now;
    asOfNote = ' (가상 시계)';
  } else {
    asOf = view?.phase === 'loading' || meta.status === 'loading' ? '불러오는 중' : '알 수 없음';
  }

  const idleBadge = accounts.status === 'error' ? 'ERROR' : accounts.status === 'loading' ? 'LOADING' : 'N/A';
  const dataBadge = view === null ? idleBadge : view.phase === 'ready' ? (view.state ?? 'UNKNOWN') : view.phase === 'error' ? 'ERROR' : 'LOADING';

  return (
    <header className="header" data-region="app-header">
      <div className="header__top">
        <h1 className="header__brand">QuantHarbor-test</h1>
        <span className="env-pill" data-region="env-pill">
          {envText}
        </span>
        <span className="header__readonly">읽기 전용</span>
      </div>

      <div className="header__row">
        <div className="field" data-region="account-switcher">
          <label htmlFor="account-select">계좌</label>
          {accounts.status === 'ready' ? (
            <select id="account-select" value={selectedAccount ?? ''} onChange={(e) => onSelectAccount(e.target.value)}>
              {selectedAccount === null ? <option value="">계좌 선택</option> : null}
              {selectedAccount !== null && !listed ? <option value={selectedAccount}>{selectedAccount} (목록에 없음)</option> : null}
              {list.map((a) => (
                <option key={a.account_id} value={a.account_id}>
                  {a.account_id} — {a.display_name}
                </option>
              ))}
            </select>
          ) : (
            <select id="account-select" disabled value="" onChange={() => undefined}>
              <option value="">{accounts.status === 'loading' ? '불러오는 중' : '계좌 목록 없음'}</option>
            </select>
          )}
        </div>

        <dl className="header__facts" data-region="header-status">
          <div>
            <dt>기준 시점</dt>
            <dd>
              <time data-testid="header-as-of">{asOf}</time>
              {asOfNote}
            </dd>
          </div>
          <div>
            <dt>운영 세션</dt>
            <dd>
              {meta.status === 'ready' ? <StatusBadge value={meta.envelope.data.session.status} /> : meta.status === 'loading' ? '확인 중' : '확인 불가'}
            </dd>
          </div>
          <div>
            <dt>화면 데이터</dt>
            <dd>
              <StatusBadge value={dataBadge} />
            </dd>
          </div>
        </dl>
      </div>

      {meta.status === 'ready' && SESSION_HINT[meta.envelope.data.session.status] ? (
        <p className="header__note" role="status" data-region="session-hint" data-session={meta.envelope.data.session.status}>
          <strong>{meta.envelope.data.session.status}</strong> — {SESSION_HINT[meta.envelope.data.session.status]}
          {meta.envelope.data.session.reason_code ? ` (사유 코드: ${meta.envelope.data.session.reason_code})` : ''}
        </p>
      ) : null}

      {accounts.status === 'error' ? (
        <p className="header__note" role="status">
          계좌 목록을 불러오지 못했습니다. {accounts.error.title}. 이유: {accounts.error.reason} 다음 행동: {accounts.error.nextAction}
        </p>
      ) : accounts.status === 'ready' && list.length === 0 ? (
        <p className="header__note" role="status">
          열람할 수 있는 계좌가 없습니다. 이유: 이 토큰의 열람 범위에 계좌가 없습니다. 다음 행동: OWNER에게 계좌 열람 권한을 요청하세요.
        </p>
      ) : null}

      <nav aria-label="화면 이동" className="nav" data-region="app-nav">
        <ul>
          {NAV.map((item) => (
            <li key={item.page}>
              <a
                href={`#/${item.page}`}
                aria-current={item.page === page ? 'page' : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate(item.page);
                }}
              >
                {item.label} <span className="nav__ui">{item.ui}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}
