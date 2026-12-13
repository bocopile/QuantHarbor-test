// PostgreSQL OMS(M4). 승인 소비·예약·intent·attempt·outbox·감사를 한 트랜잭션에 묶고, 계좌 행을 SELECT … FOR UPDATE로 잠근다(AC-19·20).
// 스키마는 migrations/만 바꾼다. 브로커 호출은 이 트랜잭션 안에서 하지 않는다(app/execute.ts가 커밋 뒤에 부른다).
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type {
  ApprovalRow,
  AttemptPatch,
  AttemptRow,
  AuditInput,
  AuditRow,
  BrokerCallRow,
  BrokerOrderRow,
  CancelRow,
  FillRow,
  IntentPatch,
  IntentRow,
  OmsStore,
  OmsTx,
  OutboxRow,
  OwnerTokenInfo,
  ReportRow,
  ReservationEventRow,
  ReservationPatch,
  ReservationRow,
  SessionRow,
  SessionStatus,
} from '../../app/oms-ports.ts';
import type { ApprovalStatus } from '../../app/ports.ts';
import type { CandidateStatus } from '../../domain/candidate.ts';
import type { Instant } from '../../domain/clock.ts';
import { parseCurrency } from '../../domain/decimal.ts';
import type { OrderStatus } from '../../domain/order-state.ts';
import type { BrokerObservation } from '../../domain/reconciliation.ts';
import type { BrokerDoc, BrokerDocStore } from '../broker/synthetic.ts';
import { at, atOrNull, dec, decOrNull, decText, iso, str, strOrNull, PgStore } from './store.ts';

type Row = QueryResultRow;

function approvalRowOf(r: Row): ApprovalRow {
  return Object.freeze({
    approvalId: str(r['approval_id']),
    accountId: str(r['account_id']),
    candidateId: str(r['candidate_id']),
    policyVersionId: str(r['policy_version_id']),
    decision: str(r['decision']) as 'APPROVE' | 'DENY',
    status: str(r['status']) as ApprovalStatus,
    statusReason: strOrNull(r['status_reason']),
    principalId: str(r['principal_id']),
    authorityGeneration: Number(r['authority_generation']),
    validUntil: atOrNull(r['valid_until']),
    decidedAt: at(r['decided_at']),
    statusAt: at(r['status_at']),
    environment: 'SYNTHETIC' as const,
    candidateHash: str(r['candidate_hash']),
    action: str(r['action']) as 'BUY' | 'SELL',
    quantity: BigInt(str(r['quantity'])),
  });
}

const intentOf = (r: Row): IntentRow =>
  Object.freeze({
    intentId: str(r['intent_id']),
    clientOrderId: str(r['client_order_id']),
    approvalId: str(r['approval_id']),
    candidateId: str(r['candidate_id']),
    accountId: str(r['account_id']),
    instrumentId: str(r['instrument_id']),
    side: str(r['side']) as 'BUY' | 'SELL',
    quantity: BigInt(str(r['quantity'])),
    limitPrice: dec(r['limit_price']),
    feeCap: dec(r['fee_cap']),
    currency: parseCurrency(r['currency']),
    status: str(r['status']) as OrderStatus,
    filledQty: BigInt(str(r['filled_qty'])),
    statusReason: strOrNull(r['status_reason']),
    createdAt: at(r['created_at']),
    updatedAt: at(r['updated_at']),
  });

const reservationOf = (r: Row): ReservationRow =>
  Object.freeze({
    reservationId: str(r['reservation_id']),
    intentId: str(r['intent_id']),
    accountId: str(r['account_id']),
    kind: str(r['kind']) as 'CASH' | 'POSITION',
    currency: r['currency'] === null ? null : parseCurrency(r['currency']),
    amountInitial: decOrNull(r['amount_initial']),
    amountRemaining: decOrNull(r['amount_remaining']),
    instrumentId: strOrNull(r['instrument_id']),
    qtyInitial: r['qty_initial'] === null ? null : BigInt(str(r['qty_initial'])),
    qtyRemaining: r['qty_remaining'] === null ? null : BigInt(str(r['qty_remaining'])),
    status: str(r['status']) as 'ACTIVE' | 'RELEASED',
    createdAt: at(r['created_at']),
    updatedAt: at(r['updated_at']),
  });

