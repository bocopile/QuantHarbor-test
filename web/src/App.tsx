import { useCallback, useState } from 'react';
import type { ApiClient } from './api/client';
import type { AccountSummary, Meta } from './api/types';
import { Header, type ViewStatus } from './components/Header';
import { useApiResource } from './hooks/useApiResource';
import { navigate, useHashRoute, type Page } from './hooks/useHashRoute';
import { AssetsPage } from './pages/AssetsPage';
import { CandidatesPage } from './pages/CandidatesPage';
import { OrdersPage } from './pages/OrdersPage';

export interface AppProps {
  client: ApiClient;
  /** 개발 전용 가짜 API 시나리오 이름. 값이 있으면 실제 서버 데이터가 아님을 화면에 밝힌다. */
  fakeScenario?: string | null;
}

export function App({ client, fakeScenario }: AppProps) {
  const route = useHashRoute();
  const meta = useApiResource<Meta>(client, '/meta', null);
  const accounts = useApiResource<AccountSummary[]>(client, '/accounts', null);
  const [view, setView] = useState<ViewStatus | null>(null);
  const onView = useCallback((v: ViewStatus | null) => setView(v), []);

  const list = accounts.state.status === 'ready' && Array.isArray(accounts.state.envelope.data) ? accounts.state.envelope.data : [];
  const selected = route.account ?? list[0]?.account_id ?? null;

  const selectAccount = (accountId: string) => {
    // 계좌를 바꾸면 이전 계좌의 캐시와 진행 중 요청을 먼저 버린다(AC-32).
    client.setActiveAccount(accountId || null);
    navigate({ page: route.page, account: accountId || null });
  };
  const go = (page: Page) => navigate({ page, account: selected });

  return (
    <div className="app">
      {fakeScenario ? (
        <p className="devbanner" role="note">
          개발용 가짜 API 시나리오 “{fakeScenario}”를 보고 있습니다. 실제 서버 데이터가 아닙니다.
        </p>
      ) : null}
      <Header meta={meta.state} accounts={accounts.state} selectedAccount={selected} onSelectAccount={selectAccount} view={view} page={route.page} onNavigate={go} />
      <main className="main" id="main" aria-label="본문">
        {route.page === 'assets' ? (
          <AssetsPage client={client} accountId={selected} onView={onView} />
        ) : route.page === 'candidates' ? (
          <CandidatesPage client={client} accountId={selected} openId={route.open ?? null} onView={onView} />
        ) : (
          <OrdersPage client={client} accountId={selected} openId={route.open ?? null} onView={onView} />
        )}
      </main>
    </div>
  );
}
