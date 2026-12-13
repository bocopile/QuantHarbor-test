// 메모리 OMS(ADR-05). DB 없이 승인·실행·체결·취소·세션을 시험한다. 트랜잭션은 한 번에 하나씩(직렬) 돌고, 던지면 전체를 되돌린다.
import { createHash } from 'node:crypto';
import type {
  ApprovalRow,
  AttemptPatch,
  AuditInput,
  AuditRow,
  BrokerCallRow,
  IntentPatch,
  OmsStore,
  OmsTx,
  OwnerTokenInfo,
  ReportRow,
  ReservationPatch,
  SessionRow,
} from '../../app/oms-ports.ts';
import type { ApprovalRecord, ApprovalStatus } from '../../app/ports.ts';
import type { CandidateStatus } from '../../domain/candidate.ts';
import type { Instant } from '../../domain/clock.ts';
import type { BrokerObservation } from '../../domain/reconciliation.ts';
import type { MemoryStore } from './store.ts';

const isFull = (a: ApprovalRecord): a is ApprovalRow => 'candidateHash' in a;

class MemoryTx implements OmsTx {
  readonly store: MemoryStore;
  readonly pendingAudits: AuditInput[] = [];
  constructor(store: MemoryStore) {
    this.store = store;
  }
  private get s() {
    return this.store.oms;
  }

  lockAccount(accountId: string): Promise<{ authorityGeneration: number } | undefined> {
    return this.store.account(accountId).then((a) => (a === undefined ? undefined : { authorityGeneration: this.s.generation.get(accountId) ?? 1 }));
  }
  session(): Promise<SessionRow | undefined> {
    return Promise.resolve(this.s.session);
  }
  setSession(row: SessionRow): Promise<void> {
    this.s.session = row;
    return Promise.resolve();
  }

  private async allApprovals(): Promise<ApprovalRow[]> {
    const out: ApprovalRow[] = [];
    for (const a of await this.store.accounts()) out.push(...(await this.store.approvals(a.accountId)).filter(isFull));
    return out;
  }
  async approval(approvalId: string): Promise<ApprovalRow | undefined> {
    return (await this.allApprovals()).find((a) => a.approvalId === approvalId);
  }
  async approvalsOfCandidate(candidateId: string): Promise<readonly ApprovalRow[]> {
    return (await this.allApprovals()).filter((a) => a.candidateId === candidateId);
  }
  async insertApproval(row: ApprovalRow): Promise<void> {
    const live = (await this.store.approvals(row.accountId)).some((a) => a.candidateId === row.candidateId && (a.status === 'APPROVED' || a.status === 'CONSUMED'));
    if (live && row.status === 'APPROVED') throw new Error('approval_one_live_per_candidate');
    this.store.replaceApprovals(row.accountId, [...(await this.store.approvals(row.accountId)), Object.freeze(row)]);
  }
  async setApprovalStatus(approvalId: string, from: readonly ApprovalStatus[], to: ApprovalStatus, reason: string | null, at: Instant): Promise<boolean> {
    const a = await this.approval(approvalId);
    if (a === undefined || !from.includes(a.status)) return false;
    const rows = (await this.store.approvals(a.accountId)).map((r) => (r.approvalId === approvalId ? Object.freeze({ ...r, status: to, statusReason: reason, statusAt: at }) : r));
    this.store.replaceApprovals(a.accountId, rows);
    return true;
  }
  async setCandidateStatus(candidateId: string, from: readonly CandidateStatus[], to: CandidateStatus, reason: string | null, at: Instant): Promise<boolean> {
    for (const acct of await this.store.accounts()) {
      const rec = await this.store.candidate(acct.accountId, candidateId);
      if (rec === undefined) continue;
      if (!from.includes(rec.status)) return false;
      this.store.replaceCandidate(acct.accountId, Object.freeze({ ...rec, status: to, statusReason: reason, statusAt: at }));
      return true;
    }
    return false;
  }

