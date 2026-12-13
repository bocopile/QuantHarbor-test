// 주문 관리(OMS) 저장소·브로커 포트(M4). 승인 소비·예약·주문 의도·감사/outbox는 한 트랜잭션(transact)에서만 바뀐다.
// 구현은 adapters/memory/oms.ts(DB 없이 시험)와 adapters/pg/oms.ts(실제 PostgreSQL) 둘이다 — 같은 시험을 둘에 돌린다.
import type { Candidate, CandidateStatus } from '../domain/candidate.ts';
import type { Instant } from '../domain/clock.ts';
import type { CurrencyCode, Decimal } from '../domain/decimal.ts';
import type { IngestDecision } from '../domain/ledger.ts';
import type { OrderStatus } from '../domain/order-state.ts';
import type { BrokerObservation } from '../domain/reconciliation.ts';
import type { AppendOutcome, ApprovalRecord, ApprovalStatus, Reservations, Store } from './ports.ts';

export type Side = 'BUY' | 'SELL';
export type SessionStatus = 'STOPPED' | 'ACTIVE' | 'RECOVERY_REQUIRED' | 'RECONCILING' | 'READY_TO_RESUME';

export interface SessionRow {
  readonly status: SessionStatus;
  readonly reasonCode: string | null;
  readonly changedBy: string;
  readonly changedAt: Instant;
}

/** 승인 결정 한 건(APPROVE 또는 DENY). 포트의 ApprovalRecord에 결속 값을 더한 것이다. */
export interface ApprovalRow extends ApprovalRecord {
  readonly environment: 'SYNTHETIC';
  readonly candidateHash: string;
  readonly action: Side;
  readonly quantity: bigint;
}

export interface IntentRow {
  readonly intentId: string;
  readonly clientOrderId: string;
  readonly approvalId: string;
  readonly candidateId: string;
  readonly accountId: string;
  readonly instrumentId: string;
  readonly side: Side;
  readonly quantity: bigint;
  readonly limitPrice: Decimal;
  readonly feeCap: Decimal;
  readonly currency: CurrencyCode;
  readonly status: OrderStatus;
  readonly filledQty: bigint;
  readonly statusReason: string | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
}

export interface ReservationRow {
  readonly reservationId: string;
  readonly intentId: string;
  readonly accountId: string;
  readonly kind: 'CASH' | 'POSITION';
  readonly currency: CurrencyCode | null;
  readonly amountInitial: Decimal | null;
  readonly amountRemaining: Decimal | null;
  readonly instrumentId: string | null;
  readonly qtyInitial: bigint | null;
  readonly qtyRemaining: bigint | null;
  readonly status: 'ACTIVE' | 'RELEASED';
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
}

export interface ReservationEventRow {
  readonly eventKind: 'RESERVE' | 'CONSUME_FILL' | 'RELEASE';
  readonly amountDelta: Decimal | null;
  readonly qtyDelta: bigint | null;
  readonly refId: string;
  readonly reasonCode: string | null;
  readonly at: Instant;
}

export type AttemptStatus = 'PREPARED' | 'SUBMITTING' | 'ACCEPTED' | 'REJECTED' | 'UNKNOWN' | 'NOT_RECEIVED';
export interface AttemptRow {
  readonly attemptId: string;
  readonly intentId: string;
  readonly status: AttemptStatus;
  readonly brokerOrderId: string | null;
  readonly errorCode: string | null;
  readonly preparedAt: Instant;
  readonly sentAt: Instant | null;
  readonly resolvedAt: Instant | null;
}

export interface BrokerOrderRow {
  readonly brokerOrderId: string;
  readonly intentId: string;
  readonly brokerStatus: string;
  readonly cumFilledQty: bigint;
  readonly leavesQty: bigint;
  readonly lastBrokerSeq: number;
  readonly observedAt: Instant;
}

