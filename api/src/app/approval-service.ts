// 보호 승인 유스케이스(FR-15, AC-17): 승인·거절·철회와 owner 인증. HTTP에는 이 경로가 없다 — 보호 CLI(qh)만 부른다.
// 거부는 이유 코드와 함께 감사 사건을 남긴다(트랜잭션 밖에서, 롤백과 무관하게).
import { createHash } from 'node:crypto';
import { checkApprovalTransition, decideApproval } from '../domain/approval.ts';
import { effectiveStatus } from '../domain/candidate.ts';
import type { Instant } from '../domain/clock.ts';
import { auditInput, auditRejection, newId, reject, type Actor, type ExecDeps } from './exec-common.ts';
import type { ApprovalRow, OmsTx } from './oms-ports.ts';

const TOKEN_RE = /^[A-Za-z0-9._-]{32,128}$/;

export const sha256Token = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export interface OwnerAuth extends Actor {
  readonly principalId: string;
}

/**
 * OWNER 토큰을 확인한다. 토큰이 없거나 모르는 값이면 AUTH_MISSING·AUTH_INVALID, VIEWER면 AUTH_ROLE_FORBIDDEN,
 * 그 계좌의 owner가 아니면 ACCOUNT_MISMATCH. 실패는 ANONYMOUS 감사로 남긴다.
 */
export async function authenticateOwner(deps: ExecDeps, token: string | undefined, accountId: string | null, action: string): Promise<OwnerAuth> {
  const fail = async (code: string, message: string): Promise<never> => {
    await deps.oms.audit({
      occurredAt: deps.clock.now(),
      actorType: 'ANONYMOUS',
      actorId: null,
      action,
      accountId,
      targetType: 'AUTH',
      targetId: null,
      outcome: 'REJECTED',
      reasonCode: code,
      details: {},
    });
    throw reject(code, message);
  };
  if (token === undefined || token === '') return fail('AUTH_MISSING', 'owner token is required');
  if (!TOKEN_RE.test(token)) return fail('AUTH_INVALID', 'owner token is not valid');
  const p = await deps.oms.principalBySha(sha256Token(token));
  if (p === undefined) return fail('AUTH_INVALID', 'owner token is not valid or was rotated');
  if (p.role !== 'OWNER') return fail('AUTH_ROLE_FORBIDDEN', 'this token cannot change financial state');
  if (accountId !== null && !p.accountIds.includes(accountId)) return fail('ACCOUNT_MISMATCH', 'the owner token does not cover this account');
  return { principalId: p.principalId };
}

export interface ApproveInput {
  readonly accountId: string;
  readonly candidateId: string;
  readonly environment: string;
  readonly candidateHash: string;
  readonly policyVersionId: string;
  readonly action: string;
  readonly quantity: bigint;
  readonly validUntil: Instant | null;
}

export interface ApproveResult {
  readonly approvalId: string;
  readonly validUntil: Instant;
  readonly authorityGeneration: number;
}

/** 후보를 찾는다. 이 계좌에 없고 다른 계좌에 있으면 ACCOUNT_MISMATCH, 어디에도 없으면 CANDIDATE_NOT_FOUND. */
async function findCandidate(tx: OmsTx, accountId: string, candidateId: string) {
  const own = await tx.store.candidate(accountId, candidateId);
  if (own !== undefined) return own;
  for (const a of await tx.store.accounts()) {
    if (a.accountId !== accountId && (await tx.store.candidate(a.accountId, candidateId)) !== undefined) {
      throw reject('ACCOUNT_MISMATCH', 'the candidate belongs to another account', { account_id: accountId });
    }
  }
  throw reject('CANDIDATE_NOT_FOUND', 'candidate not found', { candidate_id: candidateId });
}

export function approveCandidate(deps: ExecDeps, auth: OwnerAuth, input: ApproveInput): Promise<ApproveResult> {
  return auditRejection(deps, auth, 'approve', input.accountId, 'candidate', input.candidateId, () =>
    deps.oms.transact(async (tx) => {
      const lock = await tx.lockAccount(input.accountId);
      if (lock === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: input.accountId });
      const now = deps.clock.now();
      const record = await findCandidate(tx, input.accountId, input.candidateId);
      const history = await tx.store.policyHistory(input.accountId);
      const d = decideApproval(
        { accountId: input.accountId, environment: input.environment, candidateHash: input.candidateHash, policyVersionId: input.policyVersionId, action: input.action, quantity: input.quantity, validUntil: input.validUntil },
        { record, now, activePolicyVersionId: history.activeVersionId, priorApprovals: await tx.approvalsOfCandidate(input.candidateId) },
      );
      if (!d.ok) throw reject(d.code, `approval rejected: ${d.code}`, { ...d.detail });
      const c = record.candidate;
      const row: ApprovalRow = {
        approvalId: newId('APR'),
        accountId: input.accountId,
        candidateId: c.candidateId,
        policyVersionId: c.policyVersionId,
        decision: 'APPROVE',
        status: 'APPROVED',
        statusReason: null,
        principalId: auth.principalId,
        authorityGeneration: lock.authorityGeneration,
        validUntil: d.validUntil,
        decidedAt: now,
        statusAt: now,
        environment: 'SYNTHETIC',
        candidateHash: c.contentHash,
        action: c.side,
        quantity: c.quantity,
      };
      await tx.insertApproval(row);
      await tx.audit(auditInput(deps, auth, 'approve', input.accountId, 'approval', row.approvalId, 'ALLOWED', null, { candidate_id: c.candidateId, valid_until: new Date(d.validUntil).toISOString(), generation: String(lock.authorityGeneration) }));
      return { approvalId: row.approvalId, validUntil: d.validUntil, authorityGeneration: lock.authorityGeneration };
    }),
  );
}

