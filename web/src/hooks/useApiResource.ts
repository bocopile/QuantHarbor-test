import { useCallback, useEffect, useState } from 'react';
import { ApiError, SupersededError, type ApiClient } from '../api/client';
import type { Envelope } from '../api/types';

export type ResourceState<T> =
  | { status: 'loading' }
  | { status: 'ready'; envelope: Envelope<T>; refreshing: boolean }
  | { status: 'error'; error: ApiError };

interface Stored<T> {
  key: string;
  state: ResourceState<T>;
}

/**
 * path 하나를 읽어 상태로 돌려준다. path(= 계좌)가 바뀌면 이전 값은 즉시 화면에서 사라지고
 * 로딩이 된다. 같은 계좌의 캐시가 있으면 그 값을 보이면서 다시 읽는다(refreshing).
 */
export function useApiResource<T>(
  client: ApiClient,
  path: string | null,
  accountId: string | null,
): { state: ResourceState<T>; reload: () => void } {
  const [stored, setStored] = useState<Stored<T> | null>(null);
  const [nonce, setNonce] = useState(0);
  const key = path ?? '';

  // 다른 계좌·경로로 바뀌면 이전 값을 즉시 버린다(되돌아와도 옛 값이 다시 보이지 않게).
  const [prevKey, setPrevKey] = useState(key);
  if (prevKey !== key) {
    setPrevKey(key);
    setStored(null);
  }

  useEffect(() => {
    if (path === null) return;
    let cancelled = false;
    client
      .get<T>(path, { channel: path, accountId })
      .then((envelope) => {
        if (!cancelled) setStored({ key: path, state: { status: 'ready', envelope, refreshing: false } });
      })
      .catch((err: unknown) => {
        if (cancelled || err instanceof SupersededError) return;
        const error = err instanceof ApiError ? err : new ApiError('server');
        setStored({ key: path, state: { status: 'error', error } });
      });
    return () => {
      cancelled = true;
    };
  }, [client, path, accountId, nonce]);

  const reload = useCallback(() => {
    setStored((s) =>
      s && s.state.status === 'ready' ? { key: s.key, state: { ...s.state, refreshing: true } } : s,
    );
    setNonce((n) => n + 1);
  }, []);

  let state: ResourceState<T>;
  if (path === null) {
    state = { status: 'loading' };
  } else if (stored && stored.key === key) {
    state = stored.state;
  } else {
    const cached = client.peek<T>(path);
    state = cached ? { status: 'ready', envelope: cached, refreshing: true } : { status: 'loading' };
  }
  return { state, reload };
}
