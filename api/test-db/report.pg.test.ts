// FR-23 · AC-25 · AC-26 실제 PostgreSQL: 보고 행(qh.report)·outbox·세션이 PostgreSQL에 남고, 재시작(새 실행 환경) 뒤에도 같다.
// memory와 같은 보호 CLI 여정이다. 시험마다 scratch 데이터베이스를 만들고 끝나면 지운다.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/adapters/pg/migrations.ts';
import { PgStore } from '../src/adapters/pg/store.ts';
import { openPgRuntime } from '../src/cli/runtime.ts';
import { approveArgs, dict, makeExec, seedScenario, type ExecHarness } from '../test/helpers/exec.ts';
import { createScratchDb, type Scratch } from './helpers/pg-env.ts';

const open: { h?: ExecHarness | undefined; scratch?: Scratch | undefined } = {};

async function pgExec(): Promise<{ h: ExecHarness; url: string }> {
  const scratch = await createScratchDb();
  open.scratch = scratch;
  const boot = PgStore.connect(scratch.url, { max: 2 });
  await runMigrations(boot.pool, 'up');
  await boot.close();
  const h = await makeExec(await openPgRuntime(scratch.url, { max: 6 }));
  open.h = h;
  return { h, url: scratch.url };
}

afterEach(async () => {
  await open.h?.close();
  await open.scratch?.drop();
  open.h = undefined;
  open.scratch = undefined;
});

async function runF01(h: ExecHarness): Promise<string> {
  const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
  const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
  const intentId = String((await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']))['intent_id']);
  for (let i = 0; i < 2; i++) {
    await h.rt.broker.releaseFills(intentId, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
  }
  await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
  return intentId;
}

describe('보고 · 실제 PostgreSQL', () => {
  it('F01 보고가 qh.report에 jsonb로 남고(현금 702·보유 3·원가 298, 대사 연결) HTTP 상세가 파일과 같으며, 두 번 만들어도 broker_call_log가 늘지 않는다', async () => {
    const { h } = await pgExec();
    await runF01(h);
    const pool = (h.rt.deps.store as PgStore).pool;
    const calls = async (): Promise<number> => Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM qh.broker_call_log')).rows[0]?.n);
    const before = await calls();

    const first = await h.qhOk(['report', '--account', 'SYN-ACCT-1', '--date', '2027-03-10']);
    const second = await h.qhOk(['report', '--account', 'SYN-ACCT-1', '--date', '2027-03-10']);
    expect(await calls()).toBe(before);

    const file = dict(JSON.parse(readFileSync(String(first['file_path']), 'utf8')));
    const row = (await pool.query<{ finality: string; delivery_status: string; recon_id: string; content: unknown; file_path: string }>('SELECT * FROM qh.report WHERE report_id = $1', [first['report_id']])).rows[0];
    expect([row?.finality, row?.delivery_status, row?.recon_id, row?.file_path]).toEqual(['FINAL', 'DELIVERED', first['recon_id'], first['file_path']]);
    expect(row?.content).toEqual(file['content']);
    const c = dict(file['content']);
    expect((c['cash'] as Record<string, unknown>[]).find((x) => x['currency'] === 'USD')).toMatchObject({ settled_cash: '702.00', reserved: '0.00' });
    expect((c['positions'] as Record<string, unknown>[]).find((x) => x['instrument_id'] === 'SYN-US-A')).toMatchObject({ quantity: '3', cost_basis: '298.00' });

    const detail = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-1/reports/${String(first['report_id'])}`)).body)['data']);
    expect(detail['content']).toEqual(file['content']);
    expect(dict(second)['report_id']).not.toBe(first['report_id']);
    expect(Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM qh.outbox WHERE kind = 'DELIVER_REPORT' AND status = 'DONE'")).rows[0]?.n)).toBe(2);
  });

  it('전달 실패는 report·outbox에 FAILED로, 세션은 STOPPED로 남고 새 연결(재시작)에서도 그대로이며 제출은 거부된다', async () => {
    const { h, url } = await pgExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const out = await h.qh(['report', '--account', 'SYN-ACCT-1', '--date', '2027-03-10', '--inject-delivery', 'fail']);
    expect([out.exitCode, out.result.code]).toEqual([6, 'REPORT_DELIVERY_FAILED']);

    const restarted = await openPgRuntime(url, { max: 2 });
    try {
      expect((await restarted.oms.read((tx) => tx.session()))?.status).toBe('STOPPED');
      const rows = await restarted.oms.reports('SYN-ACCT-1');
      expect(rows.map((r) => [r.deliveryStatus, r.filePath])).toEqual([['FAILED', null]]);
    } finally {
      await restarted.close();
    }
    const pool = (h.rt.deps.store as PgStore).pool;
    expect((await pool.query("SELECT status FROM qh.outbox WHERE kind = 'DELIVER_REPORT'")).rows).toEqual([{ status: 'FAILED' }]);
    const run = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect([run.exitCode, run.result.code]).toEqual([6, 'SESSION_STOPPED']);
    expect((await h.rt.oms.brokerCalls({ op: 'SUBMIT' })).length).toBe(0);
  });
});
