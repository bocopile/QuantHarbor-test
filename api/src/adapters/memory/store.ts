// 메모리 저장소(ADR-05). DB 없이 domain·유스케이스·HTTP를 시험하고, DATABASE_URL이 없을 때 서버가 쓴다.
// 프로세스가 끝나면 사라지므로 health는 항상 PROVISIONAL이다. 사건은 얼려서 붙이고 수정·삭제 경로가 없다.
import { createHash } from 'node:crypto';
import type {
  AccountRecord,
  ApprovalRecord,
  AppendOutcome,
  DecisionRecord,
  PolicyEffects,
  PolicyHistory,
  LedgerPage,
  Principal,
  Reservations,
  Store,
  StoreHealth,
} from '../../app/ports.ts';
import { newRecord, type Candidate, type CandidateRecord } from '../../domain/candidate.ts';
import { Decimal, type CurrencyCode, type FxRate } from '../../domain/decimal.ts';
import { cloneOmsState, newOmsState, type MemoryOmsState } from './oms-state.ts';
import type { PolicyVersion } from '../../domain/policy.ts';
import type { LedgerEvent, IngestDecision } from '../../domain/ledger.ts';
import type { QuoteObservation } from '../../domain/market-data.ts';
import type { BrokerObservation, ReconResult } from '../../domain/reconciliation.ts';

export function sha256OfToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const EMPTY_RESERVATIONS: Reservations = { cash: new Map(), quantity: new Map() };