export interface FillRow {
  readonly fillId: string;
  readonly brokerOrderId: string;
  readonly intentId: string;
  readonly accountId: string;
  readonly side: Side;
  readonly quantity: bigint;
  readonly price: Decimal;
  readonly fee: Decimal;
  readonly currency: CurrencyCode;
  readonly brokerSeq: number;
  readonly filledAt: Instant;
  readonly settleAt: Instant | null;
  readonly payloadHash: string;
  readonly appliedAt: Instant;
}

export type CancelStatus = 'REQUESTED' | 'CONFIRMED' | 'REJECTED' | 'UNKNOWN';
export interface CancelRow {
  readonly cancelId: string;
  readonly intentId: string;
  readonly requestedBy: string;
  readonly requestedAt: Instant;
  readonly status: CancelStatus;
  readonly resolvedAt: Instant | null;
}

export interface OutboxRow {
  readonly outboxId: string;
  readonly kind: 'SUBMIT_ORDER' | 'CANCEL_ORDER' | 'DELIVER_REPORT';
  readonly refId: string;
  readonly payload: Readonly<Record<string, string>>;
  readonly status: 'PENDING' | 'DISPATCHED' | 'DONE' | 'UNKNOWN' | 'FAILED';
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
}

export interface AuditInput {
  readonly occurredAt: Instant;
  readonly actorType: 'PRINCIPAL' | 'SYSTEM' | 'ANONYMOUS';
  readonly actorId: string | null;
  readonly action: string;
  readonly accountId: string | null;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly outcome: 'ALLOWED' | 'REJECTED' | 'INFO';
  readonly reasonCode: string | null;
  /** 토큰·비밀값 금지. 문자열 값만. */
  readonly details: Readonly<Record<string, string>>;
}

export interface AuditRow extends AuditInput {
  readonly seq: number;
}

export interface BrokerCallRow {
  readonly op: 'SUBMIT' | 'QUERY' | 'CANCEL' | 'SNAPSHOT' | 'FILLS';
  readonly accountId: string | null;
  readonly clientOrderId: string | null;
  readonly requestHash: string | null;
  readonly outcome: 'OK' | 'REJECTED' | 'TIMEOUT' | 'LOST_RESPONSE' | 'ERROR';
  readonly errorCode: string | null;
  readonly startedAt: Instant;
  readonly finishedAt: Instant | null;
}

export interface ReportRow {
  readonly reportId: string;
  readonly accountId: string;
  readonly tradingDate: string;
  readonly finality: 'PROVISIONAL' | 'FINAL';
  readonly reconId: string | null;
  readonly content: Readonly<Record<string, unknown>>;
  readonly contentHash: string;
  /** 전달된 보고 JSON 파일 경로. 전달하지 못했으면 null. */
  readonly filePath: string | null;
  readonly deliveryStatus: 'DELIVERED' | 'FAILED' | 'UNKNOWN';
  readonly createdAt: Instant;
}

export interface IntentPatch {
  readonly status?: OrderStatus;
  readonly filledQty?: bigint;
  readonly statusReason?: string | null;
  readonly updatedAt: Instant;
}

export interface AttemptPatch {
  readonly status?: AttemptStatus;
  readonly brokerOrderId?: string | null;
  readonly errorCode?: string | null;
  readonly sentAt?: Instant | null;
  readonly resolvedAt?: Instant | null;
}

export interface ReservationPatch {
  readonly amountRemaining?: Decimal | null;
  readonly qtyRemaining?: bigint | null;
  readonly status?: 'ACTIVE' | 'RELEASED';
  readonly updatedAt: Instant;
}

/** 한 트랜잭션 안의 작업. 읽기(store)와 쓰기가 같은 스냅샷을 본다. */
export interface OmsTx {
  /** 같은 트랜잭션 안의 읽기 뷰(원장·시세·정책·후보·대사). */
  readonly store: Store;
  /** 계좌 행을 잠그고(SELECT … FOR UPDATE) 현재 권한 세대를 돌려준다. 계좌가 없으면 undefined. */
  lockAccount(accountId: string): Promise<{ readonly authorityGeneration: number } | undefined>;