  intent(intentId: string) {
    return Promise.resolve(this.s.intents.get(intentId));
  }
  intents(accountId: string) {
    return Promise.resolve([...this.s.intents.values()].filter((i) => i.accountId === accountId));
  }
  insertIntent(row: import('../../app/oms-ports.ts').IntentRow): Promise<void> {
    if ([...this.s.intents.values()].some((i) => i.approvalId === row.approvalId || i.candidateId === row.candidateId || i.intentId === row.intentId)) {
      return Promise.reject(new Error('order_intent unique violation'));
    }
    this.s.intents.set(row.intentId, Object.freeze(row));
    return Promise.resolve();
  }
  updateIntent(intentId: string, patch: IntentPatch): Promise<void> {
    const cur = this.s.intents.get(intentId);
    if (cur === undefined) return Promise.reject(new Error('intent not found'));
    this.s.intents.set(
      intentId,
      Object.freeze({
        ...cur,
        status: patch.status ?? cur.status,
        filledQty: patch.filledQty ?? cur.filledQty,
        statusReason: patch.statusReason === undefined ? cur.statusReason : patch.statusReason,
        updatedAt: patch.updatedAt,
      }),
    );
    return Promise.resolve();
  }

  reservation(intentId: string) {
    return Promise.resolve(this.s.reservations.get(intentId));
  }
  insertReservation(row: import('../../app/oms-ports.ts').ReservationRow): Promise<void> {
    this.s.reservations.set(row.intentId, Object.freeze(row));
    return Promise.resolve();
  }
  updateReservation(intentId: string, patch: ReservationPatch): Promise<void> {
    const cur = this.s.reservations.get(intentId);
    if (cur === undefined) return Promise.reject(new Error('reservation not found'));
    this.s.reservations.set(
      intentId,
      Object.freeze({
        ...cur,
        amountRemaining: patch.amountRemaining === undefined ? cur.amountRemaining : patch.amountRemaining,
        qtyRemaining: patch.qtyRemaining === undefined ? cur.qtyRemaining : patch.qtyRemaining,
        status: patch.status ?? cur.status,
        updatedAt: patch.updatedAt,
      }),
    );
    return Promise.resolve();
  }
  reservationEvents(intentId: string) {
    return Promise.resolve([...(this.s.reservationEvents.get(intentId) ?? [])]);
  }
  addReservationEvent(intentId: string, e: import('../../app/oms-ports.ts').ReservationEventRow): Promise<boolean> {
    const list = this.s.reservationEvents.get(intentId) ?? [];
    if (list.some((x) => x.eventKind === e.eventKind && x.refId === e.refId)) return Promise.resolve(false);
    this.s.reservationEvents.set(intentId, [...list, e]);
    return Promise.resolve(true);
  }

  attempt(intentId: string) {
    return Promise.resolve(this.s.attempts.get(intentId));
  }
  insertAttempt(row: import('../../app/oms-ports.ts').AttemptRow): Promise<void> {
    if (this.s.attempts.has(row.intentId)) return Promise.reject(new Error('submission_attempt unique violation (intent)'));
    this.s.attempts.set(row.intentId, Object.freeze(row));
    return Promise.resolve();
  }
  updateAttempt(intentId: string, patch: AttemptPatch): Promise<void> {
    const cur = this.s.attempts.get(intentId);
    if (cur === undefined) return Promise.reject(new Error('attempt not found'));
    this.s.attempts.set(
      intentId,
      Object.freeze({
        ...cur,
        status: patch.status ?? cur.status,
        brokerOrderId: patch.brokerOrderId === undefined ? cur.brokerOrderId : patch.brokerOrderId,
        errorCode: patch.errorCode === undefined ? cur.errorCode : patch.errorCode,
        sentAt: patch.sentAt === undefined ? cur.sentAt : patch.sentAt,
        resolvedAt: patch.resolvedAt === undefined ? cur.resolvedAt : patch.resolvedAt,
      }),
    );
    return Promise.resolve();
  }

  brokerOrder(intentId: string) {
    return Promise.resolve(this.s.brokerOrders.get(intentId));
  }
  upsertBrokerOrder(row: import('../../app/oms-ports.ts').BrokerOrderRow): Promise<void> {
    this.s.brokerOrders.set(row.intentId, Object.freeze(row));
    return Promise.resolve();
  }

