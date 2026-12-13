// CORE 관문의 F01~F06 CLI 여정. `qh`와 같은 진입점(runCli)으로 사람이 치는 순서대로 명령을 실행하고, 값은 보고 파일(qh report)에서 읽는다.
// 기대값은 기획서 9.1·12.4에서 가져온 상수다(구현을 돌려 얻은 값이 아니다). 어긋나면 그 여정이 FAIL이다.
// 한 여정 = 새 실행 환경 하나(memory 시험 또는 PostgreSQL scratch DB). 호출자가 환경을 만들고 닫는다.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runCli, type CliOutcome } from '../../src/cli/qh.ts';
import type { Runtime } from '../../src/cli/runtime.ts';

// 합성 값(형식만 실제와 같다). 이 저장소 밖으로 나가지 않는다.
const VIEWER = 'fake-qh-gate-journey-viewer-token-001'; // agentcrew:allow-secret
const REPORT_DATE = '2027-03-10';

export type JourneyId = 'F01' | 'F02' | 'F03' | 'F04' | 'F05' | 'F06';
export const JOURNEY_IDS: readonly JourneyId[] = ['F01', 'F02', 'F03', 'F04', 'F05', 'F06'];

export interface JourneyResult {
  readonly id: JourneyId;
  readonly verdict: 'PASS' | 'FAIL';
  readonly checks: number;
  readonly detail: string;
}

type Dict = Record<string, unknown>;
const dict = (v: unknown): Dict => v as Dict;

class Journey {
  checks = 0;
  readonly home = mkdtempSync(`${tmpdir()}/qh-gate-`);
  readonly rt: Runtime;
  constructor(rt: Runtime) {
    this.rt = rt;
  }

  run(args: readonly string[]): Promise<CliOutcome> {
    return runCli(args, this.rt, { QH_HOME: this.home, QH_REPORT_DIR: `${this.home}/reports` });
  }

  async ok(args: readonly string[]): Promise<Dict> {
    const out = await this.run(args);
    if (out.exitCode !== 0) throw new Error(`qh ${args.join(' ')} → exit ${out.exitCode} ${out.result.code}`);
    return dict(out.result.data);
  }

  expect(label: string, actual: unknown, expected: unknown): void {
    this.checks += 1;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }

  async init(): Promise<void> {
    const viewerFile = `${this.home}/viewer-in.token`;
    writeFileSync(viewerFile, `${VIEWER}\n`, { mode: 0o600 });
    await this.ok(['init', '--fixture', 'core-v1', '--viewer-token-file', viewerFile]);
  }

  async seed(name: string): Promise<Record<string, Record<string, string>>> {
    return (await this.ok(['seed', '--scenario', name]))['labels'] as Record<string, Record<string, string>>;
  }

  approve(account: string, l: Record<string, string>, env = 'SYNTHETIC'): Promise<CliOutcome> {
    return this.run(['approve', '--candidate', l['candidate_id'] ?? '', '--account', account, '--env', env, '--hash', l['hash'] ?? '', '--policy-version', l['policy_version'] ?? '', '--action', l['action'] ?? '', '--qty', l['qty'] ?? '']);
  }

  async approveExecute(account: string, l: Record<string, string>): Promise<{ approvalId: string; out: CliOutcome; intentId: string }> {
    const a = await this.approve(account, l);
    if (a.exitCode !== 0) throw new Error(`approve → exit ${a.exitCode} ${a.result.code}`);
    const approvalId = String(dict(a.result.data)['approval_id']);
    const out = await this.run(['execute', '--approval', approvalId, '--account', account]);
    return { approvalId, out, intentId: String(dict(out.result.data)['intent_id']) };
  }

  sync(account: string): Promise<Dict> {
    return this.ok(['broker', 'sync', '--account', account]);
  }

  /** `qh report`를 실행하고 만들어진 JSON 파일의 content를 읽는다. 브로커 호출 수가 늘지 않았는지도 본다. */
  async report(account: string): Promise<Dict> {
    const before = (await this.rt.oms.brokerCalls()).length;
    const data = await this.ok(['report', '--account', account, '--date', REPORT_DATE]);
    this.expect('보고가 부른 브로커 호출', (await this.rt.oms.brokerCalls()).length - before, 0);
    const file = JSON.parse(readFileSync(String(data['file_path']), 'utf8')) as Dict;
    return dict(file['content']);
  }

