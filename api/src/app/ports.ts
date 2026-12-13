// 저장소 포트(ADR-05). 유스케이스는 이 인터페이스만 안다. 구현은 adapters/memory(M2)와 PostgreSQL(M4) 둘이다.
// 원장에는 append만 있다 — 수정·삭제 메서드는 포트에 없다(CORE-02, AC-6).
import type { Candidate, CandidateRecord } from '../domain/candidate.ts';
import type { Instant } from '../domain/clock.ts';
import type { CurrencyCode, Decimal, FxRate } from '../domain/decimal.ts';
import type { IngestDecision, LedgerEvent } from '../domain/ledger.ts';
import type { QuoteObservation } from '../domain/market-data.ts';
import type { PolicyVersion } from '../domain/policy.ts';
import type { BandDecision } from '../domain/rebalance.ts';
import type { BrokerObservation, ReconResult } from '../domain/reconciliation.ts';

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'REVOKED' | 'EXPIRED' | 'INVALIDATED' | 'CONSUMED';

/** 승인 기록(계약 CandidateDetail.approvals). 승인을 만드는 것은 M4(보호 CLI)이고 M3는 읽고 무효화만 한다. */
export interface ApprovalRecord {
  readonly approvalId: string;
  readonly accountId: string;
  readonly candidateId: string;
  /** 승인이 묶인 정책 버전. 활성 버전과 다르면 제출할 수 없다. */
  readonly policyVersionId: string;
  readonly decision: 'APPROVE' | 'DENY';
  readonly status: ApprovalStatus;
  readonly statusReason: string | null;
  readonly principalId: string;
  readonly authorityGeneration: number;
  readonly validUntil: Instant | null;
  readonly decidedAt: Instant;
  readonly statusAt: Instant;
}

export interface PolicyHistory {
  /** version 오름차순. */
  readonly versions: readonly PolicyVersion[];
  readonly activeVersionId: string | null;
}

/** 한 slot의 리밸런싱 판단(계약 RebalanceDecision). 같은 결과면 같은 decision_id라 한 번만 남는다. */
export interface DecisionRecord {
  readonly decisionId: string;
  readonly accountId: string;
  readonly policyVersionId: string;
  readonly slotStart: Instant;
  readonly trigger: 'BAND' | 'MANUAL';
  readonly outcome: BandDecision;
  readonly ledgerSeq: number;
  readonly marketSnapshotHash: string;
  readonly candidateIds: readonly string[];
  readonly createdAt: Instant;
}

export interface PolicyEffects {
  /** 새 버전 적용으로 INVALIDATED가 되는 후보·승인. */
  readonly invalidateCandidateIds: readonly string[];
  readonly invalidateApprovalIds: readonly string[];
  readonly at: Instant;
}

export type StoreKind = 'memory' | 'postgres';

export interface AccountRecord {
  readonly accountId: string;
  readonly displayName: string;
  readonly currencies: readonly CurrencyCode[];
  /** 통화별 현금 하한. M3 이후에는 활성 정책이 정한다. 없는 통화는 하한을 모른다. */
  readonly cashFloor: Readonly<Partial<Record<CurrencyCode, Decimal>>>;
}

export interface Principal {
  readonly principalId: string;
  readonly role: 'OWNER' | 'VIEWER';
  /** 열람할 수 있는 계좌. */
  readonly accountIds: ReadonlySet<string>;
}

/** 활성 주문이 잡아 둔 자원(M4가 채운다). */
export interface Reservations {
  readonly cash: ReadonlyMap<CurrencyCode, Decimal>;
  readonly quantity: ReadonlyMap<string, bigint>;
}

export interface StoreHealth {
  /** 저장소에 닿는가. */
  readonly up: boolean;
  /** 적용된 마지막 마이그레이션 ID. memory는 null. */
  readonly migration: string | null;
  /** PostgreSQL 서버 버전(`SHOW server_version`). memory는 없다. */
  readonly serverVersion?: string | null;
  /** 디스크에 적용 안 된 마이그레이션이 남았다. true면 서비스는 준비되지 않았다(MIGRATION_PENDING). */
  readonly migrationPending?: boolean;
}