  fill(fillId: string) {
    return Promise.resolve(this.s.fills.get(fillId));
  }
  fills(intentId: string) {
    return Promise.resolve([...this.s.fills.values()].filter((f) => f.intentId === intentId));
  }
  insertFill(row: import('../../app/oms-ports.ts').FillRow): Promise<void> {
    if (this.s.fills.has(row.fillId)) return Promise.reject(new Error('fill unique violation'));
    this.s.fills.set(row.fillId, Object.freeze(row));
    return Promise.resolve();
  }

  cancels(intentId: string) {
    return Promise.resolve([...(this.s.cancels.get(intentId) ?? [])]);
  }
  insertCancel(row: import('../../app/oms-ports.ts').CancelRow): Promise<void> {
    const list = this.s.cancels.get(row.intentId) ?? [];
    if (list.some((c) => c.status === 'REQUESTED' || c.status === 'UNKNOWN')) return Promise.reject(new Error('cancel_request_one_open'));
    this.s.cancels.set(row.intentId, [...list, Object.freeze(row)]);
    return Promise.resolve();
  }
  updateCancel(cancelId: string, patch: { status: import('../../app/oms-ports.ts').CancelStatus; resolvedAt: Instant | null }): Promise<void> {
    for (const [k, list] of this.s.cancels) {
      if (list.some((c) => c.cancelId === cancelId)) {
        this.s.cancels.set(
          k,
          list.map((c) => (c.cancelId === cancelId ? Object.freeze({ ...c, status: patch.status, resolvedAt: patch.resolvedAt }) : c)),
        );
      }
    }
    return Promise.resolve();
  }

  insertOutbox(row: import('../../app/oms-ports.ts').OutboxRow): Promise<void> {
    if (this.s.outbox.some((o) => o.kind === row.kind && o.refId === row.refId)) return Promise.reject(new Error('outbox unique violation'));
    this.s.outbox.push(Object.freeze(row));
    return Promise.resolve();
  }
  audit(input: AuditInput): Promise<void> {
    this.pendingAudits.push(input); // 커밋될 때만 남는다(롤백되면 사라진다)
    return Promise.resolve();
  }
  appendLedger: OmsTx['appendLedger'] = (accountId, decide) => this.store.appendLedger(accountId, decide);
  setBrokerObservation(accountId: string, o: BrokerObservation): Promise<void> {
    this.store.setBrokerObservation(accountId, o);
    return Promise.resolve();
  }
  insertReport(row: ReportRow): Promise<void> {
    this.s.reports.push(Object.freeze(row));
    return Promise.resolve();
  }
}

export class MemoryOms implements OmsStore {
  readonly kind = 'memory' as const;
  private readonly store: MemoryStore;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(store: MemoryStore) {
    this.store = store;
  }