  session(): Promise<SessionRow | undefined>;
  setSession(row: SessionRow): Promise<void>;

  approval(approvalId: string): Promise<ApprovalRow | undefined>;
  approvalsOfCandidate(candidateId: string): Promise<readonly ApprovalRow[]>;
  insertApproval(row: ApprovalRow): Promise<void>;
  /** 조건부 갱신(WHERE status IN from). 바뀐 행이 있으면 true — 동시에 둘이 소비해도 하나만 true다. */
  setApprovalStatus(approvalId: string, from: readonly ApprovalStatus[], to: ApprovalStatus, reason: string | null, at: Instant): Promise<boolean>;
  setCandidateStatus(candidateId: string, from: readonly CandidateStatus[], to: CandidateStatus, reason: string | null, at: Instant): Promise<boolean>;

  intent(intentId: string): Promise<IntentRow | undefined>;
  intents(accountId: string): Promise<readonly IntentRow[]>;
  insertIntent(row: IntentRow): Promise<void>;
  updateIntent(intentId: string, patch: IntentPatch): Promise<void>;

  reservation(intentId: string): Promise<ReservationRow | undefined>;
  insertReservation(row: ReservationRow): Promise<void>;
  updateReservation(intentId: string, patch: ReservationPatch): Promise<void>;
  reservationEvents(intentId: string): Promise<readonly ReservationEventRow[]>;
  /** (예약, 종류, ref)가 같으면 한 번만 남는다. 새로 남았으면 true. */
  addReservationEvent(intentId: string, e: ReservationEventRow): Promise<boolean>;

  attempt(intentId: string): Promise<AttemptRow | undefined>;
  insertAttempt(row: AttemptRow): Promise<void>;
  updateAttempt(intentId: string, patch: AttemptPatch): Promise<void>;

  brokerOrder(intentId: string): Promise<BrokerOrderRow | undefined>;
  upsertBrokerOrder(row: BrokerOrderRow): Promise<void>;

  fill(fillId: string): Promise<FillRow | undefined>;
  fills(intentId: string): Promise<readonly FillRow[]>;
  insertFill(row: FillRow): Promise<void>;

  cancels(intentId: string): Promise<readonly CancelRow[]>;
  insertCancel(row: CancelRow): Promise<void>;
  updateCancel(cancelId: string, patch: { readonly status: CancelStatus; readonly resolvedAt: Instant | null }): Promise<void>;

  insertOutbox(row: OutboxRow): Promise<void>;
  audit(input: AuditInput): Promise<void>;
  /** 이 트랜잭션 안에서 원장에 붙인다(체결 → TRADE·FEE 사건). */
  appendLedger(accountId: string, decide: (existing: readonly import('../domain/ledger.ts').LedgerEvent[], reservations: Reservations) => IngestDecision): Promise<AppendOutcome>;
  setBrokerObservation(accountId: string, o: BrokerObservation): Promise<void>;
  insertReport(row: ReportRow): Promise<void>;
}

export interface OwnerTokenInfo {
  readonly principalId: string;
  readonly role: 'OWNER' | 'VIEWER';
  readonly accountIds: readonly string[];
}

export interface OmsStore {
  readonly kind: 'memory' | 'postgres';
  /** 읽기·쓰기 트랜잭션. fn이 던지면 아무것도 남지 않는다. */
  transact<T>(fn: (tx: OmsTx) => Promise<T>): Promise<T>;
  /** 읽기 전용 스냅샷. */
  read<T>(fn: (tx: OmsTx) => Promise<T>): Promise<T>;

  /** 트랜잭션 밖에서 바로 남기는 감사(거부·인증 실패는 롤백과 무관하게 남아야 한다). */
  audit(input: AuditInput): Promise<void>;
  audits(accountId?: string): Promise<readonly AuditRow[]>;
  /** 합성 브로커 호출 기록(AC-19: 모든 호출). 트랜잭션과 무관하게 바로 남긴다. */
  logBrokerCall(row: BrokerCallRow): Promise<void>;
  brokerCalls(filter?: { readonly op?: BrokerCallRow['op']; readonly clientOrderId?: string }): Promise<readonly BrokerCallRow[]>;

