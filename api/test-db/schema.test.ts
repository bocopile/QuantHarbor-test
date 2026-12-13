// AC-26 · FR-01/FR-02/NFR-06: 마이그레이션(두 번 적용·되돌리기·데이터가 있을 때), append-only 원장, unique 제약, 재시작 보존, 롤백.
import { cpSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { latestApplied, listMigrations, MIGRATIONS_DIR, runMigrations } from '../src/adapters/pg/migrations.ts';
import { PgStore } from '../src/adapters/pg/store.ts';
import { createScratchDb, makePgEnv, type Scratch } from './helpers/pg-env.ts';

async function withPool<T>(url: string, fn: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

const ids = listMigrations();

describe('마이그레이션', () => {
  let scratch: Scratch;
  beforeAll(async () => {
    scratch = await createScratchDb();
  });
  afterAll(async () => {
    await scratch.drop();
  });

  it('빈 DB에 두 번 적용해도 같은 version에서 멈추고(두 번째는 바뀐 것 0), 추적 표에는 마이그레이션마다 한 줄만 있다', async () => {
    await withPool(scratch.url, async (pool) => {
      expect(await latestApplied(pool)).toBeNull();
      const first = await runMigrations(pool, 'up');
      expect(first).toEqual(ids);
      const version = await latestApplied(pool);
      expect(version).toBe(ids.at(-1));
      expect(await runMigrations(pool, 'up')).toEqual([]);
      expect(await latestApplied(pool)).toBe(version);
      const rows = await pool.query('SELECT version FROM public.qh_schema_migrations ORDER BY version');
      expect(rows.rows.map((r: { version: string }) => r.version)).toEqual(ids);
    });
  });

  it('동시에 두 곳에서 up을 돌려도 각 마이그레이션은 한 번만 적용된다', async () => {
    const s = await createScratchDb();
    try {
      const results = await Promise.all([0, 1, 2].map(() => withPool(s.url, (pool) => runMigrations(pool, 'up'))));
      expect(results.flat().sort()).toEqual(ids);
    } finally {
      await s.drop();
    }
  });

  it('전부 되돌리면 두 schema가 사라지고 추적 표가 비며, 다시 적용하면 같은 version에 돌아온다(up → down → up)', async () => {
    const s = await createScratchDb();
    try {
      await withPool(s.url, async (pool) => {
        await runMigrations(pool, 'up');
        expect(await runMigrations(pool, 'down')).toEqual([...ids].reverse());
        const gone = await pool.query("SELECT to_regnamespace('qh') AS qh, to_regnamespace('synbroker') AS sb");
        expect(gone.rows[0]).toEqual({ qh: null, sb: null });
        expect(await latestApplied(pool)).toBeNull();
        expect(await runMigrations(pool, 'up')).toEqual(ids);
        expect(await latestApplied(pool)).toBe(ids.at(-1));
      });
    } finally {
      await s.drop();
    }
  });

  it('이미 데이터가 있는 DB에 뒤 마이그레이션을 적용하면 기존 원장 행에 계좌별 연속 번호가 채워지고 원장은 계속 불변이다', async () => {
    const s = await createScratchDb();
    const first = mkdtempSync(join(tmpdir(), 'qh-mig-'));
    mkdirSync(first, { recursive: true });
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.startsWith(`${ids[0]}.`))) cpSync(new URL(f, MIGRATIONS_DIR), join(first, f));
    try {
      await withPool(s.url, async (pool) => {
        expect(await runMigrations(pool, 'up', pathToFileURL(`${first}/`))).toEqual([ids[0]]);
        await pool.query("INSERT INTO qh.principal (principal_id, role, token_sha256, authority_generation, created_at) VALUES ('P', 'OWNER', repeat('a', 64), 1, now())");
        for (const a of ['A1', 'A2']) {
          await pool.query("INSERT INTO qh.account (account_id, environment, display_name, owner_principal_id, authority_generation, created_at) VALUES ($1, 'SYNTHETIC', $1, 'P', 1, now())", [a]);
        }
        const ins = (acct: string, id: string) =>
          pool.query(
            `INSERT INTO qh.ledger_event (event_id, account_id, environment, event_type, currency, settled_cash_delta, unsettled_cash_delta, quantity_delta,
               cost_status, economic_at, recorded_at, source_ref, payload, payload_hash, schema_version)
             VALUES ($1, $2, 'SYNTHETIC', 'DEPOSIT', 'USD', 1, 0, 0, 'NOT_APPLICABLE', now(), now(), 't', '{}', repeat('b', 64), 1)`,
            [id, acct],
          );
        await ins('A1', 'e1');
        await ins('A2', 'e2');
        await ins('A1', 'e3');
        const rest = await runMigrations(pool, 'up');
        expect(rest).toEqual(ids.slice(1));
        const seqs = await pool.query('SELECT account_id, event_id, account_seq::int AS n FROM qh.ledger_event ORDER BY seq');
        expect(seqs.rows).toEqual([
          { account_id: 'A1', event_id: 'e1', n: 1 },
          { account_id: 'A2', event_id: 'e2', n: 1 },
          { account_id: 'A1', event_id: 'e3', n: 2 },
        ]);
        await expect(pool.query("UPDATE qh.ledger_event SET source_ref = 'x'")).rejects.toThrow(/LEDGER_IMMUTABLE/);
      });
    } finally {
      await s.drop();
    }
  });
});

