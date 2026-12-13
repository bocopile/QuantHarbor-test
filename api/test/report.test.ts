// FR-23 · AC-25 · SC-04 · SC-15: `qh report`와 보고 조회 API. 보호 CLI를 사람이 치는 것처럼 부르고,
// 값은 만들어진 보고 파일과 읽기 API 원본 응답에서 읽는다. 기대값은 기획서 9.1(F01: 현금 702·보유 3·예약 0·원가 298)과 수용 기준에서 왔다.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ingestLedgerEvent } from '../src/app/services.ts';
import { approveArgs, dict, makeExec, seedScenario, VIEWER, type ExecHarness } from './helpers/exec.ts';

const DATE = '2027-03-10';
let h: ExecHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const reportEnv = (env: ExecHarness): Record<string, string> => ({ QH_REPORT_DIR: `${env.home}/reports` });
const reportCmd = (account: string, extra: string[] = []): string[] => ['report', '--account', account, '--date', DATE, ...extra];
const deposit = (id: string) => ({ event_id: id, event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: '5.00', economic_at: '2027-03-10T14:30:00Z', source_ref: 'test:report' });

/** F01을 끝까지 돌린다(승인 → 실행 → 체결 둘). 대사는 하지 않는다. */
async function runF01(env: ExecHarness): Promise<{ candidateId: string; approvalId: string; intentId: string }> {
  const label = (await seedScenario(env, 'f01'))['f01'] ?? {};
  const approvalId = String((await env.qhOk(approveArgs('SYN-ACCT-1', label)))['approval_id']);
  const run = await env.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
  const intentId = String(run['intent_id']);
  await env.rt.broker.releaseFills(intentId, 1);
  await env.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
  await env.rt.broker.releaseFills(intentId, 1);
  await env.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
  return { candidateId: String(label['candidate_id']), approvalId, intentId };
}

const fileOf = (data: Record<string, unknown>): Record<string, unknown> => dict(JSON.parse(readFileSync(String(data['file_path']), 'utf8')));
const contentOf = (data: Record<string, unknown>): Record<string, unknown> => dict(fileOf(data)['content']);
const usd = (c: Record<string, unknown>) => (c['cash'] as Record<string, unknown>[]).find((x) => x['currency'] === 'USD') ?? {};
const posA = (c: Record<string, unknown>) => (c['positions'] as Record<string, unknown>[]).find((x) => x['instrument_id'] === 'SYN-US-A') ?? {};

