// 정책 유스케이스: 검증 · 변경 미리보기(diff + 영향) · 적용 · 이력 조회 · 이전 승인 제출 검사(FR-07·FR-08, AC-11·AC-12).
// 쓰기(적용)는 보호 CLI(qh policy apply)가 이 함수를 부른다. HTTP에는 쓰기 경로가 없다.
import { effectiveStatus } from '../domain/candidate.ts';
import { assertCashFloorWithinCash, assertPolicyInstruments, buildImpact, checkApprovalPolicyVersion, createPolicyVersion, diffPolicy, impactHash, parsePolicyContent, policyContentHash, type PolicyContent, type PolicyFieldChange, type PolicyImpact, type PolicyVersion } from '../domain/policy.ts';
import { replay } from '../domain/ledger.ts';
import { Decimal } from '../domain/decimal.ts';
import { DomainError, type DomainErrorCode } from '../domain/errors.ts';
import type { ApprovalStatus } from './ports.ts';
import { NotFoundError, type AppDeps } from './services.ts';

export type PolicyValidation =
  | { readonly ok: true; readonly content: PolicyContent; readonly contentHash: string }
  | { readonly ok: false; readonly code: DomainErrorCode; readonly message: string; readonly detail: Readonly<Record<string, string>> };

async function requireAccount(deps: AppDeps, accountId: string) {
  const a = await deps.store.account(accountId);
  if (a === undefined) throw new NotFoundError('account');
  return a;
}

/**
 * `qh policy validate`: 검증만 한다(변경 없음). 거부는 던지지 않고 이유 코드로 돌려준다.
 * 정적 규칙(parsePolicyContent) → 계좌·통화·종목 → 현금 하한 ≤ sleeve 총 현금(원장 기준) 순서다.
 */
export async function validatePolicy(deps: AppDeps, accountId: string, raw: unknown): Promise<PolicyValidation> {
  const account = await requireAccount(deps, accountId);
  try {
    const content = parsePolicyContent(raw);
    if (content.accountId !== accountId) throw new DomainError('ACCOUNT_MISMATCH', 'policy account_id differs from the target account', { account_id: content.accountId });
    if (!account.currencies.includes(content.sleeveCurrency)) {
      throw new DomainError('CURRENCY_MISMATCH', `account does not use ${content.sleeveCurrency}`, { currency: content.sleeveCurrency });
    }
    assertPolicyInstruments(content, deps.catalog);
    const cash = replay(await deps.store.ledgerAll(accountId)).cash.get(content.sleeveCurrency);
    assertCashFloorWithinCash(content, cash === undefined ? Decimal.ZERO : cash.settled.add(cash.unsettled));
    return { ok: true, content, contentHash: policyContentHash(content) };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, code: e.code, message: e.message, detail: e.detail };
    throw e;
  }
}

export interface PolicyChangePreview {
  readonly content: PolicyContent;
  readonly contentHash: string;
  readonly nextVersion: number;
  readonly supersedesVersionId: string | null;
  /** 활성 버전과 내용이 같다. 적용해도 새 버전은 생기지 않는다. */
  readonly unchanged: boolean;
  readonly diff: readonly PolicyFieldChange[];
  readonly impact: PolicyImpact;
  readonly impactHash: string;
}

function rejected(v: Extract<PolicyValidation, { ok: false }>): never {
  throw new DomainError(v.code, v.message.replace(/^[A-Z_]+: /, ''), { ...v.detail });
}

/** `qh policy diff`: 새 버전 hash · 필드 diff · 영향(활성 후보·승인 / 보존되는 주문·예약) · impact_hash. 변경 없음. */
export async function previewPolicyChange(deps: AppDeps, accountId: string, raw: unknown): Promise<PolicyChangePreview> {
  const v = await validatePolicy(deps, accountId, raw);
  if (!v.ok) return rejected(v);
  const history = await deps.store.policyHistory(accountId);
  const active = history.versions.find((x) => x.policyVersionId === history.activeVersionId) ?? null;
  const now = deps.clock.now();

  const [candidates, approvals, acceptedOrders, activeReservations] = await Promise.all([
    deps.store.candidates(accountId),
    deps.store.approvals(accountId),
    deps.store.acceptedOrderIds(accountId),
    deps.store.activeReservationIds(accountId),
  ]);
  const impact = buildImpact({
    activeCandidates: candidates.filter((r) => effectiveStatus(r, now).status === 'ACTIVE').map((r) => r.candidate.candidateId),
    liveApprovals: approvals.filter((a) => a.status === 'APPROVED').map((a) => a.approvalId),
    acceptedOrders,
    activeReservations,
  });
  return {
    content: v.content,
    contentHash: v.contentHash,
    nextVersion: history.versions.length + 1,
    supersedesVersionId: active?.policyVersionId ?? null,
    unchanged: active !== null && active.contentHash === v.contentHash,
    diff: diffPolicy(active?.content ?? null, v.content),
    impact,
    impactHash: impactHash(v.contentHash, active?.policyVersionId ?? null, impact),
  };
}

