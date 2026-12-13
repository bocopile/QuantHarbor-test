import { useSyncExternalStore } from 'react';

export type Page = 'assets' | 'candidates' | 'orders';
export interface Route {
  page: Page;
  account: string | null;
  /** 펼쳐 볼 항목 ID(후보 ID · 주문 intent ID). ID 사슬 링크가 쓴다. */
  open?: string | null;
}

const PAGES: Page[] = ['assets', 'candidates', 'orders'];
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('popstate', listener);
  window.addEventListener('hashchange', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('popstate', listener);
    window.removeEventListener('hashchange', listener);
  };
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '');
  const [pathPart = '', queryPart = ''] = raw.split('?');
  const first = pathPart.split('/').filter(Boolean)[0] ?? '';
  const page = PAGES.find((p) => p === first) ?? 'assets';
  const params = new URLSearchParams(queryPart);
  const account = params.get('account');
  const open = params.get('open');
  return { page, account: account && account.length > 0 ? account : null, open: open && open.length > 0 ? open : null };
}

export function hashFor(route: Route): string {
  const parts: string[] = [];
  if (route.account) parts.push(`account=${encodeURIComponent(route.account)}`);
  if (route.open) parts.push(`open=${encodeURIComponent(route.open)}`);
  return `#/${route.page}${parts.length > 0 ? `?${parts.join('&')}` : ''}`;
}

export function navigate(route: Route): void {
  window.history.pushState(null, '', hashFor(route));
  listeners.forEach((l) => l());
}

function getSnapshot(): string {
  return window.location.hash;
}

export function useHashRoute(): Route {
  const hash = useSyncExternalStore(subscribe, getSnapshot, () => '');
  return parseHash(hash);
}