interface PrincipalRow {
  principal: Principal;
  revoked: boolean;
}

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  readonly sourceRef = 'memory:core-v1';

  private readonly accountRows = new Map<string, AccountRecord>();
  private readonly ledger = new Map<string, readonly LedgerEvent[]>();
  private readonly cashReserved = new Map<string, Map<CurrencyCode, Decimal>>();
  private readonly qtyReserved = new Map<string, Map<string, bigint>>();
  private readonly quoteRows = new Map<string, QuoteObservation>();
  private readonly fxRows: FxRate[] = [];
  private readonly brokerRows = new Map<string, BrokerObservation>();
  private readonly reconRows = new Map<string, ReconResult[]>();
  private readonly principals = new Map<string, PrincipalRow>();
  private readonly policyRows = new Map<string, { versions: readonly PolicyVersion[]; activeVersionId: string | null }>();
  private readonly candidateRows = new Map<string, CandidateRecord[]>();
  private readonly decisionRows = new Map<string, DecisionRecord[]>();
  private readonly approvalRows = new Map<string, ApprovalRecord[]>();
  private readonly orderRows = new Map<string, string[]>();
  private readonly reservationRows = new Map<string, string[]>();
  /** 주문 관리(M4) 상태. 롤백은 snapshotAll/restoreAll이 이 필드째 되돌린다. */
  oms: MemoryOmsState = newOmsState();

  // ------------------------------------------------------------ Store 포트

  health(): Promise<StoreHealth> {
    return Promise.resolve({ up: true, migration: null });
  }

  accounts(): Promise<readonly AccountRecord[]> {
    return Promise.resolve([...this.accountRows.values()]);
  }

  account(accountId: string): Promise<AccountRecord | undefined> {
    return Promise.resolve(this.accountRows.get(accountId));
  }

  ledgerPage(accountId: string, afterSeq: number, limit: number): Promise<LedgerPage> {
    const all = this.ledger.get(accountId) ?? [];
    const rest = all.filter((e) => e.seq > afterSeq);
    return Promise.resolve({ events: rest.slice(0, limit), lastSeq: all.length, hasMore: rest.length > limit });
  }

  ledgerAll(accountId: string): Promise<readonly LedgerEvent[]> {
    return Promise.resolve(this.ledger.get(accountId) ?? []);
  }

  appendLedger(accountId: string, decide: (existing: readonly LedgerEvent[], reservations: Reservations) => IngestDecision): Promise<AppendOutcome> {
    // 동기 구간이라 읽기·결정·붙이기 사이에 다른 요청이 끼어들 수 없다.
    try {
      const existing = this.ledger.get(accountId) ?? [];
      const decision = decide(existing, this.reservationsSync(accountId));
      if (decision.kind === 'DUPLICATE') return Promise.resolve({ created: false, event: decision.existing });
      const event: LedgerEvent = Object.freeze({ ...decision.event, seq: existing.length + 1 });
      this.ledger.set(accountId, Object.freeze([...existing, event]));
      return Promise.resolve({ created: true, event });
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }

  reservations(accountId: string): Promise<Reservations> {
    return Promise.resolve(this.reservationsSync(accountId));
  }

  quote(instrumentId: string): Promise<QuoteObservation | undefined> {
    return Promise.resolve(this.quoteRows.get(instrumentId));
  }

  verifiedFx(): Promise<readonly FxRate[]> {
    return Promise.resolve([...this.fxRows]);
  }

  brokerObservation(accountId: string): Promise<BrokerObservation | undefined> {
    return Promise.resolve(this.brokerRows.get(accountId));
  }

  reconciliations(accountId: string): Promise<readonly ReconResult[]> {
    return Promise.resolve([...(this.reconRows.get(accountId) ?? [])]);
  }

  latestReconciliation(accountId: string): Promise<ReconResult | undefined> {
    const rows = this.reconRows.get(accountId) ?? [];
    return Promise.resolve(rows[rows.length - 1]);
  }

  saveReconciliation(result: ReconResult): Promise<void> {
    const rows = this.reconRows.get(result.accountId) ?? [];
    this.reconRows.set(result.accountId, [...rows, Object.freeze(result)]);
    return Promise.resolve();
  }

  policyHistory(accountId: string): Promise<PolicyHistory> {
    const row = this.policyRows.get(accountId);
    return Promise.resolve({ versions: row?.versions ?? [], activeVersionId: row?.activeVersionId ?? null });
  }

  appendPolicyVersion(version: PolicyVersion, effects: PolicyEffects): Promise<void> {
    // 동기 구간이라 확인과 붙이기 사이에 다른 요청이 끼어들 수 없다.
    const row = this.policyRows.get(version.accountId) ?? { versions: [], activeVersionId: null };
    if (version.version !== row.versions.length + 1 || version.supersedesVersionId !== row.activeVersionId) {
      return Promise.reject(new Error('policy version conflict: another version was applied first'));
    }
    this.policyRows.set(version.accountId, { versions: Object.freeze([...row.versions, version]), activeVersionId: version.policyVersionId });
    const cands = this.candidateRows.get(version.accountId) ?? [];
    const cids = new Set(effects.invalidateCandidateIds);
    this.candidateRows.set(
      version.accountId,
      cands.map((r) => (cids.has(r.candidate.candidateId) ? Object.freeze({ ...r, status: 'INVALIDATED' as const, statusReason: 'POLICY_VERSION_CHANGED', statusAt: effects.at }) : r)),
    );
    const apps = this.approvalRows.get(version.accountId) ?? [];
    const aids = new Set(effects.invalidateApprovalIds);
    this.approvalRows.set(
      version.accountId,
      apps.map((a) => (aids.has(a.approvalId) ? Object.freeze({ ...a, status: 'INVALIDATED' as const, statusReason: 'APPROVAL_POLICY_VERSION_STALE', statusAt: effects.at }) : a)),
    );
    return Promise.resolve();
  }

  candidates(accountId: string): Promise<readonly CandidateRecord[]> {
    return Promise.resolve([...(this.candidateRows.get(accountId) ?? [])]);
  }

  candidate(accountId: string, candidateId: string): Promise<CandidateRecord | undefined> {
    return Promise.resolve((this.candidateRows.get(accountId) ?? []).find((r) => r.candidate.candidateId === candidateId));
  }

  putCandidateIfAbsent(candidate: Candidate): Promise<{ readonly created: boolean; readonly record: CandidateRecord }> {
    const rows = this.candidateRows.get(candidate.accountId) ?? [];
    const existing = rows.find((r) => r.candidate.candidateId === candidate.candidateId);
    if (existing !== undefined) return Promise.resolve({ created: false, record: existing });
    const record = newRecord(candidate);
    this.candidateRows.set(candidate.accountId, [...rows, record]);
    return Promise.resolve({ created: true, record });
  }

  putDecisionIfAbsent(decision: DecisionRecord): Promise<DecisionRecord> {
    const rows = this.decisionRows.get(decision.accountId) ?? [];
    const existing = rows.find((d) => d.decisionId === decision.decisionId);
    if (existing !== undefined) return Promise.resolve(existing);
    const stored = Object.freeze(decision);
    this.decisionRows.set(decision.accountId, [...rows, stored]);
    return Promise.resolve(stored);
  }

  decisions(accountId: string): Promise<readonly DecisionRecord[]> {
    return Promise.resolve([...(this.decisionRows.get(accountId) ?? [])]);
  }

  approvals(accountId: string): Promise<readonly ApprovalRecord[]> {
    return Promise.resolve([...(this.approvalRows.get(accountId) ?? [])]);
  }

  acceptedOrderIds(accountId: string): Promise<readonly string[]> {
    const live = [...this.oms.intents.values()]
      .filter((i) => i.accountId === accountId && ['SUBMITTING', 'UNKNOWN', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_PENDING'].includes(i.status))
      .map((i) => i.intentId);
    return Promise.resolve([...(this.orderRows.get(accountId) ?? []), ...live]);
  }

  activeReservationIds(accountId: string): Promise<readonly string[]> {
    const live = [...this.oms.reservations.values()].filter((r) => r.accountId === accountId && r.status === 'ACTIVE').map((r) => r.reservationId);
    return Promise.resolve([...(this.reservationRows.get(accountId) ?? []), ...live]);
  }

  findPrincipalByTokenSha256(sha256: string): Promise<Principal | undefined> {
    const row = this.principals.get(sha256);
    return Promise.resolve(row === undefined || row.revoked ? undefined : row.principal);
  }

  // ------------------------------------------------------------ 시험·시드용(포트 밖)

  addAccount(account: AccountRecord): void {
    this.accountRows.set(account.accountId, account);
    if (!this.ledger.has(account.accountId)) this.ledger.set(account.accountId, []);
  }

  /** M4 주문이 잡을 예약을 대신하는 시험용 입구. 0으로 두면 예약 없음. */
  setCashReservation(accountId: string, currency: CurrencyCode, amount: Decimal): void {
    const m = this.cashReserved.get(accountId) ?? new Map<CurrencyCode, Decimal>();
    m.set(currency, amount);
    this.cashReserved.set(accountId, m);
  }

  setQuantityReservation(accountId: string, instrumentId: string, quantity: bigint): void {
    const m = this.qtyReserved.get(accountId) ?? new Map<string, bigint>();
    m.set(instrumentId, quantity);
    this.qtyReserved.set(accountId, m);
  }

  /** M4 승인이 만들 기록을 대신하는 시험용 입구. */
  addApproval(approval: ApprovalRecord): void {
    this.approvalRows.set(approval.accountId, [...(this.approvalRows.get(approval.accountId) ?? []), Object.freeze(approval)]);
  }

  /** M4 주문이 만들 접수 주문 ID를 대신하는 시험용 입구. */
  addAcceptedOrder(accountId: string, orderId: string): void {
    this.orderRows.set(accountId, [...(this.orderRows.get(accountId) ?? []), orderId]);
  }

  /** M4 예약이 만들 예약 ID를 대신하는 시험용 입구. */
  addActiveReservation(accountId: string, reservationId: string): void {
    this.reservationRows.set(accountId, [...(this.reservationRows.get(accountId) ?? []), reservationId]);
  }

  putQuote(observation: QuoteObservation): void {
    this.quoteRows.set(observation.instrumentId, observation);
  }

  removeQuote(instrumentId: string): void {
    this.quoteRows.delete(instrumentId);
  }

  addVerifiedFx(rate: FxRate): void {
    this.fxRows.push(rate);
  }

  setBrokerObservation(accountId: string, observation: BrokerObservation | undefined): void {
    if (observation === undefined) this.brokerRows.delete(accountId);
    else this.brokerRows.set(accountId, observation);
  }

  /** 토큰 원문이 아니라 sha256만 저장한다. */
  addPrincipal(tokenSha256: string, principal: Principal): void {
    this.principals.set(tokenSha256, { principal, revoked: false });
  }

  /** 이미 등록된 주체가 읽을 수 있는 계좌를 더한다(데모 계좌용). */
  grantAccounts(tokenSha256: string, accountIds: readonly string[]): void {
    const row = this.principals.get(tokenSha256);
    if (row !== undefined) row.principal = { ...row.principal, accountIds: new Set([...row.principal.accountIds, ...accountIds]) };
  }

  revokePrincipal(tokenSha256: string): void {
    const row = this.principals.get(tokenSha256);
    if (row !== undefined) row.revoked = true;
  }

  private reservationsSync(accountId: string): Reservations {
    const cash = new Map(this.cashReserved.get(accountId) ?? []);
    const quantity = new Map(this.qtyReserved.get(accountId) ?? []);
    let any = cash.size > 0 || quantity.size > 0;
    for (const r of this.oms.reservations.values()) {
      if (r.accountId !== accountId || r.status !== 'ACTIVE') continue;
      any = true;
      if (r.kind === 'CASH' && r.currency !== null && r.amountRemaining !== null) cash.set(r.currency, (cash.get(r.currency) ?? Decimal.ZERO).add(r.amountRemaining));
      if (r.kind === 'POSITION' && r.instrumentId !== null && r.qtyRemaining !== null) quantity.set(r.instrumentId, (quantity.get(r.instrumentId) ?? 0n) + r.qtyRemaining);
    }
    return any ? { cash, quantity } : EMPTY_RESERVATIONS;
  }

  // ------------------------------------------------------------ 트랜잭션 롤백(메모리 OMS)

  /** 지금 상태의 복사본. 값은 갈아 끼우는 방식이라 컨테이너만 복사한다. */
  snapshotAll(): MemorySnapshot {
    return {
      accountRows: new Map(this.accountRows),
      ledger: new Map(this.ledger),
      cashReserved: new Map([...this.cashReserved].map(([k, v]) => [k, new Map(v)])),
      qtyReserved: new Map([...this.qtyReserved].map(([k, v]) => [k, new Map(v)])),
      quoteRows: new Map(this.quoteRows),
      brokerRows: new Map(this.brokerRows),
      reconRows: new Map(this.reconRows),
      principals: new Map([...this.principals].map(([k, v]) => [k, { ...v }])),
      policyRows: new Map(this.policyRows),
      candidateRows: new Map(this.candidateRows),
      decisionRows: new Map(this.decisionRows),
      approvalRows: new Map(this.approvalRows),
      oms: cloneOmsState(this.oms),
    };
  }

  restoreAll(s: MemorySnapshot): void {
    const swap = <K, V>(target: Map<K, V>, from: Map<K, V>): void => {
      target.clear();
      for (const [k, v] of from) target.set(k, v);
    };
    swap(this.accountRows, s.accountRows);
    swap(this.ledger, s.ledger);
    swap(this.cashReserved, s.cashReserved);
    swap(this.qtyReserved, s.qtyReserved);
    swap(this.quoteRows, s.quoteRows);
    swap(this.brokerRows, s.brokerRows);
    swap(this.reconRows, s.reconRows);
    swap(this.principals, s.principals);
    swap(this.policyRows, s.policyRows);
    swap(this.candidateRows, s.candidateRows);
    swap(this.decisionRows, s.decisionRows);
    swap(this.approvalRows, s.approvalRows);
    // 감사·브로커 호출 기록·시계는 트랜잭션 밖에서도 쓰이므로(다른 요청이 그 사이에 남긴 기록) 롤백이 되돌리지 않는다.
    const live = this.oms;
    this.oms = s.oms;
    this.oms.audits = live.audits;
    this.oms.brokerCalls = live.brokerCalls;
    this.oms.clock = live.clock;
  }

  // ------------------------------------------------------------ OMS 입구(adapters/memory/oms.ts가 쓴다)

  replaceApprovals(accountId: string, rows: readonly ApprovalRecord[]): void {
    this.approvalRows.set(accountId, [...rows]);
  }

  replaceCandidate(accountId: string, record: CandidateRecord): void {
    const rows = this.candidateRows.get(accountId) ?? [];
    this.candidateRows.set(
      accountId,
      rows.map((r) => (r.candidate.candidateId === record.candidate.candidateId ? record : r)),
    );
  }

  principalEntries(): { readonly sha256: string; readonly principal: Principal; readonly revoked: boolean }[] {
    return [...this.principals].map(([sha256, r]) => ({ sha256, principal: r.principal, revoked: r.revoked }));
  }

  /** 토큰을 새 sha256으로 바꾼다(이전 토큰은 더는 통하지 않는다). */
  rekeyPrincipal(oldSha256: string, newSha256: string): void {
    const row = this.principals.get(oldSha256);
    if (row === undefined) return;
    this.principals.delete(oldSha256);
    this.principals.set(newSha256, row);
  }
}

export interface MemorySnapshot {
  readonly accountRows: Map<string, AccountRecord>;
  readonly ledger: Map<string, readonly LedgerEvent[]>;
  readonly cashReserved: Map<string, Map<CurrencyCode, Decimal>>;
  readonly qtyReserved: Map<string, Map<string, bigint>>;
  readonly quoteRows: Map<string, QuoteObservation>;
  readonly brokerRows: Map<string, BrokerObservation>;
  readonly reconRows: Map<string, ReconResult[]>;
  readonly principals: Map<string, { principal: Principal; revoked: boolean }>;
  readonly policyRows: Map<string, { versions: readonly PolicyVersion[]; activeVersionId: string | null }>;
  readonly candidateRows: Map<string, CandidateRecord[]>;
  readonly decisionRows: Map<string, DecisionRecord[]>;
  readonly approvalRows: Map<string, ApprovalRecord[]>;
  readonly oms: MemoryOmsState;
}