export function denyCandidate(deps: ExecDeps, auth: OwnerAuth, input: { accountId: string; candidateId: string; reason: string }): Promise<{ approvalId: string }> {
  return auditRejection(deps, auth, 'deny', input.accountId, 'candidate', input.candidateId, () =>
    deps.oms.transact(async (tx) => {
      const lock = await tx.lockAccount(input.accountId);
      if (lock === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: input.accountId });
      const now = deps.clock.now();
      const record = await findCandidate(tx, input.accountId, input.candidateId);
      const eff = effectiveStatus(record, now);
      if (eff.status === 'EXPIRED') throw reject('CANDIDATE_EXPIRED', 'candidate already expired');
      if (eff.status === 'DENIED') throw reject('CANDIDATE_DENIED', 'candidate already denied');
      if (eff.status === 'CONSUMED') throw reject('CANDIDATE_CONSUMED', 'candidate already consumed');
      if (eff.status === 'INVALIDATED') throw reject('CANDIDATE_INVALIDATED', 'candidate was invalidated');
      if ((await tx.approvalsOfCandidate(input.candidateId)).some((a) => a.decision === 'APPROVE' && a.status === 'APPROVED')) {
        throw reject('APPROVAL_ALREADY_DECIDED', 'candidate has a live approval; revoke it first');
      }
      const c = record.candidate;
      const row: ApprovalRow = {
        approvalId: newId('APR'),
        accountId: input.accountId,
        candidateId: c.candidateId,
        policyVersionId: c.policyVersionId,
        decision: 'DENY',
        status: 'DENIED',
        statusReason: input.reason.slice(0, 200),
        principalId: auth.principalId,
        authorityGeneration: lock.authorityGeneration,
        validUntil: null,
        decidedAt: now,
        statusAt: now,
        environment: 'SYNTHETIC',
        candidateHash: c.contentHash,
        action: c.side,
        quantity: c.quantity,
      };
      await tx.insertApproval(row);
      await tx.setCandidateStatus(c.candidateId, ['ACTIVE'], 'DENIED', 'CANDIDATE_DENIED', now);
      await tx.audit(auditInput(deps, auth, 'deny', input.accountId, 'candidate', c.candidateId, 'ALLOWED', null, { approval_id: row.approvalId }));
      return { approvalId: row.approvalId };
    }),
  );
}

export function revokeApproval(deps: ExecDeps, auth: OwnerAuth, input: { accountId: string; approvalId: string }): Promise<{ approvalId: string }> {
  return auditRejection(deps, auth, 'revoke', input.accountId, 'approval', input.approvalId, () =>
    deps.oms.transact(async (tx) => {
      if ((await tx.lockAccount(input.accountId)) === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: input.accountId });
      const now = deps.clock.now();
      const a = await tx.approval(input.approvalId);
      if (a === undefined) throw reject('APPROVAL_NOT_FOUND', 'approval not found');
      if (a.accountId !== input.accountId) throw reject('ACCOUNT_MISMATCH', 'the approval belongs to another account');
      if (a.decision !== 'APPROVE') throw reject('INVALID_TRANSITION', 'a denial cannot be revoked');
      const t = checkApprovalTransition(a.status as 'APPROVED', 'REVOKED');
      if (!t.ok) throw reject(t.code, `approval is ${a.status}; it cannot be revoked`, { status: a.status });
      if (!(await tx.setApprovalStatus(a.approvalId, ['APPROVED'], 'REVOKED', 'APPROVAL_REVOKED', now))) throw reject('APPROVAL_ALREADY_CONSUMED', 'approval changed concurrently');
      await tx.setCandidateStatus(a.candidateId, ['ACTIVE'], 'INVALIDATED', 'APPROVAL_REVOKED', now);
      await tx.audit(auditInput(deps, auth, 'revoke', input.accountId, 'approval', a.approvalId, 'ALLOWED', null, { candidate_id: a.candidateId }));
      return { approvalId: a.approvalId };
    }),
  );
}