  clockState(): Promise<Instant | undefined>;
  setClockState(at: Instant): Promise<void>;

  /** 프로세스 시작 시: SUBMITTING에서 멈춘 주문을 UNKNOWN으로 바꾸고 세션을 RECOVERY_REQUIRED로 둔다. 바뀐 주문 ID를 돌려준다. */
  recoverInterrupted(at: Instant): Promise<readonly string[]>;
  reports(accountId: string): Promise<readonly ReportRow[]>;

  // 인증·권한(관리)
  ownerPrincipalFor(accountId: string): Promise<{ readonly principalId: string; readonly authorityGeneration: number } | undefined>;
  principalBySha(sha256: string): Promise<OwnerTokenInfo | undefined>;
  /** 새 OWNER 토큰으로 바꾸고 그 계좌의 권한 세대를 +1, 그 세대 이전 APPROVED 승인을 INVALIDATED로 바꾼다. 새 세대를 돌려준다. */
  rotateOwner(accountId: string, principalId: string, newSha256: string, at: Instant): Promise<{ readonly authorityGeneration: number; readonly invalidatedApprovalIds: readonly string[] }>;
  addViewer(sha256: string, accountIds: readonly string[], at: Instant): Promise<{ readonly principalId: string; readonly addedAccounts: readonly string[]; readonly created: boolean }>;
  revokeViewer(sha256: string, at: Instant): Promise<{ readonly principalId: string } | undefined>;
}

// ------------------------------------------------------------------ 브로커 포트(단일 egress)

export type BrokerFaultKind = 'TIMEOUT' | 'LOST_RESPONSE' | 'RATE_LIMIT' | 'AUTH_ERROR';

/** 브로커 호출이 실패했다. 제출이면 접수 여부를 알 수 없다(UNKNOWN). */
export class BrokerFault extends Error {
  readonly kind: BrokerFaultKind;
  constructor(kind: BrokerFaultKind) {
    super(`broker fault: ${kind}`);
    this.name = 'BrokerFault';
    this.kind = kind;
  }
}

export interface SubmitRequest {
  readonly clientOrderId: string;
  readonly accountId: string;
  readonly instrumentId: string;
  readonly side: Side;
  readonly quantity: bigint;
  readonly limitPrice: Decimal;
  readonly currency: CurrencyCode;
}

export type SubmitResult = { readonly kind: 'ACCEPTED'; readonly brokerOrderId: string } | { readonly kind: 'REJECTED'; readonly reason: string };

export interface BrokerFill {
  readonly fillId: string;
  readonly quantity: bigint;
  readonly price: Decimal;
  readonly fee: Decimal;
  readonly brokerSeq: number;
  readonly filledAt: Instant;
}

export type BrokerOrderStatus = 'ACCEPTED' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCEL_PENDING' | 'CANCELED' | 'REJECTED';

export interface BrokerOrderView {
  readonly brokerOrderId: string;
  readonly status: BrokerOrderStatus;
  readonly cumFilledQty: bigint;
  readonly lastBrokerSeq: number;
  /** 지금까지 통보된 체결(중복·역순일 수 있다). */
  readonly fills: readonly BrokerFill[];
}

export type CancelAck = { readonly kind: 'PENDING' } | { readonly kind: 'REJECTED'; readonly reason: string };

/** 유일한 외부 호출 경계. 구현은 합성 브로커 하나뿐이다(adapters/broker/synthetic.ts). */
export interface BrokerPort {
  submit(req: SubmitRequest): Promise<SubmitResult>;
  /** 주문 조회. 브로커가 모르는 주문이면 null(= 접수되지 않았다). */
  queryOrder(clientOrderId: string, accountId: string): Promise<BrokerOrderView | null>;
  cancel(clientOrderId: string, accountId: string): Promise<CancelAck>;
  snapshot(accountId: string): Promise<BrokerObservation>;
}

export type { Candidate };
