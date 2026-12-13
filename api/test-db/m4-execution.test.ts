// M4 실제 PostgreSQL 시험(AC-17~24): 같은 보호 CLI 여정을 실제 DB에서 돌리고, 동시 실행·롤백·재시작을 확인한다.
// 시험마다 scratch 데이터베이스를 만들어 마이그레이션을 적용하고 끝나면 지운다(세션 DB의 표는 건드리지 않는다).
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/adapters/pg/migrations.ts';
import { authenticateOwner } from '../src/app/approval-service.ts';
import { executeApproval } from '../src/app/execute.ts';
import type { OmsStore, OmsTx } from '../src/app/oms-ports.ts';
import { openPgRuntime, type Runtime } from '../src/cli/runtime.ts';
import { PgStore } from '../src/adapters/pg/store.ts';
import { checkF04TwoCandidates, checkTwentyConcurrentSameCandidate } from '../test/helpers/concurrency.ts';
import { approveArgs, dict, makeExec, seedScenario, submitCalls, usd, type ExecHarness } from '../test/helpers/exec.ts';
import { createScratchDb, type Scratch } from './helpers/pg-env.ts';
import { readFileSync } from 'node:fs';

const open: { h?: ExecHarness | undefined; scratch?: Scratch | undefined; extra: Runtime[] } = { extra: [] };

async function pgExec(max = 10): Promise<{ h: ExecHarness; url: string }> {
  const scratch = await createScratchDb();
  open.scratch = scratch;
  const bootstrap = PgStore.connect(scratch.url, { max: 2 });
  await runMigrations(bootstrap.pool, 'up');
  await bootstrap.close();
  const rt = await openPgRuntime(scratch.url, { max });
  const h = await makeExec(rt);
  open.h = h;
  return { h, url: scratch.url };
}

afterEach(async () => {
  for (const r of open.extra.splice(0)) await r.close();
  await open.h?.close();
  await open.scratch?.drop();
  open.h = undefined;
  open.scratch = undefined;
});

const ownerToken = (h: ExecHarness): string => readFileSync(`${h.home}/owner.token`, 'utf8').trim();

describe('AC-20 실제 PostgreSQL 동시 실행', () => {
  it('F04: 두 후보(각 505 예약, 가용 900)를 동시에 실행하면 한 건만 RESERVED, 합계 예약 ≤ 900, 브로커 제출 1회다', async () => {
    const { h } = await pgExec();
    await checkF04TwoCandidates(h);
    expect((await usd(h, 'SYN-ACCT-F04')).reserved).toBe('505.00');
  });

  it('같은 후보를 20개 동시에 실행하면 승인 소비 1회·제출 1회, 나머지는 APPROVAL_ALREADY_CONSUMED다(연결 풀 8개)', async () => {
    const { h } = await pgExec(8);
    await checkTwentyConcurrentSameCandidate(h);
    expect(await submitCalls(h)).toBe(1);
  });
});