describe('AC-25 qh report — F01 완료 뒤 보고', () => {
  it('F01 완료 뒤 보고에 현금 702·보유 3·예약 0·장부원가 298과 candidate→approval→intent→attempt→order→fill→ledger→reconciliation ID 사슬이 끊김 없이 들어간다', async () => {
    h = await makeExec();
    const ids = await runF01(h);
    const recon = await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    expect(recon['status']).toBe('READY');

    const data = await h.qhOk(reportCmd('SYN-ACCT-1'));
    // 만들어진 파일 두 개: <report_id>.json · .md
    expect(readdirSync(`${h.home}/reports`).sort()).toEqual([`${String(data['report_id'])}.json`, `${String(data['report_id'])}.md`]);
    const c = contentOf(data);

    expect([usd(c)['settled_cash'], usd(c)['reserved'], usd(c)['available'], usd(c)['unsettled_proceeds']]).toEqual(['702.00', '0.00', '602.00', '0.00']);
    expect([posA(c)['quantity'], posA(c)['reserved_quantity'], posA(c)['cost_basis']]).toEqual(['3', '0', '298.00']);
    expect([c['trading_date'], c['environment'], c['account_id']]).toEqual([DATE, 'SYNTHETIC', 'SYN-ACCT-1']);
    expect(c['as_of']).toBe('2027-03-10T14:30:00Z');
    expect((c['market_dates'] as Record<string, unknown>[]).map((m) => [m['market'], m['as_of_market_date']])).toEqual([['US', '2027-03-10'], ['KR', '2027-03-10']]);
    expect(c['costs']).toEqual([{ currency: 'USD', total_fees: '3.00', fill_count: 2 }]);
    expect(c['open_orders']).toEqual([]);
    expect(c['unknown_orders']).toEqual([]);

    // 끊김 없는 ID 사슬
    const chains = c['id_chains'] as Record<string, unknown>[];
    expect(chains).toHaveLength(1);
    const chain = dict(chains[0]);
    expect([chain['candidate_id'], chain['approval_id'], chain['intent_id']]).toEqual([ids.candidateId, ids.approvalId, ids.intentId]);
    expect(String(chain['attempt_id'])).toMatch(/^ATT-/);
    expect(String(chain['broker_order_id']).length).toBeGreaterThan(0);
    expect(chain['fill_ids']).toEqual(['F01-1', 'F01-2']);
    expect(chain['ledger_event_ids']).toEqual(expect.arrayContaining(['fill:F01-1', 'fill:F01-2']));
    expect(chain['reconciliation_id']).toBe(recon['recon_id']);
    expect(dict(c['reconciliation'])['recon_id']).toBe(recon['recon_id']);
    expect(data['finality']).toBe('FINAL');
  });

  it('HTTP로 읽은 보고는 파일과 같은 값이다(목록은 content 없이, 상세는 content와 함께)', async () => {
    h = await makeExec();
    await runF01(h);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    const data = await h.qhOk(reportCmd('SYN-ACCT-1'));
    const id = String(data['report_id']);

    const list = await h.get('/api/v1/accounts/SYN-ACCT-1/reports');
    expect(list.status).toBe(200);
    const rows = dict(list.body)['data'] as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      report_id: id, account_id: 'SYN-ACCT-1', trading_date: DATE, finality: 'FINAL', recon_id: data['recon_id'],
      content_hash: fileOf(data)['content_hash'], delivery_status: 'DELIVERED', created_at: '2027-03-10T14:30:00Z',
    });
    expect(dict(list.body)['state']).toBe('READY');

    const detail = await h.get(`/api/v1/accounts/SYN-ACCT-1/reports/${id}`);
    expect(detail.status).toBe(200);
    expect(dict(dict(detail.body)['data'])['content']).toEqual(contentOf(data));
    // 서버 내부 파일 경로는 응답에 내지 않는다.
    expect(JSON.stringify(detail.body)).not.toContain(h.home);
  });

  it('목록·상세는 인증과 계좌 범위를 따르고, 모르는 보고는 404, 이상한 쿼리는 400이다', async () => {
    h = await makeExec();
    await runF01(h);
    const data = await h.qhOk(reportCmd('SYN-ACCT-1'));
    expect((await h.get('/api/v1/accounts/SYN-ACCT-1/reports', null)).status).toBe(401);
    expect((await h.get(`/api/v1/accounts/SYN-ACCT-1/reports/${String(data['report_id'])}`, null)).status).toBe(401);
    expect((await h.get('/api/v1/accounts/NO-SUCH-ACCT/reports')).status).toBe(403);
    expect((await h.get('/api/v1/accounts/SYN-ACCT-1/reports/RPT-0000000000000000')).status).toBe(404);
    expect((await h.get('/api/v1/accounts/SYN-ACCT-1/reports?limit=0')).status).toBe(400);
    expect((await h.get('/api/v1/accounts/SYN-ACCT-1/reports?cursor=%%')).status).toBe(400);
    const post = await h.app.inject({ method: 'POST', url: '/api/v1/accounts/SYN-ACCT-1/reports', headers: { authorization: `Bearer ${VIEWER}` } });
    expect(post.statusCode).toBe(405); // 보고 생성은 CLI뿐이다
  });
});