const bigOrNull = (v: bigint | null | undefined): string | null => (v === null || v === undefined ? null : v.toString());

export class PgTx implements OmsTx {
  readonly store: PgStore;
  readonly c: PoolClient;
  private readonly root: PgStore;
  constructor(client: PoolClient, root: PgStore) {
    this.c = client;
    this.root = root;
    this.store = root.boundTo(client);
  }

  async lockAccount(accountId: string): Promise<{ authorityGeneration: number } | undefined> {
    const r = await this.c.query<Row>('SELECT authority_generation FROM qh.account WHERE account_id = $1 AND archived_at IS NULL FOR UPDATE', [accountId]);
    const row = r.rows[0];
    return row === undefined ? undefined : { authorityGeneration: Number(row['authority_generation']) };
  }

  async session(): Promise<SessionRow | undefined> {
    const r = await this.c.query<Row>("SELECT * FROM qh.operational_session WHERE environment = 'SYNTHETIC'");
    const x = r.rows[0];
    return x === undefined
      ? undefined
      : { status: str(x['status']) as SessionStatus, reasonCode: strOrNull(x['reason_code']), changedBy: str(x['changed_by']), changedAt: at(x['changed_at']) };
  }
  async setSession(row: SessionRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.operational_session (environment, status, reason_code, changed_by, changed_at) VALUES ('SYNTHETIC',$1,$2,$3,$4)
       ON CONFLICT (environment) DO UPDATE SET status = EXCLUDED.status, reason_code = EXCLUDED.reason_code, changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at`,
      [row.status, row.reasonCode, row.changedBy, iso(row.changedAt)],
    );
  }

  async approval(approvalId: string): Promise<ApprovalRow | undefined> {
    const r = await this.c.query<Row>('SELECT * FROM qh.approval WHERE approval_id = $1', [approvalId]);
    return r.rows[0] === undefined ? undefined : approvalRowOf(r.rows[0]);
  }
  async approvalsOfCandidate(candidateId: string): Promise<readonly ApprovalRow[]> {
    const r = await this.c.query<Row>('SELECT * FROM qh.approval WHERE candidate_id = $1 ORDER BY seq', [candidateId]);
    return r.rows.map(approvalRowOf);
  }
  async insertApproval(a: ApprovalRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.approval (approval_id, candidate_id, account_id, environment, principal_id, authority_generation, candidate_hash,
         policy_version_id, action, quantity, decision, valid_until, status, status_reason, decided_at, status_at)
       VALUES ($1,$2,$3,'SYNTHETIC',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        a.approvalId, a.candidateId, a.accountId, a.principalId, a.authorityGeneration, a.candidateHash, a.policyVersionId, a.action, a.quantity.toString(),
        a.decision, a.validUntil === null ? null : iso(a.validUntil), a.status, a.statusReason, iso(a.decidedAt), iso(a.statusAt),
      ],
    );
  }
  async setApprovalStatus(approvalId: string, from: readonly ApprovalStatus[], to: ApprovalStatus, reason: string | null, atMs: Instant): Promise<boolean> {
    const r = await this.c.query('UPDATE qh.approval SET status = $3, status_reason = $4, status_at = $5 WHERE approval_id = $1 AND status = ANY($2::text[])', [
      approvalId, [...from], to, reason, iso(atMs),
    ]);
    return (r.rowCount ?? 0) > 0;
  }
  async setCandidateStatus(candidateId: string, from: readonly CandidateStatus[], to: CandidateStatus, reason: string | null, atMs: Instant): Promise<boolean> {
    const r = await this.c.query('UPDATE qh.order_candidate SET status = $3, status_reason = $4, status_at = $5 WHERE candidate_id = $1 AND status = ANY($2::text[])', [
      candidateId, [...from], to, reason, iso(atMs),
    ]);
    return (r.rowCount ?? 0) > 0;
  }

  async intent(intentId: string): Promise<IntentRow | undefined> {
    const r = await this.c.query<Row>('SELECT * FROM qh.order_intent WHERE intent_id = $1', [intentId]);
    return r.rows[0] === undefined ? undefined : intentOf(r.rows[0]);
  }
  async intents(accountId: string): Promise<readonly IntentRow[]> {
    const r = await this.c.query<Row>('SELECT * FROM qh.order_intent WHERE account_id = $1 ORDER BY created_at, intent_id', [accountId]);
    return r.rows.map(intentOf);
  }
  async insertIntent(i: IntentRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.order_intent (intent_id, client_order_id, approval_id, candidate_id, account_id, instrument_id, side, quantity, limit_price, fee_cap,
         currency, status, filled_qty, status_reason, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        i.intentId, i.clientOrderId, i.approvalId, i.candidateId, i.accountId, i.instrumentId, i.side, i.quantity.toString(), i.limitPrice.toString(),
        i.feeCap.toString(), i.currency, i.status, i.filledQty.toString(), i.statusReason, iso(i.createdAt), iso(i.updatedAt),
      ],
    );
  }
  async updateIntent(intentId: string, p: IntentPatch): Promise<void> {
    await this.c.query(
      `UPDATE qh.order_intent SET status = coalesce($2, status), filled_qty = coalesce($3, filled_qty),
         status_reason = CASE WHEN $4::boolean THEN $5 ELSE status_reason END, updated_at = $6 WHERE intent_id = $1`,
      [intentId, p.status ?? null, bigOrNull(p.filledQty), p.statusReason !== undefined, p.statusReason ?? null, iso(p.updatedAt)],
    );
  }

  async reservation(intentId: string): Promise<ReservationRow | undefined> {
    const r = await this.c.query<Row>('SELECT * FROM qh.reservation WHERE intent_id = $1', [intentId]);
    return r.rows[0] === undefined ? undefined : reservationOf(r.rows[0]);
  }
  async insertReservation(x: ReservationRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.reservation (reservation_id, intent_id, account_id, kind, currency, amount_initial, amount_remaining, instrument_id, qty_initial, qty_remaining, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        x.reservationId, x.intentId, x.accountId, x.kind, x.currency, decText(x.amountInitial), decText(x.amountRemaining), x.instrumentId,
        bigOrNull(x.qtyInitial), bigOrNull(x.qtyRemaining), x.status, iso(x.createdAt), iso(x.updatedAt),
      ],
    );
  }
  async updateReservation(intentId: string, p: ReservationPatch): Promise<void> {
    await this.c.query(
      `UPDATE qh.reservation SET amount_remaining = CASE WHEN $2::boolean THEN $3 ELSE amount_remaining END,
         qty_remaining = CASE WHEN $4::boolean THEN $5 ELSE qty_remaining END, status = coalesce($6, status), updated_at = $7 WHERE intent_id = $1`,
      [intentId, p.amountRemaining !== undefined, decText(p.amountRemaining ?? null), p.qtyRemaining !== undefined, bigOrNull(p.qtyRemaining), p.status ?? null, iso(p.updatedAt)],
    );
  }
  async reservationEvents(intentId: string): Promise<readonly ReservationEventRow[]> {
    const r = await this.c.query<Row>(
      `SELECT e.* FROM qh.reservation_event e JOIN qh.reservation r ON r.reservation_id = e.reservation_id WHERE r.intent_id = $1 ORDER BY e.seq`,
      [intentId],
    );
    return r.rows.map((x) => ({
      eventKind: str(x['event_kind']) as ReservationEventRow['eventKind'],
      amountDelta: decOrNull(x['amount_delta']),
      qtyDelta: x['qty_delta'] === null ? null : BigInt(str(x['qty_delta'])),
      refId: str(x['ref_id']),
      reasonCode: strOrNull(x['reason_code']),
      at: at(x['at']),
    }));
  }
  async addReservationEvent(intentId: string, e: ReservationEventRow): Promise<boolean> {
    const r = await this.c.query(
      `INSERT INTO qh.reservation_event (reservation_id, event_kind, amount_delta, qty_delta, ref_id, reason_code, at)
       SELECT reservation_id, $2, $3, $4, $5, $6, $7 FROM qh.reservation WHERE intent_id = $1
       ON CONFLICT (reservation_id, event_kind, ref_id) DO NOTHING`,
      [intentId, e.eventKind, decText(e.amountDelta), bigOrNull(e.qtyDelta), e.refId, e.reasonCode, iso(e.at)],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async attempt(intentId: string): Promise<AttemptRow | undefined> {
    const r = await this.c.query<Row>('SELECT * FROM qh.submission_attempt WHERE intent_id = $1', [intentId]);
    const x = r.rows[0];
    return x === undefined
      ? undefined
      : {
          attemptId: str(x['attempt_id']),
          intentId: str(x['intent_id']),
          status: str(x['status']) as AttemptRow['status'],
          brokerOrderId: strOrNull(x['broker_order_id']),
          errorCode: strOrNull(x['error_code']),
          preparedAt: at(x['prepared_at']),
          sentAt: atOrNull(x['sent_at']),
          resolvedAt: atOrNull(x['resolved_at']),
        };
  }
  async insertAttempt(a: AttemptRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.submission_attempt (attempt_id, intent_id, attempt_no, status, broker_order_id, error_code, prepared_at, sent_at, resolved_at)
       VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`,
      [a.attemptId, a.intentId, a.status, a.brokerOrderId, a.errorCode, iso(a.preparedAt), a.sentAt === null ? null : iso(a.sentAt), a.resolvedAt === null ? null : iso(a.resolvedAt)],
    );
  }
  async updateAttempt(intentId: string, p: AttemptPatch): Promise<void> {
    await this.c.query(
      `UPDATE qh.submission_attempt SET status = coalesce($2, status),
         broker_order_id = CASE WHEN $3::boolean THEN $4 ELSE broker_order_id END, error_code = CASE WHEN $5::boolean THEN $6 ELSE error_code END,
         sent_at = CASE WHEN $7::boolean THEN $8 ELSE sent_at END, resolved_at = CASE WHEN $9::boolean THEN $10 ELSE resolved_at END WHERE intent_id = $1`,
      [
        intentId, p.status ?? null, p.brokerOrderId !== undefined, p.brokerOrderId ?? null, p.errorCode !== undefined, p.errorCode ?? null,
        p.sentAt !== undefined, p.sentAt === undefined || p.sentAt === null ? null : iso(p.sentAt), p.resolvedAt !== undefined, p.resolvedAt === undefined || p.resolvedAt === null ? null : iso(p.resolvedAt),
      ],
    );
  }

  async brokerOrder(intentId: string): Promise<BrokerOrderRow | undefined> {
    const r = await this.c.query<Row>('SELECT * FROM qh.broker_order WHERE intent_id = $1', [intentId]);
    const x = r.rows[0];
    return x === undefined
      ? undefined
      : {
          brokerOrderId: str(x['broker_order_id']),
          intentId: str(x['intent_id']),
          brokerStatus: str(x['broker_status']),
          cumFilledQty: BigInt(str(x['cum_filled_qty'])),
          leavesQty: BigInt(str(x['leaves_qty'])),
          lastBrokerSeq: Number(x['last_broker_seq']),
          observedAt: at(x['observed_at']),
        };
  }
  async upsertBrokerOrder(b: BrokerOrderRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.broker_order (broker_order_id, intent_id, broker_status, cum_filled_qty, leaves_qty, last_broker_seq, observed_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (broker_order_id) DO UPDATE SET broker_status = EXCLUDED.broker_status, cum_filled_qty = EXCLUDED.cum_filled_qty,
         leaves_qty = EXCLUDED.leaves_qty, last_broker_seq = EXCLUDED.last_broker_seq, observed_at = EXCLUDED.observed_at`,
      [b.brokerOrderId, b.intentId, b.brokerStatus, b.cumFilledQty.toString(), b.leavesQty.toString(), b.lastBrokerSeq, iso(b.observedAt)],
    );
  }

  private fillOf(x: Row): FillRow {
    return {
      fillId: str(x['fill_id']),
      brokerOrderId: str(x['broker_order_id']),
      intentId: str(x['intent_id']),
      accountId: str(x['account_id']),
      side: str(x['side']) as 'BUY' | 'SELL',
      quantity: BigInt(str(x['quantity'])),
      price: dec(x['price']),
      fee: dec(x['fee']),
      currency: parseCurrency(x['currency']),
      brokerSeq: Number(x['broker_seq']),
      filledAt: at(x['filled_at']),
      settleAt: atOrNull(x['settle_at']),
      payloadHash: str(x['payload_hash']),
      appliedAt: at(x['applied_at']),
    };
  }
  async fill(fillId: string): Promise<FillRow | undefined> {
    const r = await this.c.query<Row>('SELECT * FROM qh.fill WHERE fill_id = $1', [fillId]);
    return r.rows[0] === undefined ? undefined : this.fillOf(r.rows[0]);
  }
  async fills(intentId: string): Promise<readonly FillRow[]> {
    const r = await this.c.query<Row>('SELECT * FROM qh.fill WHERE intent_id = $1 ORDER BY applied_at, broker_seq, fill_id', [intentId]);
    return r.rows.map((x) => this.fillOf(x));
  }
  async insertFill(f: FillRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.fill (fill_id, broker_order_id, intent_id, account_id, side, quantity, price, fee, currency, broker_seq, filled_at, settle_at, payload_hash, applied_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        f.fillId, f.brokerOrderId, f.intentId, f.accountId, f.side, f.quantity.toString(), f.price.toString(), f.fee.toString(), f.currency, f.brokerSeq,
        iso(f.filledAt), f.settleAt === null ? null : iso(f.settleAt), f.payloadHash, iso(f.appliedAt),
      ],
    );
  }

  async cancels(intentId: string): Promise<readonly CancelRow[]> {
    const r = await this.c.query<Row>('SELECT * FROM qh.cancel_request WHERE intent_id = $1 ORDER BY requested_at, cancel_id', [intentId]);
    return r.rows.map((x) => ({
      cancelId: str(x['cancel_id']),
      intentId: str(x['intent_id']),
      requestedBy: str(x['requested_by']),
      requestedAt: at(x['requested_at']),
      status: str(x['status']) as CancelRow['status'],
      resolvedAt: atOrNull(x['resolved_at']),
    }));
  }
  async insertCancel(x: CancelRow): Promise<void> {
    await this.c.query('INSERT INTO qh.cancel_request (cancel_id, intent_id, requested_by, requested_at, status, resolved_at) VALUES ($1,$2,$3,$4,$5,$6)', [
      x.cancelId, x.intentId, x.requestedBy, iso(x.requestedAt), x.status, x.resolvedAt === null ? null : iso(x.resolvedAt),
    ]);
  }
  async updateCancel(cancelId: string, p: { status: CancelRow['status']; resolvedAt: Instant | null }): Promise<void> {
    await this.c.query('UPDATE qh.cancel_request SET status = $2, resolved_at = $3 WHERE cancel_id = $1', [cancelId, p.status, p.resolvedAt === null ? null : iso(p.resolvedAt)]);
  }

  async insertOutbox(o: OutboxRow): Promise<void> {
    await this.c.query('INSERT INTO qh.outbox (outbox_id, kind, ref_id, payload, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
      o.outboxId, o.kind, o.refId, JSON.stringify(o.payload), o.status, iso(o.createdAt), iso(o.updatedAt),
    ]);
  }
  async audit(a: AuditInput): Promise<void> {
    await insertAudit(this.c, a);
  }
  appendLedger: OmsTx['appendLedger'] = (accountId, decide) => this.root.appendLedgerIn(this.c, accountId, decide);
  async setBrokerObservation(accountId: string, o: BrokerObservation): Promise<void> {
    await this.store.setBrokerObservation(accountId, o);
  }
  async insertReport(r: ReportRow): Promise<void> {
    await this.c.query(
      `INSERT INTO qh.report (report_id, account_id, trading_date, finality, recon_id, content, content_hash, file_path, delivery_status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [r.reportId, r.accountId, r.tradingDate, r.finality, r.reconId, JSON.stringify(r.content), r.contentHash, r.filePath, r.deliveryStatus, iso(r.createdAt)],
    );
  }
}