  transact<T>(fn: (tx: OmsTx) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const snap = this.store.snapshotAll();
      const tx = new MemoryTx(this.store);
      try {
        const out = await fn(tx);
        for (const a of tx.pendingAudits) this.appendAudit(a);
        return out;
      } catch (e) {
        this.store.restoreAll(snap);
        throw e;
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  read<T>(fn: (tx: OmsTx) => Promise<T>): Promise<T> {
    return fn(new MemoryTx(this.store));
  }

  private appendAudit(input: AuditInput): void {
    this.store.oms.audits.push(Object.freeze({ ...input, seq: this.store.oms.audits.length + 1 }));
  }
  audit(input: AuditInput): Promise<void> {
    this.appendAudit(input);
    return Promise.resolve();
  }
  audits(accountId?: string): Promise<readonly AuditRow[]> {
    return Promise.resolve(this.store.oms.audits.filter((a) => accountId === undefined || a.accountId === accountId));
  }
  logBrokerCall(row: BrokerCallRow): Promise<void> {
    this.store.oms.brokerCalls.push(Object.freeze(row));
    return Promise.resolve();
  }
  brokerCalls(filter: { op?: BrokerCallRow['op']; clientOrderId?: string } = {}): Promise<readonly BrokerCallRow[]> {
    return Promise.resolve(
      this.store.oms.brokerCalls.filter((c) => (filter.op === undefined || c.op === filter.op) && (filter.clientOrderId === undefined || c.clientOrderId === filter.clientOrderId)),
    );
  }

  clockState(): Promise<Instant | undefined> {
    return Promise.resolve(this.store.oms.clock);
  }
  setClockState(at: Instant): Promise<void> {
    this.store.oms.clock = at;
    return Promise.resolve();
  }

  recoverInterrupted(at: Instant): Promise<readonly string[]> {
    const s = this.store.oms;
    const stuck = [...s.intents.values()].filter((i) => i.status === 'SUBMITTING');
    for (const i of stuck) {
      s.intents.set(i.intentId, Object.freeze({ ...i, status: 'UNKNOWN' as const, statusReason: 'PROCESS_RESTARTED_DURING_SUBMIT', updatedAt: at }));
      const att = s.attempts.get(i.intentId);
      if (att !== undefined) s.attempts.set(i.intentId, Object.freeze({ ...att, status: 'UNKNOWN' as const, errorCode: 'PROCESS_RESTARTED_DURING_SUBMIT' }));
    }
    if (stuck.length > 0) {
      s.session = { status: 'RECOVERY_REQUIRED', reasonCode: 'SESSION_RECOVERY_REQUIRED', changedBy: 'SYSTEM', changedAt: at };
    }
    return Promise.resolve(stuck.map((i) => i.intentId));
  }

  reports(accountId: string): Promise<readonly ReportRow[]> {
    return Promise.resolve(this.store.oms.reports.filter((r) => r.accountId === accountId));
  }

  ownerPrincipalFor(accountId: string) {
    const e = this.store.principalEntries().find((p) => !p.revoked && p.principal.role === 'OWNER' && p.principal.accountIds.has(accountId));
    return Promise.resolve(e === undefined ? undefined : { principalId: e.principal.principalId, authorityGeneration: this.store.oms.generation.get(accountId) ?? 1 });
  }
  principalBySha(sha256: string): Promise<OwnerTokenInfo | undefined> {
    const e = this.store.principalEntries().find((p) => p.sha256 === sha256 && !p.revoked);
    return Promise.resolve(e === undefined ? undefined : { principalId: e.principal.principalId, role: e.principal.role, accountIds: [...e.principal.accountIds] });
  }
  async rotateOwner(accountId: string, principalId: string, newSha256: string, at: Instant) {
    return this.transact(async (tx) => {
      const entry = this.store.principalEntries().find((p) => p.principal.principalId === principalId);
      if (entry === undefined) throw new Error('principal not found');
      this.store.rekeyPrincipal(entry.sha256, newSha256);
      const next = (this.store.oms.generation.get(accountId) ?? 1) + 1;
      this.store.oms.generation.set(accountId, next);
      const invalidated: string[] = [];
      for (const a of await this.store.approvals(accountId)) {
        if (a.status === 'APPROVED' && (await tx.setApprovalStatus(a.approvalId, ['APPROVED'], 'INVALIDATED', 'AUTH_GENERATION_STALE', at))) invalidated.push(a.approvalId);
      }
      return { authorityGeneration: next, invalidatedApprovalIds: invalidated };
    });
  }
  addViewer(sha256: string, accountIds: readonly string[], at: Instant) {
    void at;
    const existing = this.store.principalEntries().find((p) => p.sha256 === sha256);
    if (existing === undefined) {
      const principalId = `PRN-VIEWER-${sha256.slice(0, 8)}`;
      this.store.addPrincipal(sha256, { principalId, role: 'VIEWER', accountIds: new Set(accountIds) });
      return Promise.resolve({ principalId, addedAccounts: [...accountIds], created: true });
    }
    const missing = accountIds.filter((a) => !existing.principal.accountIds.has(a));
    this.store.grantAccounts(sha256, missing);
    return Promise.resolve({ principalId: existing.principal.principalId, addedAccounts: missing, created: false });
  }
  revokeViewer(sha256: string, at: Instant) {
    void at;
    const e = this.store.principalEntries().find((p) => p.sha256 === sha256 && p.principal.role === 'VIEWER' && !p.revoked);
    if (e === undefined) return Promise.resolve(undefined);
    this.store.revokePrincipal(sha256);
    return Promise.resolve({ principalId: e.principal.principalId });
  }
}

export function sha256Short(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 24);
}
