import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createApiClient } from './api/client';
import './styles.css';

// 개발 서버에서만 `?fake=<시나리오>`로 가짜 API(dev/fakeApi.ts)를 볼 수 있다. 빌드 결과에는 이 분기가 남지 않는다.
const fakeScenario = import.meta.env.DEV ? new URLSearchParams(window.location.search).get('fake') : null;
const apiBase = fakeScenario ? `/__fake/${encodeURIComponent(fakeScenario)}/api/v1` : (import.meta.env.VITE_API_BASE ?? '/api/v1');

const client = createApiClient({ baseUrl: apiBase, token: import.meta.env.VITE_QH_VIEWER_TOKEN });

const root = document.getElementById('root');
if (!root) throw new Error('#root 요소가 없습니다');
createRoot(root).render(
  <StrictMode>
    <App client={client} fakeScenario={fakeScenario} />
  </StrictMode>,
);
