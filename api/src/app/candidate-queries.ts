// 후보·판단 조회(읽기 전용). 저장된 후보에 만료를 반영한 상태와 승인 이력을 붙인다.
import { effectiveStatus, type CandidateRecord, type CandidateStatus } from '../domain/candidate.ts';
import type { ApprovalRecord, ApprovalStatus, DecisionRecord } from './ports.ts';
import { NotFoundError, type AppDeps } from './services.ts';

export interface CandidateView {
  readonly record: CandidateRecord;
  /** 만료 시각이 지났으면 저장값이 ACTIVE여도 EXPIRED. */
  readonly status: CandidateStatus;
  readonly statusReason: string | null;
  readonly approvals: readonly ApprovalRecord[];
  readonly approvalStatus: ApprovalStatus;
}

const FROM_CANDIDATE: Readonly<Record<Exclude<CandidateStatus, 'ACTIVE'>, ApprovalStatus>> = {
  EXPIRED: 'EXPIRED',
  INVALIDATED: 'INVALIDATED',
  DENIED: 'DENIED',
  CONSUMED: 'CONSUMED',
};

/** 후보가 ACTIVE일 때만 승인 상태를 따른다(결정 행이 없으면 PENDING). 그 밖에는 후보 상태가 곧 승인 상태다. */
function approvalStatusOf(status: CandidateStatus, approvals: readonly ApprovalRecord[]): ApprovalStatus {
  if (status !== 'ACTIVE') return FROM_CANDIDATE[status];
  const latest = [...approvals].sort((a, b) => b.decidedAt - a.decidedAt)[0];
  return latest === undefined ? 'PENDING' : latest.status;
}

function viewOf(rec: CandidateRecord, approvals: readonly ApprovalRecord[], now: number): CandidateView {
  const eff = effectiveStatus(rec, now);
  const mine = approvals.filter((a) => a.candidateId === rec.candidate.candidateId);
  return { record: rec, status: eff.status, statusReason: eff.reason, approvals: mine, approvalStatus: approvalStatusOf(eff.status, mine) };
}

/** 최신순(생성 시각 내림차순, 같으면 ID). status를 주면 그 상태만. */
export async function listCandidates(deps: AppDeps, accountId: string, status?: CandidateStatus): Promise<readonly CandidateView[]> {
  if ((await deps.store.account(accountId)) === undefined) throw new NotFoundError('account');
  const now = deps.clock.now();
  const [records, approvals] = await Promise.all([deps.store.candidates(accountId), deps.store.approvals(accountId)]);
  return records
    .map((r) => viewOf(r, approvals, now))
    .filter((v) => status === undefined || v.status === status)
    .sort((a, b) => b.record.candidate.createdAt - a.record.candidate.createdAt || (a.record.candidate.candidateId < b.record.candidate.candidateId ? -1 : 1));
}

export async function loadCandidate(deps: AppDeps, accountId: string, candidateId: string): Promise<CandidateView> {
  if ((await deps.store.account(accountId)) === undefined) throw new NotFoundError('account');
  const rec = await deps.store.candidate(accountId, candidateId);
  if (rec === undefined) throw new NotFoundError('candidate');
  return viewOf(rec, await deps.store.approvals(accountId), deps.clock.now());
}

/** 최신순. */
export async function listDecisions(deps: AppDeps, accountId: string): Promise<readonly DecisionRecord[]> {
  if ((await deps.store.account(accountId)) === undefined) throw new NotFoundError('account');
  return [...(await deps.store.decisions(accountId))].reverse();
}