  submits(): Promise<number> {
    return this.rt.oms.brokerCalls({ op: 'SUBMIT' }).then((c) => c.length);
  }
}

const usd = (content: Dict): Dict => (content['cash'] as Dict[]).find((c) => c['currency'] === 'USD') ?? {};
const posA = (content: Dict): Dict => (content['positions'] as Dict[]).find((p) => p['instrument_id'] === 'SYN-US-A') ?? {};

async function f01(j: Journey): Promise<string> {
  const l = (await j.seed('f01'))['f01'] ?? {};
  const run = await j.approveExecute('SYN-ACCT-1', l);
  j.expect('F01 제출', [run.out.exitCode, dict(run.out.result.data)['status']], [0, 'ACCEPTED']);
  await j.rt.broker.releaseFills(run.intentId, 1);
  await j.sync('SYN-ACCT-1');
  await j.rt.broker.releaseFills(run.intentId, 1);
  await j.sync('SYN-ACCT-1');
  j.expect('F01 대사', (await j.ok(['reconcile', '--account', 'SYN-ACCT-1']))['status'], 'READY');
  const c = await j.report('SYN-ACCT-1');
  const cash = usd(c);
  j.expect('F01 현금·예약', [cash['settled_cash'], cash['reserved'], cash['available']], ['702.00', '0.00', '602.00']);
  j.expect('F01 보유·원가', [posA(c)['quantity'], posA(c)['cost_basis']], ['3', '298.00']);
  j.expect('F01 구분', c['finality'], 'FINAL');
  const chain = dict((c['id_chains'] as unknown[])[0]);
  j.expect('F01 ID 사슬', [chain['intent_id'], chain['fill_ids'], chain['reconciliation_id'] !== null], [run.intentId, ['F01-1', 'F01-2'], true]);
  return 'cash 702.00 · reserved 0.00 · qty 3 · cost 298.00 · FINAL';
}

async function f02(j: Journey): Promise<string> {
  const l = (await j.seed('f02'))['f02'] ?? {};
  const run = await j.approveExecute('SYN-ACCT-F02', l);
  await j.rt.broker.releaseFills(run.intentId, 1);
  await j.sync('SYN-ACCT-F02');
  j.expect('F02 취소 요청', (await j.ok(['cancel', '--intent', run.intentId, '--account', 'SYN-ACCT-F02']))['status'], 'CANCEL_PENDING');
  await j.sync('SYN-ACCT-F02');
  await j.ok(['reconcile', '--account', 'SYN-ACCT-F02']);
  const c = await j.report('SYN-ACCT-F02');
  j.expect('F02 현금·예약·가용', [usd(c)['settled_cash'], usd(c)['reserved'], usd(c)['available']], ['900.00', '0.00', '800.00']);
  j.expect('F02 보유', posA(c)['quantity'], '1');
  return 'cash 900.00 · reserved 0.00 · available 800.00 · qty 1';
}

async function f03(j: Journey): Promise<string> {
  const l = (await j.seed('f03'))['f03'] ?? {};
  const run = await j.approveExecute('SYN-ACCT-F03', l);
  j.expect('F03 응답 유실', [run.out.exitCode, run.out.result.code], [6, 'ORDER_STATE_UNKNOWN']);
  const before = await j.report('SYN-ACCT-F03');
  j.expect('F03 보고(UNKNOWN 주문)', [before['unknown_orders'], before['finality'], usd(before)['reserved']], [[run.intentId], 'PROVISIONAL', '303.00']);
  const again = await j.run(['execute', '--approval', run.approvalId, '--account', 'SYN-ACCT-F03']);
  j.expect('F03 재요청', again.result.code, 'APPROVAL_ALREADY_CONSUMED');
  j.expect('F03 대사', (await j.ok(['reconcile', '--account', 'SYN-ACCT-F03']))['status'], 'READY');
  j.expect('F03 제출 횟수', await j.submits(), 1);
  return 'UNKNOWN 보고는 잠정 · 재제출 없음 · 제출 1회';
}

