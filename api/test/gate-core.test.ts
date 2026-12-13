// AC-26 · AC-35: `npm run gate:core`의 판정 규칙. DATABASE_URL이 없으면 core-gate.json에 BLOCKED를 쓰고 PASS를 쓰지 않는다.
// 관문 본체(runGate)를 직접 부른다 — 진짜 `npm run gate:core`는 `npm test`를 다시 돌리므로 시험 안에서 부르면 끝없이 재귀한다.
// test:db 단계는 진짜 `scripts/test-db.ts`를 돌린다(DB 없음 · 접속 불가 시험).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { openMemoryRuntime } from '../src/cli/runtime.ts';
import { parseTestCounts, runGate, type GateEvidence, type GateStep } from '../scripts/lib/gate-core.ts';
import { JOURNEY_IDS, runJourney } from '../scripts/lib/journeys.ts';

const apiRoot = new URL('../', import.meta.url).pathname;
const node = process.execPath;

const stub = (id: string, command: string, code: number, text: string, blockable = false): GateStep => ({ id, command, file: node, args: ['-e', `console.log(${JSON.stringify(text)}); process.exit(${code})`], blockable });
const realTestDb: GateStep = { id: 'test:db', command: 'npm run test:db', file: node, args: ['scripts/test-db.ts'], blockable: true };

function envWith(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base['DATABASE_URL'];
  delete base['QH_TEST_ADMIN_URL'];
  return { ...base, ...extra };
}

async function gate(env: NodeJS.ProcessEnv, steps: GateStep[], journeys?: () => Promise<never[]>): Promise<{ evidence: GateEvidence; onDisk: GateEvidence }> {
  const outFile = `${mkdtempSync(`${tmpdir()}/qh-gate-out-`)}/core-gate.json`;
  const evidence = await runGate({ apiRoot, outFile, env, steps, ...(journeys === undefined ? {} : { journeys }) });
  return { evidence, onDisk: JSON.parse(readFileSync(outFile, 'utf8')) as GateEvidence };
}