describe('원장 불변 · unique 제약 · 재시작 보존 · 롤백', () => {
  let env: Awaited<ReturnType<typeof makePgEnv>>;
  beforeAll(async () => {
    env = await makePgEnv();
  });
  afterAll(async () => {
    await env.close();
  });

  const count = async (sql: string, params: unknown[] = []): Promise<number> => {
    const r = await env.pgStore.pool.query<{ n: number }>(sql, params);
    return r.rows[0]?.n ?? -1;
  };

  it('ledger_event의 UPDATE·DELETE·TRUNCATE는 DB 오류(LEDGER_IMMUTABLE)로 거부되고 행은 그대로다', async () => {
    const pool = env.pgStore.pool;
    const before = await count('SELECT count(*)::int AS n FROM qh.ledger_event');
    expect(before).toBeGreaterThan(0);
    await expect(pool.query("UPDATE qh.ledger_event SET settled_cash_delta = 0 WHERE account_id = 'SYN-ACCT-1'")).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(pool.query("DELETE FROM qh.ledger_event WHERE account_id = 'SYN-ACCT-1'")).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(pool.query('TRUNCATE qh.ledger_event')).rejects.toThrow(/LEDGER_IMMUTABLE/);
    expect(await count('SELECT count(*)::int AS n FROM qh.ledger_event')).toBe(before);
    expect(await count("SELECT count(*)::int AS n FROM qh.ledger_event WHERE account_id = 'SYN-ACCT-1' AND settled_cash_delta = 1000")).toBe(1);
  });

  it('같은 event_id를 다시 넣으면 unique 위반이고 같은 fill_id를 두 번 반영하면 두 번째는 통째로 롤백되어 원장 효과는 1회다', async () => {
    const pool = env.pgStore.pool;
    // 체결 한 건을 반영하는 한 트랜잭션: fill 행 + 그 체결의 원장 사건. fill_id가 중복이면 둘 다 취소된다.
    const applyFill = async (fillId: string): Promise<string> => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO qh.principal (principal_id, role, token_sha256, authority_generation, created_at) VALUES ('P-FILL', 'OWNER', repeat('c', 64), 1, now()) ON CONFLICT DO NOTHING`,
        );
        await c.query(
          `INSERT INTO qh.fill (fill_id, broker_order_id, intent_id, account_id, side, quantity, price, fee, currency, broker_seq, filled_at, payload_hash, applied_at)
           VALUES ($1, 'BRK-1', 'INT-FILL', 'SYN-ACCT-1', 'BUY', 1, 100, 1, 'USD', 1, now(), repeat('d', 64), now())`,
          [fillId],
        );
        await c.query(
          `INSERT INTO qh.ledger_event (event_id, account_id, environment, event_type, currency, settled_cash_delta, unsettled_cash_delta, instrument_id, quantity_delta,
             cost_status, economic_at, recorded_at, source_ref, parent_ref, payload, payload_hash, schema_version, account_seq)
           VALUES ($1, 'SYN-ACCT-1', 'SYNTHETIC', 'TRADE', 'USD', -101, 0, 'SYN-US-A', 1, 'UNKNOWN', now(), now(), 'synbroker', $2, '{}', repeat('e', 64), 1,
                   (SELECT max(account_seq) + 1 FROM qh.ledger_event WHERE account_id = 'SYN-ACCT-1'))`,
          [`TRADE-${fillId}`, fillId],
        );
        await c.query('COMMIT');
        return 'applied';
      } catch (e) {
        await c.query('ROLLBACK');
        return (e as { code?: string }).code ?? 'error';
      } finally {
        c.release();
      }
    };
    await seedBrokerChain(env); // fill이 가리키는 broker_order·intent(외래 키)
    const a = await applyFill('FILL-ONCE');
    const b = await applyFill('FILL-ONCE');
    expect([a, b]).toEqual(['applied', '23505']);
    expect(await count("SELECT count(*)::int AS n FROM qh.fill WHERE fill_id = 'FILL-ONCE'")).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM qh.ledger_event WHERE parent_ref = 'FILL-ONCE'")).toBe(1);
    // 같은 계좌에 같은 event_id: unique 위반
    await expect(
      pool.query(
        `INSERT INTO qh.ledger_event (event_id, account_id, environment, event_type, currency, settled_cash_delta, unsettled_cash_delta, quantity_delta, cost_status,
           economic_at, recorded_at, source_ref, payload, payload_hash, schema_version, account_seq)
         VALUES ('TRADE-FILL-ONCE', 'SYN-ACCT-1', 'SYNTHETIC', 'FEE', 'USD', 0, 0, 0, 'NOT_APPLICABLE', now(), now(), 't', '{}', repeat('f', 64), 1, 9999)`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('커밋된 원장 사건은 풀을 닫고 새 연결로 열어도 남아 있고(재시작 보존), 롤백된 쓰기는 0건이다', async () => {
    const event = (id: string) => ({
      event_id: id, event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: '5.00', economic_at: '2027-03-10T14:30:00Z', source_ref: 'test:persist',
    });
    const before = (await env.store.ledgerAll('SYN-ACCT-F03')).length;
    await env.ingest('SYN-ACCT-F03', event('PERSIST-1'));

    // 롤백: decide가 던지면 아무것도 남지 않는다
    await expect(
      env.store.appendLedger('SYN-ACCT-F03', () => {
        throw new Error('decide failed');
      }),
    ).rejects.toThrow('decide failed');
    expect((await env.store.ledgerAll('SYN-ACCT-F03')).length).toBe(before + 1);

    // 롤백: 트랜잭션 안에서 넣고 ROLLBACK하면 0건
    const c = await env.pgStore.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("INSERT INTO qh.setting (key, value, updated_at) VALUES ('rolled-back', 'x', now())");
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    expect(await count("SELECT count(*)::int AS n FROM qh.setting WHERE key = 'rolled-back'")).toBe(0);

    // 재시작: 풀을 닫고 같은 DB에 새 저장소로 연결
    await env.pgStore.close();
    const reopened = PgStore.connect(env.scratch.url);
    try {
      const events = await reopened.ledgerAll('SYN-ACCT-F03');
      expect(events.length).toBe(before + 1);
      expect(events.at(-1)).toMatchObject({ eventId: 'PERSIST-1', seq: before + 1 });
      expect((await reopened.accounts()).map((a) => a.accountId)).toContain('SYN-ACCT-F03');
      expect((await reopened.health()).migration).toBe(ids.at(-1));
    } finally {
      await reopened.close();
    }
  });
});

async function seedBrokerChain(env: Awaited<ReturnType<typeof makePgEnv>>): Promise<void> {
  // fill의 외래 키를 만족하는 최소 사슬(정책 → 판단 → 후보 → 승인 → 주문 의도 → 브로커 주문).
  const pool = env.pgStore.pool;
  await pool.query(
    `INSERT INTO qh.policy (policy_id, account_id, sleeve_currency, created_at) VALUES ('POL-CHAIN', 'SYN-ACCT-1', 'USD', now())`,
  );
  await pool.query(
    `INSERT INTO qh.policy_version (policy_version_id, policy_id, version, content, content_hash, created_by, created_at)
     VALUES ('POL-CHAIN-v1', 'POL-CHAIN', 1, '{}', repeat('1', 64), 'test', now())`,
  );
  await pool.query(
    `INSERT INTO qh.rebalance_decision (decision_id, account_id, policy_version_id, slot_start, trigger_type, result, reasons, snapshot, content_hash, created_at)
     VALUES ('DEC-CHAIN', 'SYN-ACCT-1', 'POL-CHAIN-v1', now(), 'MANUAL', 'CANDIDATE', '[]', '{}', 'h', now())`,
  );
  await pool.query(
    `INSERT INTO qh.order_candidate (candidate_id, decision_id, account_id, environment, instrument_id, side, quantity, limit_price, fee_cap, currency, policy_version_id,
       policy_hash, market_snapshot_hash, ledger_seq, rationale, intent_key, slot_start, content_hash, created_at, expires_at, status, status_at)
     VALUES ('CND-CHAIN', 'DEC-CHAIN', 'SYN-ACCT-1', 'SYNTHETIC', 'SYN-US-A', 'BUY', 1, 100, 1, 'USD', 'POL-CHAIN-v1', 'h', 'h', 3, '{}', 'k', now(), repeat('2', 64),
             now(), now() + interval '15 minutes', 'ACTIVE', now())`,
  );
  await pool.query(
    `INSERT INTO qh.approval (approval_id, candidate_id, account_id, environment, principal_id, authority_generation, candidate_hash, policy_version_id, action, quantity,
       decision, valid_until, status, decided_at, status_at)
     VALUES ('APR-CHAIN', 'CND-CHAIN', 'SYN-ACCT-1', 'SYNTHETIC', 'PRN-OWNER-CORE-V1', 1, 'h', 'POL-CHAIN-v1', 'BUY', 1, 'APPROVE', now() + interval '10 minutes', 'CONSUMED', now(), now())`,
  );
  await pool.query(
    `INSERT INTO qh.order_intent (intent_id, client_order_id, approval_id, candidate_id, account_id, instrument_id, side, quantity, limit_price, fee_cap, currency, status,
       filled_qty, created_at, updated_at)
     VALUES ('INT-FILL', 'INT-FILL', 'APR-CHAIN', 'CND-CHAIN', 'SYN-ACCT-1', 'SYN-US-A', 'BUY', 1, 100, 1, 'USD', 'ACCEPTED', 0, now(), now())`,
  );
  await pool.query(
    `INSERT INTO qh.broker_order (broker_order_id, intent_id, broker_status, cum_filled_qty, leaves_qty, last_broker_seq, observed_at)
     VALUES ('BRK-1', 'INT-FILL', 'ACCEPTED', 0, 1, 0, now())`,
  );
}