async function f04(j: Journey): Promise<string> {
  const labels = await j.seed('f04');
  const a = await j.approve('SYN-ACCT-F04', labels['f04a'] ?? {});
  const b = await j.approve('SYN-ACCT-F04', labels['f04b'] ?? {});
  const outs = await Promise.all(
    [a, b].map((x) => j.run(['execute', '--approval', String(dict(x.result.data)['approval_id']), '--account', 'SYN-ACCT-F04'])),
  );
  j.expect('F04 성공 1건', outs.filter((o) => o.exitCode === 0).length, 1);
  j.expect('F04 거부 코드', outs.filter((o) => o.exitCode !== 0).map((o) => o.result.code), ['INSUFFICIENT_AVAILABLE_CASH']);
  j.expect('F04 제출 횟수', await j.submits(), 1);
  const c = await j.report('SYN-ACCT-F04');
  j.expect('F04 예약', usd(c)['reserved'], '505.00');
  return 'reserved 505.00 · 제출 1회';
}

async function f05(j: Journey): Promise<string> {
  const labels = await j.seed('f01'); // F05 정책을 적용한다
  j.expect('F05 활성 정책', (await j.rt.deps.store.policyHistory('SYN-ACCT-1')).activeVersionId !== null, true);
  j.expect('F05 후보 라벨', typeof labels['f01']?.['candidate_id'], 'string');
  const policy = structuredClone(j.rt.core.raw.scenarios.F05.valid_policy) as unknown as Record<string, unknown>;
  policy['account_id'] = 'SYN-ACCT-1';
  policy['max_order_amount'] = '1000.00';
  ((policy['targets'] as Dict[])[0] ?? {})['weight'] = '0.55'; // 비중 합 110%
  const file = `${j.home}/bad-policy.json`;
  writeFileSync(file, JSON.stringify(policy));
  const bad = await j.run(['policy', 'diff', '--account', 'SYN-ACCT-1', '--file', file]);
  j.expect('F05 잘못된 정책', [bad.exitCode, bad.result.code], [4, 'POLICY_WEIGHT_SUM_INVALID']);
  return '유효 정책 적용 · 합 110% 정책은 POLICY_WEIGHT_SUM_INVALID(exit 4)';
}

async function f06(j: Journey): Promise<string> {
  const l = (await j.seed('f01'))['f01'] ?? {};
  const env = await j.approve('SYN-ACCT-1', l, 'PRODUCTION');
  j.expect('F06 다른 환경', [env.exitCode, env.result.code], [4, 'ENVIRONMENT_MISMATCH']);
  const wrongToken = `${j.home}/wrong.token`;
  writeFileSync(wrongToken, 'fake-qh-gate-journey-wrong-owner-token-01\n', { mode: 0o600 }); // agentcrew:allow-secret
  const auth = await j.run(['approve', '--candidate', l['candidate_id'] ?? '', '--account', 'SYN-ACCT-1', '--env', 'SYNTHETIC', '--hash', l['hash'] ?? '', '--policy-version', l['policy_version'] ?? '', '--action', l['action'] ?? '', '--qty', l['qty'] ?? '', '--owner-token-file', wrongToken]);
  j.expect('F06 잘못된 권한', auth.exitCode, 3);
  j.expect('F06 제출 0회', await j.submits(), 0);
  return '다른 환경 → ENVIRONMENT_MISMATCH(4) · 잘못된 토큰 → exit 3 · 제출 0회';
}

const BODY: Record<JourneyId, (j: Journey) => Promise<string>> = { F01: f01, F02: f02, F03: f03, F04: f04, F05: f05, F06: f06 };

/** 여정 하나를 새 환경에서 돌린다. 예외는 FAIL 한 줄로 바뀐다(스택·비밀값을 내지 않는다). */
export async function runJourney(id: JourneyId, rt: Runtime): Promise<JourneyResult> {
  const j = new Journey(rt);
  try {
    await j.init();
    const detail = await BODY[id](j);
    return { id, verdict: 'PASS', checks: j.checks, detail };
  } catch (e) {
    return { id, verdict: 'FAIL', checks: j.checks, detail: e instanceof Error ? e.message.slice(0, 300) : 'unknown error' };
  }
}