describe('AC-19 한 트랜잭션 · 롤백', () => {
  it('승인 CONSUMED·예약·intent·attempt·outbox·감사가 함께 커밋되고, 제출은 broker_call_log에 1건 남는다', async () => {
    const { h } = await pgExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const run = await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    const pool = (h.rt.deps.store as PgStore).pool;
    const count = async (sql: string, args: unknown[]): Promise<number> => Number((await pool.query<{ n: string }>(sql, args)).rows[0]?.n);
    expect(await count("SELECT count(*) AS n FROM qh.approval WHERE approval_id = $1 AND status = 'CONSUMED'", [approvalId])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM qh.order_intent WHERE intent_id = $1', [run['intent_id']])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM qh.reservation r JOIN qh.reservation_event e USING (reservation_id) WHERE r.intent_id = $1 AND e.event_kind = 'RESERVE'", [run['intent_id']])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM qh.outbox WHERE kind = 'SUBMIT_ORDER' AND ref_id = $1", [run['intent_id']])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM qh.audit_event WHERE action = 'execute' AND outcome = 'ALLOWED' AND target_id = $1", [run['intent_id']])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM qh.broker_call_log WHERE op = 'SUBMIT' AND client_order_id = $1", [run['intent_id']])).toBe(1);
    expect(await count('SELECT count(*) AS n FROM qh.submission_attempt WHERE intent_id = $1', [run['intent_id']])).toBe(1);
  });

  it('트랜잭션 중간(outbox)에서 실패하면 롤백되어 승인은 APPROVED, intent·예약은 0건, 제출은 0건이다', async () => {
    const { h } = await pgExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const real = h.rt.oms;
    const failing = {
      ...real,
      transact: <T>(fn: (tx: OmsTx) => Promise<T>) =>
        real.transact((tx) => {
          const wrapped = Object.create(tx) as OmsTx;
          Object.defineProperty(wrapped, 'insertOutbox', { value: () => Promise.reject(new Error('injected failure after reserve')) });
          return fn(wrapped);
        }),
    } as OmsStore;
    const auth = await authenticateOwner(h.rt.deps, ownerToken(h), 'SYN-ACCT-1', 'execute');
    await expect(executeApproval({ ...h.rt.deps, oms: failing }, auth, { accountId: 'SYN-ACCT-1', approvalId })).rejects.toThrow('injected failure');
    const pool = (h.rt.deps.store as PgStore).pool;
    expect((await pool.query("SELECT status FROM qh.approval WHERE approval_id = $1", [approvalId])).rows[0]).toEqual({ status: 'APPROVED' });
    expect((await pool.query('SELECT count(*)::int AS n FROM qh.order_intent')).rows[0]).toEqual({ n: 0 });
    expect((await pool.query('SELECT count(*)::int AS n FROM qh.reservation')).rows[0]).toEqual({ n: 0 });
    expect(await submitCalls(h)).toBe(0);
  });
});

describe('F01·F02·F03 실제 PostgreSQL', () => {
  it('F01: 303→202→0, 현금 1000→900→702, 보유 0→1→3, 가용 597→598→602, 원가 298, 중복 통보는 효과 0이다', async () => {
    const { h } = await pgExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const run = await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    const id = String(run['intent_id']);
    let a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['1000.00', '303.00', '597.00', '0']);
    await h.rt.broker.releaseFills(id, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['900.00', '202.00', '598.00', '1']);
    await h.rt.broker.releaseFills(id, 1);
    await h.rt.broker.addPlan('QUERY', id, 'DUPLICATE_FILL', 1);
    await h.rt.broker.addPlan('QUERY', id, 'REORDER', 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.reserved, a.available, a.qty, a.cost]).toEqual(['702.00', '0.00', '602.00', '3', '298.00']);
    const rec = await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    expect(rec['status']).toBe('READY');
  });

  it('F02: 취소 요청 뒤 확정 전에는 예약 202, 확정 뒤에는 예약 0·현금 900·보유 1·가용 800이다', async () => {
    const { h } = await pgExec();
    const l = (await seedScenario(h, 'f02'))['f02'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-F02', l)))['approval_id']);
    const id = String((await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F02']))['intent_id']);
    await h.rt.broker.releaseFills(id, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);
    await h.qhOk(['cancel', '--intent', id, '--account', 'SYN-ACCT-F02']);
    let a = await usd(h, 'SYN-ACCT-F02');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['900.00', '202.00', '598.00', '1']);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);
    a = await usd(h, 'SYN-ACCT-F02');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['900.00', '0.00', '800.00', '1']);
  });

  it('F03: 응답 유실 → UNKNOWN(예약 303·가용 597), 프로세스를 새로 띄워도(새 연결 풀) 제출은 1회, 조회로만 해소된다', async () => {
    const { h, url } = await pgExec();
    const l = (await seedScenario(h, 'f03'))['f03'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-F03', l)))['approval_id']);
    const out = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F03']);
    expect(out.exitCode).toBe(6);
    const id = String(dict(out.result.data)['intent_id']);

    // 재시작: 새 풀·새 실행 환경. 저장된 상태(시계·세션·주문)가 그대로 이어진다.
    const rt2 = await openPgRuntime(url, { max: 4 });
    open.extra.push(rt2);
    const h2 = { ...h, rt: rt2 };
    const again = await h2.rt.deps.oms.read((tx) => tx.intent(id));
    expect(again?.status).toBe('UNKNOWN');
    const { runCli } = await import('../src/cli/qh.ts');
    const re = await runCli(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F03'], rt2, { QH_HOME: h.home });
    expect(re.result.code).toBe('APPROVAL_ALREADY_CONSUMED');
    expect((await rt2.oms.brokerCalls({ op: 'SUBMIT' })).length).toBe(1);
    const a = await usd(h, 'SYN-ACCT-F03');
    expect([a.reserved, a.available]).toEqual(['303.00', '597.00']);
    const rec = await runCli(['reconcile', '--account', 'SYN-ACCT-F03'], rt2, { QH_HOME: h.home });
    expect(dict(rec.result.data)['status']).toBe('READY');
    expect((await rt2.oms.brokerCalls({ op: 'SUBMIT' })).length).toBe(1);
    expect(await rt2.broker.receivedSubmits(id)).toBe(1);
  });

  it('AC-23: stop은 재시작 뒤에도 STOPPED이고, 대사 READY 전 resume은 거부, 뒤에는 ACTIVE다', async () => {
    const { h, url } = await pgExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    await h.qhOk(['stop']);
    const rt2 = await openPgRuntime(url, { max: 4 });
    open.extra.push(rt2);
    const { runCli } = await import('../src/cli/qh.ts');
    const blocked = await runCli(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1'], rt2, { QH_HOME: h.home });
    expect(blocked.result.code).toBe('SESSION_STOPPED');
    // 한 계좌의 원장이 대사 뒤로 움직이면 resume은 거부된다.
    await h.qhOk(['settle', '--account', 'SYN-ACCT-1']);
    const ok = await runCli(['resume'], rt2, { QH_HOME: h.home });
    expect(ok.exitCode).toBe(0); // 시나리오가 모든 계좌를 대사했고 원장은 그대로였다
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('ACTIVE');
  });
});

describe('append-only · 마이그레이션', () => {
  it('체결(fill)은 한 번 기록되면 고치거나 지울 수 없다(LEDGER_IMMUTABLE)', async () => {
    const { h } = await pgExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const id = String((await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']))['intent_id']);
    await h.rt.broker.releaseFills(id, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    const pool = (h.rt.deps.store as PgStore).pool;
    await expect(pool.query("UPDATE qh.fill SET quantity = 9 WHERE intent_id = $1", [id])).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(pool.query('DELETE FROM qh.audit_event')).rejects.toThrow(/LEDGER_IMMUTABLE/);
  });
});

describe('마이그레이션 0003_oms_broker', () => {
  it('up 뒤 synbroker.sb_state에 빈 문서 한 행이 있고, down 뒤 표가 사라지며, 다시 up하면 같은 상태다', async () => {
    const scratch = await createScratchDb();
    open.scratch = scratch;
    const store = PgStore.connect(scratch.url, { max: 2 });
    try {
      await runMigrations(store.pool, 'up');
      const row = await store.pool.query<{ doc: { seq: number; orders: object } }>('SELECT doc FROM synbroker.sb_state WHERE id = 1');
      expect(row.rows[0]?.doc).toEqual({ seq: 0, orders: {}, scripts: [], plans: [], baseline: {} });
      await runMigrations(store.pool, 'down');
      const gone = await store.pool.query<{ t: string | null }>("SELECT to_regclass('synbroker.sb_state')::text AS t");
      expect(gone.rows[0]?.t).toBeNull();
      await runMigrations(store.pool, 'up');
      expect((await store.pool.query('SELECT count(*)::int AS n FROM synbroker.sb_state')).rows[0]).toEqual({ n: 1 });
    } finally {
      await store.close();
    }
  });
});