export interface PolicyApplyResult {
  readonly created: boolean;
  readonly version: PolicyVersion;
  readonly impact: PolicyImpact;
}

/**
 * `qh policy apply --confirm-impact`: 사용자가 미리 본 영향(impact_hash)과 지금 영향이 같을 때만 새 불변 버전을 만든다.
 * 거부되면(검증 실패·hash 불일치) 저장소는 그대로이고 이전 버전이 계속 활성이다.
 * 적용하면 활성 후보와 미소비 승인은 INVALIDATED, 접수 주문과 예약은 그대로다. 같은 내용이면 새 버전 없이 활성 버전을 돌려준다.
 */
export async function applyPolicy(deps: AppDeps, accountId: string, raw: unknown, confirmImpactHash: string): Promise<PolicyApplyResult> {
  const preview = await previewPolicyChange(deps, accountId, raw);
  const history = await deps.store.policyHistory(accountId);
  const active = history.versions.find((x) => x.policyVersionId === history.activeVersionId) ?? null;
  if (preview.unchanged && active !== null) return { created: false, version: active, impact: preview.impact };
  if (confirmImpactHash !== preview.impactHash) {
    throw new DomainError('POLICY_IMPACT_HASH_MISMATCH', 'the impact changed since it was shown; review the new impact and confirm again', { expected: preview.impactHash });
  }
  const now = deps.clock.now();
  const version = createPolicyVersion({
    previous: active,
    content: preview.content,
    now,
    change: { impact: preview.impact, impactHash: preview.impactHash, appliedAt: now, diff: preview.diff },
  });
  await deps.store.appendPolicyVersion(version, {
    invalidateCandidateIds: preview.impact.activeCandidates,
    invalidateApprovalIds: preview.impact.liveApprovals,
    at: now,
  });
  return { created: true, version, impact: preview.impact };
}

export interface PolicyList {
  /** 최신 버전이 먼저. */
  readonly versions: readonly PolicyVersion[];
  readonly activeVersionId: string | null;
}

export async function listPolicies(deps: AppDeps, accountId: string): Promise<PolicyList> {
  await requireAccount(deps, accountId);
  const h = await deps.store.policyHistory(accountId);
  return { versions: [...h.versions].reverse(), activeVersionId: h.activeVersionId };
}

export type SubmissionPolicyCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: ApprovalStatus; readonly code: 'APPROVAL_NOT_FOUND' | 'APPROVAL_INVALIDATED' | 'APPROVAL_POLICY_VERSION_STALE' | 'POLICY_NOT_ACTIVE' };

/** 새 제출 직전 검사(M4가 실행 재검사에서 부른다): 승인이 묶인 정책 버전이 지금 활성 버전이어야 한다. 이전 버전 승인은 거부된다. */
export async function checkApprovalForSubmission(deps: AppDeps, accountId: string, approvalId: string): Promise<SubmissionPolicyCheck> {
  await requireAccount(deps, accountId);
  const approval = (await deps.store.approvals(accountId)).find((a) => a.approvalId === approvalId);
  if (approval === undefined) return { ok: false, status: 'DENIED', code: 'APPROVAL_NOT_FOUND' };
  if (approval.status === 'INVALIDATED') return { ok: false, status: 'INVALIDATED', code: 'APPROVAL_INVALIDATED' };
  const history = await deps.store.policyHistory(accountId);
  const check = checkApprovalPolicyVersion(approval.policyVersionId, history.activeVersionId);
  return check.ok ? { ok: true } : { ok: false, status: check.status, code: check.code };
}
