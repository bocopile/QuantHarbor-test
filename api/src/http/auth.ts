// Bearer 토큰 인증과 계좌 범위 확인(AC-27). 토큰 원문은 저장·로그하지 않고 sha256으로만 찾는다.
import { createHash } from 'node:crypto';
import type { Principal, Store } from '../app/ports.ts';

const TOKEN_RE = /^[A-Za-z0-9._-]{32,128}$/;
const BEARER_RE = /^Bearer +(\S+)$/i;

export type AuthFailure = { readonly ok: false; readonly code: 'AUTH_REQUIRED' | 'AUTH_INVALID' };
export type AuthResult = { readonly ok: true; readonly principal: Principal } | AuthFailure;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Authorization 헤더로 주체를 찾는다. 헤더가 없으면 AUTH_REQUIRED, 형식이 틀리거나 모르는·회수된 토큰이면 AUTH_INVALID. */
export async function authenticate(header: string | undefined, store: Store): Promise<AuthResult> {
  if (header === undefined || header.trim() === '') return { ok: false, code: 'AUTH_REQUIRED' };
  const m = BEARER_RE.exec(header);
  const token = m?.[1];
  if (token === undefined || !TOKEN_RE.test(token)) return { ok: false, code: 'AUTH_INVALID' };
  const principal = await store.findPrincipalByTokenSha256(sha256Hex(token));
  return principal === undefined ? { ok: false, code: 'AUTH_INVALID' } : { ok: true, principal };
}

/** 이 주체가 그 계좌를 읽을 수 있는가. 계좌가 실제로 있는지와 무관하게 범위만 본다(존재 여부를 흘리지 않는다). */
export function canRead(principal: Principal, accountId: string): boolean {
  return principal.accountIds.has(accountId);
}
