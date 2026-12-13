// PostgreSQL 저장소(ADR-05, M4). 메모리 어댑터와 같은 포트(Store)를 구현한다 — 같은 입력이면 같은 결과(포트 계약 시험이 확인).
// 스키마는 migrations/만 바꾼다. 이 파일은 표를 만들거나 고치지 않는다.
// 읽고-결정하고-붙이는 쓰기는 계좌 단위 advisory lock 아래 한 트랜잭션이다. 외부 호출(브로커)은 트랜잭션 안에서 하지 않는다.
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type {
  AccountRecord,
  AppendOutcome,
  ApprovalRecord,
  ApprovalStatus,
  DecisionRecord,
  LedgerPage,
  PolicyEffects,
  PolicyHistory,
  Principal,
  Reservations,
  Store,
  StoreHealth,
} from '../../app/ports.ts';
import type { Candidate, CandidateRecord, CandidateStatus } from '../../domain/candidate.ts';
import type { Instant } from '../../domain/clock.ts';
import { Decimal, FxRate, parseCurrency, type CurrencyCode } from '../../domain/decimal.ts';
import type { Instrument } from '../../domain/instruments.ts';
import type { IngestDecision, LedgerEvent, LedgerEventType, CostStatus } from '../../domain/ledger.ts';
import type { QuoteObservation } from '../../domain/market-data.ts';
import { parsePolicyContent, policyToJson, type PolicyChangeRecord, type PolicyVersion } from '../../domain/policy.ts';
import type { BandDecision } from '../../domain/rebalance.ts';
import type { BrokerObservation, BrokerQueryStatus, ReconItem, ReconReason, ReconResult } from '../../domain/reconciliation.ts';
import { decode, encode, hashJson, type Json } from './codec.ts';
import { latestApplied, listMigrations } from './migrations.ts';

/** 정책 버전·변경 기록의 행위자. 보호 CLI(M4)가 주체를 넘기기 전까지의 값이다. */
const ACTOR_UNSPECIFIED = 'SYSTEM';

type Row = QueryResultRow;
type Db = Pick<Pool | PoolClient, 'query'>;

export const at = (d: unknown): Instant => (d instanceof Date ? d.getTime() : Number.NaN);
export const iso = (ms: Instant): string => new Date(ms).toISOString();
export const atOrNull = (d: unknown): Instant | null => (d === null || d === undefined ? null : at(d));
export const str = (v: unknown): string => String(v);
export const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** numeric(38,10) → Decimal. 뒤의 0은 자릿수 채움이므로 뗀다(경제적으로 같은 값). */
export function dec(v: unknown): Decimal {
  const s = str(v);
  return Decimal.parse(s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);
}
export const decOrNull = (v: unknown): Decimal | null => (v === null || v === undefined ? null : dec(v));
export const decText = (d: Decimal | null): string | null => (d === null ? null : d.toString());

function ledgerEventOf(r: Row): LedgerEvent {
  return Object.freeze({
    seq: Number(r['account_seq']),
    accountId: str(r['account_id']),
    eventId: str(r['event_id']),
    eventType: str(r['event_type']) as LedgerEventType,
    currency: parseCurrency(r['currency']),
    settledCashDelta: dec(r['settled_cash_delta']),
    unsettledCashDelta: dec(r['unsettled_cash_delta']),
    instrumentId: strOrNull(r['instrument_id']),
    quantityDelta: BigInt(str(r['quantity_delta'])),
    costDelta: decOrNull(r['cost_delta']),
    costStatus: str(r['cost_status']) as CostStatus,
    settleAt: atOrNull(r['settle_at']),
    economicAt: at(r['economic_at']),
    recordedAt: at(r['recorded_at']),
    sourceRef: str(r['source_ref']),
    parentRef: strOrNull(r['parent_ref']),
    payloadHash: str(r['payload_hash']),
  });
}