async function insertAudit(db: Pick<Pool | PoolClient, 'query'>, a: AuditInput): Promise<void> {
  await db.query(
    `INSERT INTO qh.audit_event (audit_id, occurred_at, actor_type, actor_id, action, account_id, target_type, target_id, outcome, reason_code, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [`AUD-${randomUUID()}`, iso(a.occurredAt), a.actorType, a.actorId, a.action, a.accountId, a.targetType, a.targetId, a.outcome, a.reasonCode, JSON.stringify(a.details)],
  );
}

export class PgOms implements OmsStore {
  readonly kind = 'postgres' as const;
  private readonly store: PgStore;

  constructor(store: PgStore) {
    this.store = store;
  }

  private async withClient<T>(readOnly: boolean, fn: (tx: OmsTx) => Promise<T>): Promise<T> {
    const c = await this.store.pool.connect();
    try {
      await c.query(readOnly ? 'BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
      const out = await fn(new PgTx(c, this.store));
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  transact<T>(fn: (tx: OmsTx) => Promise<T>): Promise<T> {
    return this.withClient(false, fn);
  }
  read<T>(fn: (tx: OmsTx) => Promise<T>): Promise<T> {
    return this.withClient(true, fn);
  }

  audit(input: AuditInput): Promise<void> {
    return insertAudit(this.store.pool, input);
  }
  async audits(accountId?: string): Promise<readonly AuditRow[]> {
    const r = await this.store.pool.query<Row>(
      accountId === undefined ? 'SELECT * FROM qh.audit_event ORDER BY seq' : 'SELECT * FROM qh.audit_event WHERE account_id = $1 ORDER BY seq',
      accountId === undefined ? [] : [accountId],
    );
    return r.rows.map((x) => ({
      seq: Number(x['seq']),
      occurredAt: at(x['occurred_at']),
      actorType: str(x['actor_type']) as AuditRow['actorType'],
      actorId: strOrNull(x['actor_id']),
      action: str(x['action']),
      accountId: strOrNull(x['account_id']),
      targetType: str(x['target_type']),
      targetId: strOrNull(x['target_id']),
      outcome: str(x['outcome']) as AuditRow['outcome'],
      reasonCode: strOrNull(x['reason_code']),
      details: x['details'] as Record<string, string>,
    }));
  }

  async logBrokerCall(row: BrokerCallRow): Promise<void> {
    await this.store.pool.query(
      `INSERT INTO qh.broker_call_log (op, account_id, client_order_id, request_hash, outcome, error_code, started_at, finished_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [row.op, row.accountId, row.clientOrderId, row.requestHash, row.outcome, row.errorCode, iso(row.startedAt), row.finishedAt === null ? null : iso(row.finishedAt)],
    );
  }
  async brokerCalls(filter: { op?: BrokerCallRow['op']; clientOrderId?: string } = {}): Promise<readonly BrokerCallRow[]> {
    const r = await this.store.pool.query<Row>(
      'SELECT * FROM qh.broker_call_log WHERE ($1::text IS NULL OR op = $1) AND ($2::text IS NULL OR client_order_id = $2) ORDER BY call_id',
      [filter.op ?? null, filter.clientOrderId ?? null],
    );
    return r.rows.map((x) => ({
      op: str(x['op']) as BrokerCallRow['op'],
      accountId: strOrNull(x['account_id']),
      clientOrderId: strOrNull(x['client_order_id']),
      requestHash: strOrNull(x['request_hash']),
      outcome: str(x['outcome']) as BrokerCallRow['outcome'],
      errorCode: strOrNull(x['error_code']),
      startedAt: at(x['started_at']),
      finishedAt: atOrNull(x['finished_at']),
    }));
  }

  async clockState(): Promise<Instant | undefined> {
    const r = await this.store.pool.query<Row>("SELECT now_at FROM qh.clock_state WHERE environment = 'SYNTHETIC'");
    return r.rows[0] === undefined ? undefined : at(r.rows[0]['now_at']);
  }
  async setClockState(atMs: Instant): Promise<void> {
    await this.store.pool.query(
      `INSERT INTO qh.clock_state (environment, now_at, updated_at) VALUES ('SYNTHETIC',$1,$1)
       ON CONFLICT (environment) DO UPDATE SET now_at = EXCLUDED.now_at, updated_at = EXCLUDED.updated_at`,
      [iso(atMs)],
    );
  }

  async recoverInterrupted(atMs: Instant): Promise<readonly string[]> {
    return this.transact(async (tx) => {
      const c = (tx as PgTx).c;
      const r = await c.query<Row>("SELECT intent_id FROM qh.order_intent WHERE status = 'SUBMITTING' FOR UPDATE");
      const ids = r.rows.map((x) => str(x['intent_id']));
      for (const id of ids) {
        await c.query("UPDATE qh.order_intent SET status = 'UNKNOWN', status_reason = 'PROCESS_RESTARTED_DURING_SUBMIT', updated_at = $2 WHERE intent_id = $1", [id, iso(atMs)]);
        await c.query("UPDATE qh.submission_attempt SET status = 'UNKNOWN', error_code = 'PROCESS_RESTARTED_DURING_SUBMIT' WHERE intent_id = $1 AND status IN ('PREPARED','SUBMITTING')", [id]);
      }
      if (ids.length > 0) await tx.setSession({ status: 'RECOVERY_REQUIRED', reasonCode: 'SESSION_RECOVERY_REQUIRED', changedBy: 'SYSTEM', changedAt: atMs });
      return ids;
    });
  }

  async reports(accountId: string): Promise<readonly ReportRow[]> {
    const r = await this.store.pool.query<Row>('SELECT * FROM qh.report WHERE account_id = $1 ORDER BY created_at, report_id', [accountId]);
    return r.rows.map((x) => ({
      reportId: str(x['report_id']),
      accountId: str(x['account_id']),
      tradingDate: x['trading_date'] instanceof Date ? x['trading_date'].toISOString().slice(0, 10) : str(x['trading_date']),
      finality: str(x['finality']) as ReportRow['finality'],
      reconId: strOrNull(x['recon_id']),
      content: x['content'] as Record<string, unknown>,
      contentHash: str(x['content_hash']),
      filePath: strOrNull(x['file_path']),
      deliveryStatus: str(x['delivery_status']) as ReportRow['deliveryStatus'],
      createdAt: at(x['created_at']),
    }));
  }

  async ownerPrincipalFor(accountId: string): Promise<{ principalId: string; authorityGeneration: number } | undefined> {
    const r = await this.store.pool.query<Row>(
      `SELECT p.principal_id, a.authority_generation FROM qh.account a JOIN qh.principal p ON p.principal_id = a.owner_principal_id
        WHERE a.account_id = $1 AND p.revoked_at IS NULL`,
      [accountId],
    );
    const x = r.rows[0];
    return x === undefined ? undefined : { principalId: str(x['principal_id']), authorityGeneration: Number(x['authority_generation']) };
  }
  async principalBySha(sha256: string): Promise<OwnerTokenInfo | undefined> {
    const r = await this.store.pool.query<Row>(
      `SELECT p.principal_id, p.role, coalesce(array_agg(pa.account_id) FILTER (WHERE pa.account_id IS NOT NULL), '{}') AS accounts
         FROM qh.principal p LEFT JOIN qh.principal_account pa ON pa.principal_id = p.principal_id
        WHERE p.token_sha256 = $1 AND p.revoked_at IS NULL GROUP BY p.principal_id, p.role`,
      [sha256],
    );
    const x = r.rows[0];
    return x === undefined ? undefined : { principalId: str(x['principal_id']), role: str(x['role']) as 'OWNER' | 'VIEWER', accountIds: x['accounts'] as string[] };
  }
  async rotateOwner(accountId: string, principalId: string, newSha256: string, atMs: Instant) {
    return this.transact(async (tx) => {
      const c = (tx as PgTx).c;
      await c.query('SELECT 1 FROM qh.account WHERE account_id = $1 FOR UPDATE', [accountId]);
      await c.query('UPDATE qh.principal SET token_sha256 = $2, authority_generation = authority_generation + 1 WHERE principal_id = $1', [principalId, newSha256]);
      const g = await c.query<Row>('UPDATE qh.account SET authority_generation = authority_generation + 1 WHERE account_id = $1 RETURNING authority_generation', [accountId]);
      const inv = await c.query<Row>(
        `UPDATE qh.approval SET status = 'INVALIDATED', status_reason = 'AUTH_GENERATION_STALE', status_at = $2 WHERE account_id = $1 AND status = 'APPROVED' RETURNING approval_id`,
        [accountId, iso(atMs)],
      );
      return { authorityGeneration: Number(g.rows[0]?.['authority_generation']), invalidatedApprovalIds: inv.rows.map((x) => str(x['approval_id'])) };
    });
  }
  async addViewer(sha256: string, accountIds: readonly string[], atMs: Instant) {
    const existing = await this.principalBySha(sha256);
    if (existing === undefined) {
      const principalId = `PRN-VIEWER-${sha256.slice(0, 8)}`;
      await this.store.addPrincipal(principalId, 'VIEWER', sha256, atMs);
      await this.store.grantAccounts(principalId, accountIds);
      return { principalId, addedAccounts: [...accountIds], created: true };
    }
    const missing = accountIds.filter((a) => !existing.accountIds.includes(a));
    await this.store.grantAccounts(existing.principalId, missing);
    return { principalId: existing.principalId, addedAccounts: missing, created: false };
  }
  async revokeViewer(sha256: string, atMs: Instant) {
    const p = await this.principalBySha(sha256);
    if (p === undefined || p.role !== 'VIEWER') return undefined;
    await this.store.revokePrincipal(p.principalId, atMs);
    return { principalId: p.principalId };
  }
}

/** synbroker.sb_state 한 행을 잠그고(FOR UPDATE) 문서를 고쳐 쓴다. 갱신은 직렬이다. */
export class PgBrokerDocStore implements BrokerDocStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }
  async update<T>(fn: (doc: BrokerDoc) => T): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await c.query<Row>('SELECT doc FROM synbroker.sb_state WHERE id = 1 FOR UPDATE');
      const doc = r.rows[0]?.['doc'] as BrokerDoc | undefined;
      if (doc === undefined) throw new Error('synbroker.sb_state is empty (run migrations)');
      const out = fn(doc);
      await c.query('UPDATE synbroker.sb_state SET doc = $1, updated_at = now() WHERE id = 1', [JSON.stringify(doc)]);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }
}