describe('AC-26 CORE 관문: DATABASE_URL 없음 → BLOCKED', () => {
  it('DATABASE_URL이 없으면 gate:core는 core-gate.json에 BLOCKED를 쓰고 PASS를 쓰지 않으며, test:db는 exit 1이고 여정은 BLOCKED다', async () => {
    const { evidence, onDisk } = await gate(envWith({}), [stub('test', 'npm test', 0, 'Tests  3 passed (3)'), realTestDb]);
    expect(onDisk).toEqual(evidence);
    expect(onDisk.verdict).toBe('BLOCKED');
    expect(onDisk.blocked_reason).toBe('BLOCKED: DATABASE_URL 없음');
    expect(onDisk.database).toBe('ABSENT');
    expect(onDisk.tested_sha).toBe('pending');
    expect(onDisk.steps.map((s) => [s.command, s.exit_code, s.verdict])).toEqual([['npm test', 0, 'PASS'], ['npm run test:db', 1, 'BLOCKED']]);
    expect(onDisk.steps[0]?.tests).toEqual({ passed: 3, failed: 0, skipped: 0, total: 3 });
    expect(onDisk.journeys.map((j) => [j.id, j.verdict])).toEqual(JOURNEY_IDS.map((id) => [id, 'BLOCKED']));
    expect(onDisk.totals.journeys_passed).toBe(0);
  });

  it('DATABASE_URL이 있어도 서버에 닿지 않으면 BLOCKED이고, 여정을 돌리려 하지 않으며 접속 정보를 증적에 남기지 않는다', async () => {
    const secretUrl = 'postgres://qhuser:fakepw-not-real@127.0.0.1:1/qh'; // agentcrew:allow-secret
    const boom = (): Promise<never[]> => Promise.reject(new Error('journeys must not run when the database is unreachable'));
    const { onDisk } = await gate(envWith({ DATABASE_URL: secretUrl }), [stub('test', 'npm test', 0, 'Tests  1 passed (1)'), realTestDb], boom);
    expect(onDisk.verdict).toBe('BLOCKED');
    expect(onDisk.database).toBe('PRESENT');
    expect(onDisk.steps[1]?.note).toContain('BLOCKED: DATABASE_URL로 접속하지 못함');
    expect(onDisk.journeys.every((j) => j.verdict === 'BLOCKED')).toBe(true);
    expect(JSON.stringify(onDisk)).not.toMatch(/fakepw-not-real|qhuser/);
  });

  it('시험이 실패하면 DB가 없어도 FAIL이다(실패는 BLOCKED보다 우선한다)', async () => {
    const { onDisk } = await gate(envWith({}), [stub('test', 'npm test', 1, 'Tests  2 failed | 1 passed (3)'), realTestDb]);
    expect(onDisk.verdict).toBe('FAIL');
    expect(onDisk.steps[0]).toMatchObject({ exit_code: 1, verdict: 'FAIL', tests: { passed: 1, failed: 2, total: 3 } });
  });

  it('exit 0이어도 시험 요약에 실패가 있거나 통과한 시험이 0개면 PASS가 아니고, 요약이 없는 명령은 종료 코드를 따른다', async () => {
    const empty = await gate(envWith({}), [stub('test', 'npm test', 0, 'no tests here')]);
    expect(empty.onDisk.steps[0]?.verdict).toBe('PASS'); // 요약이 없는 명령은 종료 코드를 따른다
    const failed = await gate(envWith({}), [stub('test', 'npm test', 0, 'Tests  1 failed | 4 passed (5)')]);
    expect(failed.onDisk.steps[0]?.verdict).toBe('FAIL');
    const zero = await gate(envWith({}), [stub('test', 'npm test', 0, 'Tests  0 passed (0)')]);
    expect(zero.onDisk.steps[0]?.verdict).toBe('FAIL');
  });

  it('모든 단계와 여정이 통과해야 PASS이고, 여정 하나가 FAIL이면 FAIL이다', async () => {
    const env = envWith({ DATABASE_URL: 'postgres://fake-host/never-contacted' }); // agentcrew:allow-secret
    const pass = (id: (typeof JOURNEY_IDS)[number]) => ({ id, verdict: 'PASS' as const, checks: 1, detail: 'stub' });
    const steps = [stub('test', 'npm test', 0, 'Tests  5 passed (5)'), stub('test:db', 'npm run test:db', 0, 'Tests  4 passed (4)', true)];
    const ok = await gate(env, steps, () => Promise.resolve(JOURNEY_IDS.map(pass) as never[]));
    expect(ok.onDisk.verdict).toBe('PASS');
    expect(ok.onDisk.totals).toEqual({ tests_passed: 9, tests_failed: 0, journeys_passed: 6 });
    expect(ok.onDisk.blocked_reason).toBeNull();

    const one = await gate(env, steps, () => Promise.resolve(JOURNEY_IDS.map((id) => (id === 'F04' ? { ...pass(id), verdict: 'FAIL' as const } : pass(id))) as never[]));
    expect(one.onDisk.verdict).toBe('FAIL');
  });

  it('vitest 요약 줄에서 통과·실패·건너뜀 수를 읽는다', () => {
    expect(parseTestCounts(' Test Files  3 passed (3)\n      Tests  291 passed | 2 skipped (293)\n')).toEqual({ passed: 291, failed: 0, skipped: 2, total: 293 });
    expect(parseTestCounts('      Tests  1 failed | 8 passed (9)')).toEqual({ passed: 8, failed: 1, skipped: 0, total: 9 });
    expect(parseTestCounts('nothing')).toBeNull();
  });
});

describe('AC-26 F01~F06 CLI 여정(관문이 실제 PostgreSQL에서 돌리는 것과 같은 코드)', () => {
  it.each(JOURNEY_IDS)('%s 여정이 새 실행 환경에서 통과한다', async (id) => {
    const r = await runJourney(id, openMemoryRuntime());
    expect(r).toMatchObject({ id, verdict: 'PASS' });
    expect(r.checks).toBeGreaterThan(2);
  });
});