describe('AC-25 잠정/확정', () => {
  it('대사가 PROVISIONAL(마지막 대사 뒤 체결이 들어옴)이면 보고에 잠정으로 표시되고 확정으로 쓰이지 않는다', async () => {
    h = await makeExec();
    await runF01(h); // 체결 반영 뒤 대사를 다시 하지 않았다
    const data = await h.qhOk(reportCmd('SYN-ACCT-1'));
    const c = contentOf(data);
    expect(data['finality']).toBe('PROVISIONAL');
    expect(c['finality']).toBe('PROVISIONAL');
    expect(dict(c['reconciliation'])['state']).toBe('PROVISIONAL');
    expect(dict(c['reconciliation'])['stale']).toBe(true);
    expect(dict((c['id_chains'] as unknown[])[0])['reconciliation_id']).toBeNull(); // 체결 이후의 대사가 없으니 연결하지 않는다
    const md = readFileSync(String(data['file_path']).replace(/\.json$/, '.md'), 'utf8');
    expect(md).toContain('잠정(PROVISIONAL)');
    expect(md).not.toContain('확정');
    const detail = await h.get(`/api/v1/accounts/SYN-ACCT-1/reports/${String(data['report_id'])}`);
    expect([dict(detail.body)['state'], dict(dict(detail.body)['data'])['finality']]).toEqual(['PROVISIONAL', 'PROVISIONAL']);
  });

  it('대사가 READY이면 확정으로 표시되고, 마크다운에도 확정(FINAL)이 적힌다', async () => {
    h = await makeExec();
    await runF01(h);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    const data = await h.qhOk(reportCmd('SYN-ACCT-1'));
    const md = readFileSync(String(data['file_path']).replace(/\.json$/, '.md'), 'utf8');
    expect(md).toContain('확정(FINAL)');
    expect(md).not.toContain('잠정');
  });

  it('UNKNOWN 주문이 있으면 대사가 맞아도 보고는 잠정이고 UNKNOWN 주문과 예약이 그대로 보인다', async () => {
    h = await makeExec();
    const label = (await seedScenario(h, 'f03'))['f03'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-F03', label)))['approval_id']);
    const run = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F03']);
    expect(run.exitCode).toBe(6);
    const data = await h.qhOk(reportCmd('SYN-ACCT-F03'));
    const c = contentOf(data);
    expect(data['finality']).toBe('PROVISIONAL');
    expect(c['unknown_orders']).toEqual([dict(run.result.data)['intent_id']]);
    expect([usd(c)['settled_cash'], usd(c)['reserved'], usd(c)['available']]).toEqual(['1000.00', '303.00', '597.00']);
    expect((c['open_orders'] as Record<string, unknown>[]).map((o) => o['status'])).toEqual(['UNKNOWN']);
  });
});

describe('AC-25 보고 재생성은 주문을 다시 내지 않는다', () => {
  it('보고를 두 번 생성해도 broker_call_log 건수·원장·주문·예약이 변하지 않는다', async () => {
    h = await makeExec();
    const ids = await runF01(h);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    const calls = async (): Promise<number> => (await h?.rt.oms.brokerCalls())?.length ?? -1;
    const ledger = async (): Promise<unknown> => dict((await h?.get('/api/v1/accounts/SYN-ACCT-1/ledger?limit=200'))?.body)['data'];
    const orders = async (): Promise<unknown> => dict((await h?.get('/api/v1/accounts/SYN-ACCT-1/orders'))?.body)['data'];
    const callsBefore = await calls();
    const submitsBefore = (await h.rt.oms.brokerCalls({ op: 'SUBMIT' })).length;
    const [ledgerBefore, ordersBefore] = [await ledger(), await orders()];

    const first = await h.qhOk(reportCmd('SYN-ACCT-1'));
    const second = await h.qhOk(reportCmd('SYN-ACCT-1'));

    expect(await calls()).toBe(callsBefore);
    expect((await h.rt.oms.brokerCalls({ op: 'SUBMIT' })).length).toBe(submitsBefore);
    expect(await ledger()).toEqual(ledgerBefore);
    expect(await orders()).toEqual(ordersBefore);
    expect([first['broker_calls'], second['broker_calls']]).toEqual([0, 0]);
    expect(await h.rt.broker.receivedSubmits(ids.intentId)).toBe(1);

    // 둘은 서로 다른 보고이고(새 ID), 같은 사실을 담으며 둘째는 첫째의 재생성으로 이어진다.
    expect(second['report_id']).not.toBe(first['report_id']);
    expect(fileOf(second)['content_hash']).toBe(fileOf(first)['content_hash']);
    expect(dict(contentOf(second)['relation'])).toMatchObject({ kind: 'REGENERATED', supersedes: first['report_id'] });
    expect(dict(contentOf(first)['relation'])).toMatchObject({ kind: 'FIRST', supersedes: null });
    expect(((dict((await h.get('/api/v1/accounts/SYN-ACCT-1/reports')).body)['data']) as unknown[]).length).toBe(2);
  });

  it('잠정 보고 뒤 대사로 확정되면 새 보고는 이전 보고를 확정하는 관계(FINALIZES)로 이어진다', async () => {
    h = await makeExec();
    await runF01(h);
    const prov = await h.qhOk(reportCmd('SYN-ACCT-1'));
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    const fin = await h.qhOk(reportCmd('SYN-ACCT-1'));
    expect([prov['finality'], fin['finality']]).toEqual(['PROVISIONAL', 'FINAL']);
    expect(dict(contentOf(fin)['relation'])).toMatchObject({ kind: 'FINALIZES', supersedes: prov['report_id'] });
  });
});

describe('AC-25 / SC-15 전달 실패', () => {
  it('전달 실패 주입 시 보고 상태 FAILED(REPORT_DELIVERY_FAILED), 운영 세션 STOPPED, 이후 신규 실행은 거부된다', async () => {
    h = await makeExec();
    // F01 후보를 승인해 두고 실행은 아직 하지 않는다. 세션은 ACTIVE(시나리오가 재개했다).
    const label = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', label)))['approval_id']);
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('ACTIVE');

    const out = await h.qh(reportCmd('SYN-ACCT-1', ['--inject-delivery', 'fail']), reportEnv(h));
    expect([out.exitCode, out.result.code]).toEqual([6, 'REPORT_DELIVERY_FAILED']);
    const data = dict(out.result.data);
    expect([data['delivery_status'], data['session_stopped'], data['file_path']]).toEqual(['FAILED', true, null]);
    expect(existsSync(`${h.home}/reports`)).toBe(false); // 아무 파일도 만들지 않았다

    const list = await h.get('/api/v1/accounts/SYN-ACCT-1/reports');
    expect(dict(list.body)['state']).toBe('FAILED');
    expect(((dict(list.body)['data']) as Record<string, unknown>[]).map((r) => [r['report_id'], r['delivery_status']])).toEqual([[data['report_id'], 'FAILED']]);
    const session = dict(dict((await h.get('/api/v1/ops/session')).body)['data']);
    expect([session['status'], session['reason_code'], session['accepts_new_submissions']]).toEqual(['STOPPED', 'REPORT_DELIVERY_FAILED', false]);

    // 이후 신규 실행은 거부되고 제출은 0건이다. 보고 실패는 거래 실패나 재주문이 아니다.
    const run = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect([run.exitCode, run.result.code]).toEqual([6, 'SESSION_STOPPED']);
    expect((await h.rt.oms.brokerCalls({ op: 'SUBMIT' })).length).toBe(0);

    // 재개는 수동뿐이다: 대사가 READY가 된 뒤 owner가 qh resume을 해야 ACTIVE가 된다.
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('STOPPED');
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F02']);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F03']);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F04']);
    await h.qhOk(['resume']);
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('ACTIVE');
  });

  it('전달 여부를 알 수 없으면(unknown) 보고 상태 UNKNOWN으로 기록하고 세션을 멈춘다', async () => {
    h = await makeExec();
    await seedScenario(h, 'f01');
    const out = await h.qh(reportCmd('SYN-ACCT-1', ['--inject-delivery', 'unknown']), reportEnv(h));
    expect([out.exitCode, out.result.code, dict(out.result.data)['delivery_status']]).toEqual([6, 'REPORT_DELIVERY_FAILED', 'UNKNOWN']);
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('STOPPED');
  });

  it('실제로 파일을 쓸 수 없어도(출력 경로가 파일) 같은 실패로 기록되고 세션이 멈춘다', async () => {
    h = await makeExec();
    await seedScenario(h, 'f01');
    const blocker = `${h.home}/not-a-dir`;
    writeFileSync(blocker, 'x');
    const out = await h.qh(reportCmd('SYN-ACCT-1'), { QH_REPORT_DIR: `${blocker}/reports` });
    expect([out.exitCode, out.result.code, dict(out.result.data)['delivery_status']]).toEqual([6, 'REPORT_DELIVERY_FAILED', 'FAILED']);
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('STOPPED');
  });

  it('잘못된 날짜·모르는 주입 값·권한 없는 호출은 보고를 남기지 않는다', async () => {
    h = await makeExec();
    await seedScenario(h, 'f01');
    const env = reportEnv(h);
    const badDate = await h.qh(['report', '--account', 'SYN-ACCT-1', '--date', '2027-02-30'], env);
    expect([badDate.exitCode, badDate.result.code, dict(dict(badDate.result.data)['detail'])['field']]).toEqual([2, 'SCHEMA_REQUIRED_FIELD_MISSING', 'date']);
    const noDate = await h.qh(['report', '--account', 'SYN-ACCT-1'], env);
    expect(noDate.exitCode).toBe(2);
    const badInject = await h.qh(reportCmd('SYN-ACCT-1', ['--inject-delivery', 'maybe']), env);
    expect(badInject.exitCode).toBe(2);
    const noAuth = await h.qh(reportCmd('SYN-ACCT-1', ['--owner-token-file', `${h.home}/missing.token`]), env);
    expect(noAuth.exitCode).toBe(3);
    const noAcct = await h.qh(reportCmd('SYN-NOPE'), env);
    expect(noAcct.exitCode).not.toBe(0);
    expect(((dict((await h.get('/api/v1/accounts/SYN-ACCT-1/reports')).body)['data']) as unknown[]).length).toBe(0);
  });
});

