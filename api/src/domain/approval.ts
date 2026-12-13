// 승인 규칙(FR-15, AC-17, AC-24, ADR-12). 순수 판정만 한다 — 저장·인증·감사는 app 계층이 한다.
// 승인은 env·account·candidate hash·policy version·action·qty·authority generation에 결속하고, 유효 기간은 후보 만료를 넘지 못한다.
import type { Instant } from './clock.ts';
import type { CandidateRecord } from './candidate.ts';
import { effectiveStatus } from './candidate.ts';

export type ApprovalState = 'APPROVED' | 'DENIED' | 'REVOKED' | 'EXPIRED' | 'INVALIDATED' | 'CONSUMED';

/** 이 상태에서는 더 이상 바뀌지 않는다(PENDING은 CLI가 한 번에 결정하므로 저장되지 않는다). */
export const APPROVAL_TERMINAL: readonly ApprovalState[] = ['DENIED', 'REVOKED', 'EXPIRED', 'INVALIDATED', 'CONSUMED'];

const APPROVAL_NEXT: Readonly<Record<ApprovalState, readonly ApprovalState[]>> = {
  APPROVED: ['CONSUMED', 'REVOKED', 'EXPIRED', 'INVALIDATED'],
  DENIED: [],
  REVOKED: [],
  EXPIRED: [],
  INVALIDATED: [],
  CONSUMED: [],
};

export type ApprovalTransitionCode = 'APPROVAL_ALREADY_CONSUMED' | 'APPROVAL_REVOKED' | 'APPROVAL_EXPIRED' | 'APPROVAL_INVALIDATED' | 'INVALID_TRANSITION';

const TERMINAL_CODE: Readonly<Record<string, ApprovalTransitionCode>> = {
  CONSUMED: 'APPROVAL_ALREADY_CONSUMED',
  REVOKED: 'APPROVAL_REVOKED',
  EXPIRED: 'APPROVAL_EXPIRED',
  INVALIDATED: 'APPROVAL_INVALIDATED',
};

/** 승인 상태 전이가 허용되는가. 거부 이유는 현재(종결) 상태를 가장 잘 말하는 코드다. */
export function checkApprovalTransition(from: ApprovalState, to: ApprovalState): { readonly ok: true } | { readonly ok: false; readonly code: ApprovalTransitionCode } {
  if (APPROVAL_NEXT[from].includes(to)) return { ok: true };
  return { ok: false, code: TERMINAL_CODE[from] ?? 'INVALID_TRANSITION' };
}

export interface ApproveRequest {
  readonly accountId: string;
  readonly environment: string;
  readonly candidateHash: string;
  readonly policyVersionId: string;
  readonly action: string;
  readonly quantity: bigint;
  readonly validUntil: Instant | null;
}

export interface ApproveContext {
  readonly record: CandidateRecord;
  readonly now: Instant;
  readonly activePolicyVersionId: string | null;
  /** 이 후보에 이미 있는 승인 결정(상태 포함). */
  readonly priorApprovals: readonly { readonly decision: 'APPROVE' | 'DENY'; readonly status: string }[];
}

export type ApproveDecision =
  | { readonly ok: true; readonly validUntil: Instant }
  | { readonly ok: false; readonly code: string; readonly detail: Readonly<Record<string, string>> };

const no = (code: string, detail: Record<string, string> = {}): ApproveDecision => ({ ok: false, code, detail });

/** `qh approve`가 맞춰 보는 모든 결속·상태 조건. 처음 걸린 이유를 돌려준다. */
export function decideApproval(req: ApproveRequest, ctx: ApproveContext): ApproveDecision {
  const c = ctx.record.candidate;
  if (c.accountId !== req.accountId) return no('ACCOUNT_MISMATCH', { candidate_account: c.accountId });
  if (req.environment !== c.environment) return no('ENVIRONMENT_MISMATCH');
  const eff = effectiveStatus(ctx.record, ctx.now);
  if (eff.status === 'EXPIRED') return no('CANDIDATE_EXPIRED');
  if (eff.status === 'DENIED') return no('CANDIDATE_DENIED');
  if (eff.status === 'CONSUMED') return no('CANDIDATE_CONSUMED');
  if (eff.status === 'INVALIDATED') return no(eff.reason === 'APPROVAL_REVOKED' ? 'APPROVAL_REVOKED' : 'CANDIDATE_INVALIDATED');
  if (ctx.priorApprovals.some((a) => a.decision === 'APPROVE' && (a.status === 'APPROVED' || a.status === 'CONSUMED'))) return no('APPROVAL_ALREADY_DECIDED');
  if (req.candidateHash !== c.contentHash) return no('CANDIDATE_HASH_MISMATCH');
  if (req.policyVersionId !== c.policyVersionId) return no('POLICY_VERSION_MISMATCH');
  if (ctx.activePolicyVersionId !== c.policyVersionId) return no('APPROVAL_POLICY_VERSION_STALE');
  if (req.action !== c.side) return no('ACTION_MISMATCH');
  if (req.quantity !== c.quantity) return no('QUANTITY_MISMATCH');
  const validUntil = req.validUntil ?? c.expiresAt;
  if (validUntil > c.expiresAt) return no('APPROVAL_VALIDITY_EXCEEDS_CANDIDATE');
  if (validUntil <= ctx.now) return no('APPROVAL_EXPIRED');
  return { ok: true, validUntil };
}