export interface LedgerPage {
  readonly events: readonly LedgerEvent[];
  /** 이 계좌 원장의 마지막 seq(페이지와 무관). 사건이 없으면 0. */
  readonly lastSeq: number;
  readonly hasMore: boolean;
}

export interface AppendOutcome {
  readonly created: boolean;
  readonly event: LedgerEvent;
}

export interface Store {
  readonly kind: StoreKind;
  /** 응답 source_ref에 쓰는 원천 이름. */
  readonly sourceRef: string;

  health(): Promise<StoreHealth>;

  accounts(): Promise<readonly AccountRecord[]>;
  account(accountId: string): Promise<AccountRecord | undefined>;

  /** seq 오름차순. afterSeq보다 큰 사건을 limit개까지. */
  ledgerPage(accountId: string, afterSeq: number, limit: number): Promise<LedgerPage>;
  ledgerAll(accountId: string): Promise<readonly LedgerEvent[]>;
  /**
   * 한 번에 읽고 결정하고 붙인다(원자적). decide가 던지면 아무것도 붙지 않는다.
   * decide가 DUPLICATE를 돌려주면 붙이지 않고 기존 사건을 돌려준다.
   */
  appendLedger(accountId: string, decide: (existing: readonly LedgerEvent[], reservations: Reservations) => IngestDecision): Promise<AppendOutcome>;

  reservations(accountId: string): Promise<Reservations>;

  quote(instrumentId: string): Promise<QuoteObservation | undefined>;
  /** 검증된(VERIFIED) 환율만. */
  verifiedFx(): Promise<readonly FxRate[]>;

  brokerObservation(accountId: string): Promise<BrokerObservation | undefined>;
  latestReconciliation(accountId: string): Promise<ReconResult | undefined>;
  /** 대사 실행 이력(오래된 것부터). */
  reconciliations(accountId: string): Promise<readonly ReconResult[]>;
  saveReconciliation(result: ReconResult): Promise<void>;

  policyHistory(accountId: string): Promise<PolicyHistory>;
  /**
   * 새 정책 버전을 붙이고 활성으로 바꾸며, 영향 목록의 후보·승인을 INVALIDATED로 바꾼다(한 번에).
   * 이전 버전은 지우거나 고치지 않는다. 버전 번호가 다음 번호가 아니거나 supersedes가 현재 활성과 다르면 던진다(경합).
   */
  appendPolicyVersion(version: PolicyVersion, effects: PolicyEffects): Promise<void>;

  candidates(accountId: string): Promise<readonly CandidateRecord[]>;
  candidate(accountId: string, candidateId: string): Promise<CandidateRecord | undefined>;
  /** 같은 candidate_id가 있으면 새로 만들지 않고 기존 후보를 그대로 돌려준다(INSERT … ON CONFLICT DO NOTHING). */
  putCandidateIfAbsent(candidate: Candidate): Promise<{ readonly created: boolean; readonly record: CandidateRecord }>;

  /** 같은 decision_id가 있으면 기존 것을 돌려준다. */
  putDecisionIfAbsent(decision: DecisionRecord): Promise<DecisionRecord>;
  /** 생성 시각 오름차순. */
  decisions(accountId: string): Promise<readonly DecisionRecord[]>;

  approvals(accountId: string): Promise<readonly ApprovalRecord[]>;
  /** 접수된 주문 ID(M4). 정책이 바뀌어도 보존된다. */
  acceptedOrderIds(accountId: string): Promise<readonly string[]>;
  /** 활성 예약 ID(M4). 정책이 바뀌어도 보존된다. */
  activeReservationIds(accountId: string): Promise<readonly string[]>;

  /** 토큰 원문이 아니라 sha256(hex)로 찾는다. 회수된 주체는 돌려주지 않는다. */
  findPrincipalByTokenSha256(sha256: string): Promise<Principal | undefined>;
}

export interface Clock {
  now(): Instant;
}
