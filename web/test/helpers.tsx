import { render } from '@testing-library/react';
import { App } from '../src/App';
import { createApiClient, type ApiClient } from '../src/api/client';
import type { Envelope } from '../src/api/types';
import { ACCOUNTS, META, envelope } from '../dev/fixtures';

export const TEST_TOKEN = 'fake-qh-test-viewer-token-0123456789abcdef'; // agentcrew:allow-secret 시험용 가짜 값

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export function errorEnvelope(code: string, reason: string, nextAction: string | null) {
  return { schema_version: 1, request_id: 'req-test-error', error: { code, reason, next_action: nextAction } };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Handler = () => Response | Promise<Response>;

/** 경로(/api/v1 뒤)별로 응답을 정하는 가짜 서버. 요청 기록과 Authorization 헤더·메서드도 남긴다. */
export class FakeApi {
  readonly calls: Array<{ path: string; method: string; authorization: string | null }> = [];
  private readonly handlers = new Map<string, Handler>();

  constructor() {
    this.on('/meta', () => jsonResponse(200, envelope(META)));
    this.on('/accounts', () => jsonResponse(200, envelope(ACCOUNTS)));
  }

  on(path: string, handler: Handler): this {
    this.handlers.set(path, handler);
    return this;
  }

  count(path: string): number {
    return this.calls.filter((c) => c.path === path).length;
  }

  readonly fetch: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const path = url.replace(/^.*\/api\/v1/, '');
    const headers = new Headers(init?.headers);
    this.calls.push({ path, method: init?.method ?? 'GET', authorization: headers.get('Authorization') });
    const handler = this.handlers.get(path);
    const signal = init?.signal;
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      if (!handler) return resolve(jsonResponse(404, errorEnvelope('NOT_FOUND', '없는 경로', null)));
      Promise.resolve(handler()).then(resolve, reject);
    });
  };
}

export function makeClient(api: FakeApi, token: string | null = TEST_TOKEN): ApiClient {
  return createApiClient({ baseUrl: '/api/v1', token: token ?? undefined, fetchImpl: api.fetch });
}

export function renderApp(api: FakeApi, hash = '#/assets?account=SYN-ACCT-1', token: string | null = TEST_TOKEN) {
  window.history.replaceState(null, '', `/${hash}`);
  const client = makeClient(api, token);
  return { client, ...render(<App client={client} />) };
}

export function ok<T>(data: T, over: Partial<Envelope<T>> = {}): Response {
  return jsonResponse(200, envelope(data, over));
}