type ReconCase = 'READY' | 'PROVISIONAL' | 'BLOCKED';
describe('AC-25 대사 상태 × 보고 전달', () => {
  const cases: { recon: ReconCase; fail: boolean }[] = (['READY', 'PROVISIONAL', 'BLOCKED'] as const).flatMap((recon) => [
    { recon, fail: false },
    { recon, fail: true },
  ]);

  it.each(cases)('대사 $recon · 전달 실패=$fail', async (c) => {
    const { recon, fail } = c;
    h = await makeExec();
    await seedScenario(h, 'f01'); // 정책 적용·전 계좌 대사 READY·재개(ACTIVE)
    if (recon !== 'READY') await ingestLedgerEvent(h.rt.deps, 'SYN-ACCT-1', deposit('MATRIX-DEP')); // 브로커가 모르는 입금 → 원장이 대사보다 앞선다
    if (recon === 'BLOCKED') expect((await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']))['status']).toBe('BLOCKED');

    const out = await h.qh(reportCmd('SYN-ACCT-1', fail ? ['--inject-delivery', 'fail'] : []), reportEnv(h));
    const data = dict(out.result.data);
    const finality = recon === 'READY' ? 'FINAL' : 'PROVISIONAL';
    expect(data['finality']).toBe(finality);
    expect(data['delivery_status']).toBe(fail ? 'FAILED' : 'DELIVERED');
    expect(out.exitCode).toBe(fail ? 6 : 0);

    const detail = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-1/reports/${String(data['report_id'])}`)).body)['data']);
    expect([detail['finality'], detail['delivery_status']]).toEqual([finality, fail ? 'FAILED' : 'DELIVERED']);
    expect(dict(dict(detail['content'])['reconciliation'])['state']).toBe(recon);

    const session = dict(dict((await h.get('/api/v1/ops/session')).body)['data']);
    expect(session['status']).toBe(fail ? 'STOPPED' : 'ACTIVE');
    if (!fail) {
      const md = readFileSync(String(data['file_path']).replace(/\.json$/, '.md'), 'utf8');
      expect(md.includes('확정(FINAL)')).toBe(recon === 'READY');
      expect(md.includes('잠정(PROVISIONAL)')).toBe(recon !== 'READY');
    }
    expect((await h.rt.oms.brokerCalls({ op: 'SUBMIT' })).length).toBe(0);
  });
});