function candidateOf(r: Row): CandidateRecord {
  const status = str(r['status']) as CandidateStatus;
  const candidate: Candidate = {
    candidateId: str(r['candidate_id']),
    decisionId: str(r['decision_id']),
    accountId: str(r['account_id']),
    environment: 'SYNTHETIC',
    instrumentId: str(r['instrument_id']),
    side: str(r['side']) as 'BUY' | 'SELL',
    quantity: BigInt(str(r['quantity'])),
    limitPrice: dec(r['limit_price']),
    feeCap: dec(r['fee_cap']),
    reservationAmount: decOrNull(r['reservation_amount']),
    currency: parseCurrency(r['currency']),
    policyVersionId: str(r['policy_version_id']),
    policyHash: str(r['policy_hash']),
    marketSnapshotHash: str(r['market_snapshot_hash']),
    ledgerSeq: Number(r['ledger_seq']),
    rationale: r['rationale'] as Readonly<Record<string, unknown>>,
    contentHash: str(r['content_hash']),
    intentKey: str(r['intent_key']),
    slotStart: at(r['slot_start']),
    createdAt: at(r['created_at']),
    expiresAt: at(r['expires_at']),
  };
  return Object.freeze({
    candidate,
    status,
    statusReason: strOrNull(r['status_reason']),
    // ACTIVE 후보의 status_at은 created_at이다(NOT NULL 열). 포트에서는 아직 바뀐 적 없음(null)이다.
    statusAt: status === 'ACTIVE' ? null : at(r['status_at']),
  });
}

function approvalOf(r: Row): ApprovalRecord {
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
  });
}

function quoteOf(r: Row): QuoteObservation {
  const batch = str(r['query_status']);
  return Object.freeze({
    instrumentId: str(r['instrument_id']),
    sourceId: str(r['source_id']),
    fetch: batch === 'FAILED' ? ('FAILED' as const) : ('OK' as const),
    rows: batch === 'EMPTY' ? 0 : 1,
    complete: batch === 'COMPLETE',
    price: decOrNull(r['price']),
    asOf: atOrNull(r['as_of']),
    receivedAt: at(r['received_at']),
  });
}

export interface PgStoreOptions {
  readonly max?: number;
}

export class PgStore implements Store {
  readonly kind = 'postgres' as const;
  readonly sourceRef = 'postgres:qh';
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  static connect(connectionString: string, options: PgStoreOptions = {}): PgStore {
    const pool = new pg.Pool({ connectionString, max: options.max ?? 10, connectionTimeoutMillis: 5_000 });
    // 쉬고 있는 연결이 끊겨도 프로세스가 죽지 않는다. 다음 요청이 새 연결을 얻고, health가 실패를 보고한다.
    pool.on('error', () => undefined);
    return new PgStore(pool);
  }

  private closing: Promise<void> | undefined;

  /** 풀을 닫는다(재시작 시험·종료). 여러 번 불러도 한 번만 닫는다. */
  close(): Promise<void> {
    this.closing ??= this.pool.end();
    return this.closing;
  }

  // ------------------------------------------------------------ 트랜잭션

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  private lock(c: PoolClient, scope: string, key: string): Promise<unknown> {
    return c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${scope}:${key}`]);
  }

  // ------------------------------------------------------------ 상태

  async health(): Promise<StoreHealth> {
    const v = await this.pool.query<Row>("SELECT current_setting('server_version') AS v");
    const migration = await latestApplied(this.pool);
    const expected = listMigrations().at(-1) ?? null;
    return { up: true, migration, serverVersion: str(v.rows[0]?.['v']), migrationPending: migration !== expected };
  }

  // ------------------------------------------------------------ 계좌

  private accountOf(r: Row): AccountRecord {
    const floor = r['cash_floor'] as Record<string, string>;
    return {
      accountId: str(r['account_id']),
      displayName: str(r['display_name']),
      currencies: (r['currencies'] as string[]).map(parseCurrency),
      cashFloor: Object.fromEntries(Object.entries(floor).map(([c, v]) => [parseCurrency(c), Decimal.parse(v)])),
    };
  }

  async accounts(): Promise<readonly AccountRecord[]> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.account WHERE archived_at IS NULL ORDER BY seq');
    return r.rows.map((x) => this.accountOf(x));
  }

  async account(accountId: string): Promise<AccountRecord | undefined> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.account WHERE account_id = $1 AND archived_at IS NULL', [accountId]);
    const row = r.rows[0];
    return row === undefined ? undefined : this.accountOf(row);
  }

  // ------------------------------------------------------------ 원장

  async ledgerPage(accountId: string, afterSeq: number, limit: number): Promise<LedgerPage> {
    const [page, last] = await Promise.all([
      this.pool.query<Row>('SELECT * FROM qh.ledger_event WHERE account_id = $1 AND account_seq > $2 ORDER BY account_seq LIMIT $3', [accountId, afterSeq, limit + 1]),
      this.pool.query<Row>('SELECT coalesce(max(account_seq), 0) AS n FROM qh.ledger_event WHERE account_id = $1', [accountId]),
    ]);
    return { events: page.rows.slice(0, limit).map(ledgerEventOf), lastSeq: Number(last.rows[0]?.['n'] ?? 0), hasMore: page.rows.length > limit };
  }

  private async ledgerOn(db: Db, accountId: string): Promise<LedgerEvent[]> {
    const r = await db.query<Row>('SELECT * FROM qh.ledger_event WHERE account_id = $1 ORDER BY account_seq', [accountId]);
    return r.rows.map(ledgerEventOf);
  }

  async ledgerAll(accountId: string): Promise<readonly LedgerEvent[]> {
    return this.ledgerOn(this.pool, accountId);
  }

  async appendLedger(accountId: string, decide: (existing: readonly LedgerEvent[], reservations: Reservations) => IngestDecision): Promise<AppendOutcome> {
    return this.tx((c) => this.appendLedgerIn(c, accountId, decide));
  }

  /** 이미 열린 트랜잭션(c) 안에서 붙인다 — 체결 반영이 예약·주문 변경과 함께 커밋되도록. */
  async appendLedgerIn(c: PoolClient, accountId: string, decide: (existing: readonly LedgerEvent[], reservations: Reservations) => IngestDecision): Promise<AppendOutcome> {
    return (async () => {
      await this.lock(c, 'ledger', accountId);
      const existing = await this.ledgerOn(c, accountId);
      const decision = decide(existing, await this.reservationsOn(c, accountId));
      if (decision.kind === 'DUPLICATE') return { created: false, event: decision.existing };
      const e = decision.event;
      const seq = (existing.at(-1)?.seq ?? 0) + 1;
      await c.query(
        `INSERT INTO qh.ledger_event (event_id, account_id, environment, event_type, currency, settled_cash_delta, unsettled_cash_delta,
           instrument_id, quantity_delta, cost_delta, cost_status, settle_at, economic_at, recorded_at, source_ref, parent_ref,
           payload, payload_hash, schema_version, account_seq)
         VALUES ($1,$2,'SYNTHETIC',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,1,$18)`,
        [
          e.eventId, accountId, e.eventType, e.currency, e.settledCashDelta.toString(), e.unsettledCashDelta.toString(),
          e.instrumentId, e.quantityDelta.toString(), decText(e.costDelta), e.costStatus,
          e.settleAt === null ? null : iso(e.settleAt), iso(e.economicAt), iso(e.recordedAt), e.sourceRef, e.parentRef,
          JSON.stringify(encode(e)), e.payloadHash, seq,
        ],
      );
      return { created: true, event: Object.freeze({ ...e, seq }) };
    })();
  }

  /** 트랜잭션 안의 읽기 전용 뷰: 같은 클라이언트로 읽는 PgStore(쓰기 메서드는 쓰지 않는다). */
  boundTo(client: PoolClient): PgStore {
    return new PgStore(client as unknown as Pool);
  }

  // ------------------------------------------------------------ 예약

  private async reservationsOn(db: Db, accountId: string): Promise<Reservations> {
    const r = await db.query<Row>(
      `SELECT kind, currency, instrument_id, sum(amount_remaining) AS amount, sum(qty_remaining) AS qty
         FROM qh.reservation WHERE account_id = $1 AND status = 'ACTIVE' GROUP BY kind, currency, instrument_id`,
      [accountId],
    );
    const cash = new Map<CurrencyCode, Decimal>();
    const quantity = new Map<string, bigint>();
    for (const x of r.rows) {
      if (x['kind'] === 'CASH') cash.set(parseCurrency(x['currency']), dec(x['amount']));
      else quantity.set(str(x['instrument_id']), BigInt(str(x['qty'])));
    }
    return { cash, quantity };
  }

  reservations(accountId: string): Promise<Reservations> {
    return this.reservationsOn(this.pool, accountId);
  }

  async acceptedOrderIds(accountId: string): Promise<readonly string[]> {
    // 접수된 주문 = 브로커가 받았거나 받았는지 모르는(UNKNOWN) 주문. 아직 내보내지 않은 RESERVED와 끝난 주문은 아니다.
    const r = await this.pool.query<Row>(
      `SELECT intent_id FROM qh.order_intent WHERE account_id = $1
         AND status IN ('SUBMITTING','UNKNOWN','ACCEPTED','PARTIALLY_FILLED','CANCEL_PENDING') ORDER BY created_at, intent_id`,
      [accountId],
    );
    return r.rows.map((x) => str(x['intent_id']));
  }

  async activeReservationIds(accountId: string): Promise<readonly string[]> {
    const r = await this.pool.query<Row>("SELECT reservation_id FROM qh.reservation WHERE account_id = $1 AND status = 'ACTIVE' ORDER BY created_at, reservation_id", [accountId]);
    return r.rows.map((x) => str(x['reservation_id']));
  }

  // ------------------------------------------------------------ 시세·환율·브로커 관측

  async quote(instrumentId: string): Promise<QuoteObservation | undefined> {
    const r = await this.pool.query<Row>(
      `SELECT o.*, b.query_status FROM qh.price_observation o JOIN qh.quote_batch b ON b.batch_id = o.batch_id
        WHERE o.instrument_id = $1 ORDER BY o.obs_seq DESC LIMIT 1`,
      [instrumentId],
    );
    const row = r.rows[0];
    return row === undefined ? undefined : quoteOf(row);
  }

  async verifiedFx(): Promise<readonly FxRate[]> {
    const r = await this.pool.query<Row>("SELECT base_currency, quote_currency, rate FROM qh.fx_observation WHERE verification = 'VERIFIED' ORDER BY as_of, observation_id");
    return r.rows.map((x) => FxRate.parse({ base: x['base_currency'], quote: x['quote_currency'], rate: dec(x['rate']).toString() }));
  }

  async brokerObservation(accountId: string): Promise<BrokerObservation | undefined> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.broker_observation WHERE account_id = $1 ORDER BY observation_seq DESC LIMIT 1', [accountId]);
    const x = r.rows[0];
    if (x === undefined) return undefined;
    const cash = new Map<CurrencyCode, { settled: Decimal; unsettled: Decimal }>();
    for (const [cur, v] of Object.entries(x['cash'] as Record<string, { settled: string; unsettled: string }>)) {
      cash.set(parseCurrency(cur), { settled: Decimal.parse(v.settled), unsettled: Decimal.parse(v.unsettled) });
    }
    const positions = new Map<string, bigint>(Object.entries(x['positions'] as Record<string, string>).map(([id, q]) => [id, BigInt(q)]));
    return { queryStatus: str(x['query_status']) as BrokerQueryStatus, observedAt: at(x['observed_at']), cash, positions };
  }

  // ------------------------------------------------------------ 대사

  async reconciliations(accountId: string): Promise<readonly ReconResult[]> {
    const r = await this.pool.query<Row>('SELECT recon_id FROM qh.reconciliation WHERE account_id = $1 ORDER BY seq', [accountId]);
    const out: ReconResult[] = [];
    for (const x of r.rows) {
      const one = await this.reconciliationById(str(x['recon_id']));
      if (one !== undefined) out.push(one);
    }
    return out;
  }

  async latestReconciliation(accountId: string): Promise<ReconResult | undefined> {
    const r = await this.pool.query<Row>('SELECT recon_id FROM qh.reconciliation WHERE account_id = $1 ORDER BY seq DESC LIMIT 1', [accountId]);
    return r.rows[0] === undefined ? undefined : this.reconciliationById(str(r.rows[0]['recon_id']));
  }

  private async reconciliationById(reconId: string): Promise<ReconResult | undefined> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.reconciliation WHERE recon_id = $1', [reconId]);
    const x = r.rows[0];
    if (x === undefined) return undefined;
    const items = await this.pool.query<Row>('SELECT * FROM qh.reconciliation_item WHERE recon_id = $1 ORDER BY item_no', [x['recon_id']]);
    const status = str(x['status']) as ReconResult['status'];
    return Object.freeze({
      reconId: str(x['recon_id']),
      accountId: str(x['account_id']),
      status,
      final: status === 'READY',
      brokerQueryStatus: str(x['broker_query_status']) as BrokerQueryStatus,
      ledgerSeq: Number(x['ledger_seq']),
      reasons: x['reasons'] as ReconReason[],
      items: items.rows.map(
        (i): ReconItem => ({ itemKey: str(i['item_key']), ledgerValue: strOrNull(i['ledger_value']), brokerValue: strOrNull(i['broker_value']), status: str(i['status']) as ReconItem['status'] }),
      ),
      runAt: at(x['run_at']),
    });
  }

  async saveReconciliation(result: ReconResult): Promise<void> {
    await this.tx(async (c) => {
      const ins = await c.query(
        `INSERT INTO qh.reconciliation (recon_id, account_id, ledger_seq, broker_snapshot_hash, broker_query_status, status, reasons, run_at)
         VALUES ($1,$2,$3,NULL,$4,$5,$6,$7) ON CONFLICT (recon_id) DO NOTHING`,
        [result.reconId, result.accountId, result.ledgerSeq, result.brokerQueryStatus, result.status, JSON.stringify(result.reasons), iso(result.runAt)],
      );
      if (ins.rowCount === 0) return; // 같은 결과(같은 ID)는 한 번만 남는다
      let n = 0;
      for (const i of result.items) {
        await c.query('INSERT INTO qh.reconciliation_item (recon_id, item_key, ledger_value, broker_value, status, item_no) VALUES ($1,$2,$3,$4,$5,$6)', [
          result.reconId, i.itemKey, i.ledgerValue, i.brokerValue, i.status, n++,
        ]);
      }
    });
  }

  // ------------------------------------------------------------ 정책

  async policyHistory(accountId: string): Promise<PolicyHistory> {
    const p = await this.pool.query<Row>('SELECT policy_id, active_version_id FROM qh.policy WHERE account_id = $1', [accountId]);
    const pol = p.rows[0];
    if (pol === undefined) return { versions: [], activeVersionId: null };
    const v = await this.pool.query<Row>(
      `SELECT v.*, c.impact, c.impact_hash, c.applied_at FROM qh.policy_version v
         LEFT JOIN qh.policy_change c ON c.to_version_id = v.policy_version_id
        WHERE v.policy_id = $1 ORDER BY v.version`,
      [pol['policy_id']],
    );
    const versions = v.rows.map((x): PolicyVersion => {
      const stored = x['impact'] as { impact: PolicyChangeRecord['impact']; diff: PolicyChangeRecord['diff'] } | null;
      return Object.freeze({
        policyVersionId: str(x['policy_version_id']),
        policyId: str(x['policy_id']),
        accountId,
        version: Number(x['version']),
        contentHash: str(x['content_hash']),
        content: parsePolicyContent(x['content']),
        supersedesVersionId: strOrNull(x['supersedes_version_id']),
        createdAt: at(x['created_at']),
        change:
          stored === null
            ? null
            : Object.freeze({ impact: stored.impact, impactHash: str(x['impact_hash']), appliedAt: at(x['applied_at']), diff: stored.diff }),
      });
    });
    return { versions, activeVersionId: strOrNull(pol['active_version_id']) };
  }

  async appendPolicyVersion(version: PolicyVersion, effects: PolicyEffects): Promise<void> {
    await this.tx(async (c) => {
      await this.lock(c, 'policy', version.accountId);
      const cur = await c.query<Row>(
        `SELECT p.active_version_id, (SELECT count(*) FROM qh.policy_version v WHERE v.policy_id = p.policy_id) AS n
           FROM qh.policy p WHERE p.account_id = $1`,
        [version.accountId],
      );
      const have = cur.rows[0];
      const count = have === undefined ? 0 : Number(have['n']);
      const active = have === undefined ? null : strOrNull(have['active_version_id']);
      if (version.version !== count + 1 || version.supersedesVersionId !== active) {
        throw new Error('policy version conflict: another version was applied first');
      }
      if (have === undefined) {
        await c.query('INSERT INTO qh.policy (policy_id, account_id, sleeve_currency, active_version_id, created_at) VALUES ($1,$2,$3,NULL,$4)', [
          version.policyId, version.accountId, version.content.sleeveCurrency, iso(version.createdAt),
        ]);
      }
      await c.query(
        `INSERT INTO qh.policy_version (policy_version_id, policy_id, version, content, content_hash, supersedes_version_id, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [version.policyVersionId, version.policyId, version.version, JSON.stringify(policyToJson(version.content)), version.contentHash, version.supersedesVersionId, ACTOR_UNSPECIFIED, iso(version.createdAt)],
      );
      if (version.change !== null) {
        await c.query(
          `INSERT INTO qh.policy_change (change_id, policy_id, from_version_id, to_version_id, impact, impact_hash, applied_by, applied_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            `CHG-${version.policyVersionId}`, version.policyId, version.supersedesVersionId, version.policyVersionId,
            JSON.stringify({ impact: version.change.impact, diff: version.change.diff }), version.change.impactHash, ACTOR_UNSPECIFIED, iso(version.change.appliedAt),
          ],
        );
      }
      await c.query('UPDATE qh.policy SET active_version_id = $1 WHERE policy_id = $2', [version.policyVersionId, version.policyId]);
      if (effects.invalidateCandidateIds.length > 0) {
        await c.query(
          "UPDATE qh.order_candidate SET status = 'INVALIDATED', status_reason = 'POLICY_VERSION_CHANGED', status_at = $3 WHERE account_id = $1 AND candidate_id = ANY($2)",
          [version.accountId, [...effects.invalidateCandidateIds], iso(effects.at)],
        );
      }
      if (effects.invalidateApprovalIds.length > 0) {
        await c.query(
          "UPDATE qh.approval SET status = 'INVALIDATED', status_reason = 'APPROVAL_POLICY_VERSION_STALE', status_at = $3 WHERE account_id = $1 AND approval_id = ANY($2)",
          [version.accountId, [...effects.invalidateApprovalIds], iso(effects.at)],
        );
      }
    });
  }

  // ------------------------------------------------------------ 후보·판단·승인

  async candidates(accountId: string): Promise<readonly CandidateRecord[]> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.order_candidate WHERE account_id = $1 ORDER BY seq', [accountId]);
    return r.rows.map(candidateOf);
  }

  async candidate(accountId: string, candidateId: string): Promise<CandidateRecord | undefined> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.order_candidate WHERE account_id = $1 AND candidate_id = $2', [accountId, candidateId]);
    const row = r.rows[0];
    return row === undefined ? undefined : candidateOf(row);
  }

  async putCandidateIfAbsent(c: Candidate): Promise<{ readonly created: boolean; readonly record: CandidateRecord }> {
    const ins = await this.pool.query<Row>(
      `INSERT INTO qh.order_candidate (candidate_id, decision_id, account_id, environment, instrument_id, side, quantity, limit_price, fee_cap,
         reservation_amount, currency, policy_version_id, policy_hash, market_snapshot_hash, ledger_seq, rationale, intent_key, slot_start,
         content_hash, created_at, expires_at, status, status_reason, status_at)
       VALUES ($1,$2,$3,'SYNTHETIC',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'ACTIVE',NULL,$19)
       ON CONFLICT DO NOTHING RETURNING *`,
      [
        c.candidateId, c.decisionId, c.accountId, c.instrumentId, c.side, c.quantity.toString(), c.limitPrice.toString(), c.feeCap.toString(),
        decText(c.reservationAmount), c.currency, c.policyVersionId, c.policyHash, c.marketSnapshotHash, c.ledgerSeq, JSON.stringify(c.rationale), c.intentKey,
        iso(c.slotStart), c.contentHash, iso(c.createdAt), iso(c.expiresAt),
      ],
    );
    const made = ins.rows[0];
    if (made !== undefined) return { created: true, record: candidateOf(made) };
    const existing = await this.candidate(c.accountId, c.candidateId);
    if (existing === undefined) throw new Error('candidate conflict on (account, policy version, slot, intent) with a different candidate_id');
    return { created: false, record: existing };
  }

  private decisionOf(x: Row): DecisionRecord {
    const s = decode(x['snapshot']) as { outcome: BandDecision; ledgerSeq: number; marketSnapshotHash: string; candidateIds: string[] };
    return Object.freeze({
      decisionId: str(x['decision_id']),
      accountId: str(x['account_id']),
      policyVersionId: str(x['policy_version_id']),
      slotStart: at(x['slot_start']),
      trigger: str(x['trigger_type']) as 'BAND' | 'MANUAL',
      outcome: s.outcome,
      ledgerSeq: s.ledgerSeq,
      marketSnapshotHash: s.marketSnapshotHash,
      candidateIds: s.candidateIds,
      createdAt: at(x['created_at']),
    });
  }

  async putDecisionIfAbsent(d: DecisionRecord): Promise<DecisionRecord> {
    const snapshot = encode({ outcome: d.outcome, ledgerSeq: d.ledgerSeq, marketSnapshotHash: d.marketSnapshotHash, candidateIds: d.candidateIds });
    await this.pool.query(
      `INSERT INTO qh.rebalance_decision (decision_id, account_id, policy_version_id, slot_start, trigger_type, result, reasons, snapshot, content_hash, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (decision_id) DO NOTHING`,
      [d.decisionId, d.accountId, d.policyVersionId, iso(d.slotStart), d.trigger, d.outcome.result, JSON.stringify(encode(d.outcome.reasons)), JSON.stringify(snapshot), hashJson(encode(d.outcome)), iso(d.createdAt)],
    );
    const r = await this.pool.query<Row>('SELECT * FROM qh.rebalance_decision WHERE decision_id = $1', [d.decisionId]);
    const row = r.rows[0];
    if (row === undefined) throw new Error('decision was not stored');
    return this.decisionOf(row);
  }

  async decisions(accountId: string): Promise<readonly DecisionRecord[]> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.rebalance_decision WHERE account_id = $1 ORDER BY seq', [accountId]);
    return r.rows.map((x) => this.decisionOf(x));
  }

  async approvals(accountId: string): Promise<readonly ApprovalRecord[]> {
    const r = await this.pool.query<Row>('SELECT * FROM qh.approval WHERE account_id = $1 ORDER BY seq', [accountId]);
    return r.rows.map(approvalOf);
  }

  // ------------------------------------------------------------ 주체

  async findPrincipalByTokenSha256(sha256: string): Promise<Principal | undefined> {
    const r = await this.pool.query<Row>(
      `SELECT p.principal_id, p.role, coalesce(array_agg(pa.account_id) FILTER (WHERE pa.account_id IS NOT NULL), '{}') AS accounts
         FROM qh.principal p LEFT JOIN qh.principal_account pa ON pa.principal_id = p.principal_id
        WHERE p.token_sha256 = $1 AND p.revoked_at IS NULL GROUP BY p.principal_id, p.role`,
      [sha256],
    );
    const x = r.rows[0];
    if (x === undefined) return undefined;
    return { principalId: str(x['principal_id']), role: str(x['role']) as 'OWNER' | 'VIEWER', accountIds: new Set(x['accounts'] as string[]) };
  }

  // ------------------------------------------------------------ 시드·시험용(포트 밖; 보호 CLI가 오기 전까지의 입구)

  async upsertInstrument(i: Instrument): Promise<void> {
    await this.pool.query(
      `INSERT INTO qh.instrument (instrument_id, market, exchange, currency, product_type, support_status, status_reason, lot_size)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (instrument_id) DO NOTHING`,
      [i.instrumentId, i.market, i.exchange, i.currency, i.productType, i.supportStatus, i.statusReason, i.lotSize.toString()],
    );
  }

  /** 토큰 원문이 아니라 sha256만 저장한다. 이미 있으면 계좌 범위만 더한다(계좌가 아직 없으면 addAccount 뒤에 grantAccounts). */
  async addPrincipal(principalId: string, role: 'OWNER' | 'VIEWER', tokenSha256: string, now: Instant): Promise<void> {
    await this.pool.query(
      'INSERT INTO qh.principal (principal_id, role, token_sha256, authority_generation, created_at) VALUES ($1,$2,$3,1,$4) ON CONFLICT (principal_id) DO NOTHING',
      [principalId, role, tokenSha256, iso(now)],
    );
  }

  async grantAccounts(principalId: string, accountIds: readonly string[]): Promise<void> {
    for (const a of accountIds) {
      await this.pool.query('INSERT INTO qh.principal_account (principal_id, account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [principalId, a]);
    }
  }

  async revokePrincipal(principalId: string, now: Instant): Promise<void> {
    await this.pool.query('UPDATE qh.principal SET revoked_at = $2 WHERE principal_id = $1 AND revoked_at IS NULL', [principalId, iso(now)]);
  }

  async addAccount(a: AccountRecord, ownerPrincipalId: string, now: Instant): Promise<void> {
    await this.pool.query(
      `INSERT INTO qh.account (account_id, environment, display_name, owner_principal_id, authority_generation, created_at, currencies, cash_floor)
       VALUES ($1,'SYNTHETIC',$2,$3,1,$4,$5,$6) ON CONFLICT (account_id) DO NOTHING`,
      [a.accountId, a.displayName, ownerPrincipalId, iso(now), [...a.currencies], JSON.stringify(Object.fromEntries(Object.entries(a.cashFloor).map(([c, v]) => [c, v.toString()])))],
    );
    await this.pool.query('INSERT INTO qh.principal_account (principal_id, account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ownerPrincipalId, a.accountId]);
  }

  async putQuote(o: QuoteObservation): Promise<void> {
    await this.tx(async (c) => {
      const inst = await c.query<Row>('SELECT currency FROM qh.instrument WHERE instrument_id = $1', [o.instrumentId]);
      if (inst.rows[0] === undefined) throw new Error(`instrument ${o.instrumentId} is not in qh.instrument`);
      const status = o.fetch === 'FAILED' ? 'FAILED' : o.rows === 0 ? 'EMPTY' : !o.complete ? 'PARTIAL' : 'COMPLETE';
      const completeness = status === 'COMPLETE' ? (o.price !== null && o.asOf !== null ? 'COMPLETE' : 'FAILED') : status === 'PARTIAL' ? 'PARTIAL' : 'FAILED';
      const batchId = `QB-${randomUUID()}`;
      const payloadHash = hashJson(encode(o));
      await c.query('INSERT INTO qh.quote_batch (batch_id, source_id, requested, query_status, received_at, payload_hash) VALUES ($1,$2,$3,$4,$5,$6)', [
        batchId, o.sourceId, JSON.stringify([o.instrumentId]), status, iso(o.receivedAt), payloadHash,
      ]);
      const rev = await c.query<Row>(
        'SELECT coalesce(max(revision) + 1, 0) AS n FROM qh.price_observation WHERE source_id = $1 AND instrument_id = $2 AND as_of IS NOT DISTINCT FROM $3',
        [o.sourceId, o.instrumentId, o.asOf === null ? null : iso(o.asOf)],
      );
      await c.query(
        `INSERT INTO qh.price_observation (observation_id, batch_id, instrument_id, source_id, revision, price, currency, as_of, received_at, completeness, rights_status, payload_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'SYNTHETIC',$11)`,
        [`OBS-${randomUUID()}`, batchId, o.instrumentId, o.sourceId, Number(rev.rows[0]?.['n'] ?? 0), decText(o.price), inst.rows[0]['currency'], o.asOf === null ? null : iso(o.asOf), iso(o.receivedAt), completeness, payloadHash],
      );
    });
  }

  async addVerifiedFx(rate: FxRate, asOf: Instant): Promise<void> {
    await this.pool.query(
      "INSERT INTO qh.fx_observation (observation_id, base_currency, quote_currency, rate, as_of, source_id, verification) VALUES ($1,$2,$3,$4,$5,'fixture:core-v1','VERIFIED')",
      [`FX-${randomUUID()}`, rate.base, rate.quote, rate.rate.toString(), iso(asOf)],
    );
  }

  async setBrokerObservation(accountId: string, o: BrokerObservation): Promise<void> {
    const cash: Json = Object.fromEntries([...o.cash].map(([c, v]) => [c, { settled: v.settled.toString(), unsettled: v.unsettled.toString() }]));
    const positions: Json = Object.fromEntries([...o.positions].map(([id, q]) => [id, q.toString()]));
    const hash = createHash('sha256').update(JSON.stringify({ q: o.queryStatus, cash, positions }), 'utf8').digest('hex');
    await this.pool.query(
      'INSERT INTO qh.broker_observation (account_id, query_status, observed_at, cash, positions, snapshot_hash) VALUES ($1,$2,$3,$4,$5,$6)',
      [accountId, o.queryStatus, iso(o.observedAt), JSON.stringify(cash), JSON.stringify(positions), hash],
    );
  }
}

