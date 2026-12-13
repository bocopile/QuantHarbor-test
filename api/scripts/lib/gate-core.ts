// CORE 관문(`npm run gate:core`)의 본체. 명령을 순서대로 돌려 종료 코드·시험 수·판정을 docs/evidence/core-gate.json에 적는다.
// 판정: PASS(전부 통과) · FAIL(하나라도 실패) · BLOCKED(환경이 막아 못 돌림 — DATABASE_URL 없음 등). BLOCKED는 PASS가 아니다.
// tested_sha는 AgentCrew가 커밋한 뒤 채우므로 'pending'으로 둔다. DATABASE_URL 값은 증적에 남기지 않는다(있음/없음만).
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { runMigrations } from '../../src/adapters/pg/migrations.ts';
import { PgStore } from '../../src/adapters/pg/store.ts';
import { openPgRuntime } from '../../src/cli/runtime.ts';
import { JOURNEY_IDS, runJourney, type JourneyResult } from './journeys.ts';

export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED';

export interface GateStep {
  readonly id: string;
  /** 증적에 적는 명령(예: `npm test`). */
  readonly command: string;
  readonly file: string;
  readonly args: readonly string[];
  /** true면 'BLOCKED: …' 한 줄과 함께 시험 요약 없이 끝난 비정상 종료를 FAIL이 아니라 BLOCKED로 본다. */
  readonly blockable: boolean;
}

export interface TestCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly total: number;
}

export interface StepResult {
  readonly id: string;
  readonly command: string;
  readonly exit_code: number;
  readonly verdict: Verdict;
  readonly tests: TestCounts | null;
  readonly note: string;
}

export interface GateEvidence {
  readonly schema_version: 1;
  readonly gate: 'core';
  readonly verdict: Verdict;
  readonly tested_sha: 'pending';
  readonly run_at: string;
  readonly database: 'PRESENT' | 'ABSENT';
  readonly steps: readonly StepResult[];
  readonly journeys: readonly JourneyResult[] | readonly { readonly id: string; readonly verdict: 'BLOCKED'; readonly checks: 0; readonly detail: string }[];
  readonly totals: { readonly tests_passed: number; readonly tests_failed: number; readonly journeys_passed: number };
  readonly blocked_reason: string | null;
}

const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

/** vitest 요약 줄 `Tests  12 passed | 1 skipped (13)`에서 시험 수를 읽는다. 요약이 없으면 null. */
export function parseTestCounts(output: string): TestCounts | null {
  const line = output.replace(ANSI, '').split('\n').find((l) => /^\s*Tests\s+\d/.test(l));
  if (line === undefined) return null;
  const n = (word: string): number => {
    const m = new RegExp(`(\\d+) ${word}`).exec(line);
    return m?.[1] === undefined ? 0 : parseInt(m[1], 10);
  };
  const passed = n('passed');
  const failed = n('failed');
  const skipped = n('skipped') + n('todo');
  return { passed, failed, skipped, total: passed + failed + skipped };
}

export const DEFAULT_STEPS: readonly GateStep[] = [
  { id: 'test', command: 'npm test', file: 'npm', args: ['test'], blockable: false },
  { id: 'test:db', command: 'npm run test:db', file: 'npm', args: ['run', 'test:db'], blockable: true },
];

function runStep(step: GateStep, apiRoot: string, env: NodeJS.ProcessEnv): StepResult {
  const r = spawnSync(step.file, [...step.args], { cwd: apiRoot, env: { ...env, NO_COLOR: '1', FORCE_COLOR: '0' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 });
  const out = `${r.stdout}${r.stderr}`;
  const code = r.status ?? 1;
  const tests = parseTestCounts(out);
  if (code === 0) {
    const bad = tests !== null && (tests.failed > 0 || tests.total === 0);
    return { id: step.id, command: step.command, exit_code: code, verdict: bad ? 'FAIL' : 'PASS', tests, note: bad ? 'exit 0이지만 시험 요약이 실패이거나 비어 있다' : 'ok' };
  }
  const blocked = /^BLOCKED: .+$/m.exec(out.replace(ANSI, ''));
  if (step.blockable && blocked !== null && tests === null) return { id: step.id, command: step.command, exit_code: code, verdict: 'BLOCKED', tests: null, note: blocked[0].slice(0, 200) };
  return { id: step.id, command: step.command, exit_code: code, verdict: 'FAIL', tests, note: `exit ${code}` };
}

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** 여정마다 새 scratch 데이터베이스를 만들어 마이그레이션을 적용하고 실제 PostgreSQL 실행 환경으로 돌린다. 끝나면 지운다. */
export async function pgJourneys(adminUrl: string): Promise<JourneyResult[]> {
  const results: JourneyResult[] = [];
  for (const id of JOURNEY_IDS) {
    const name = `qh_gate_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      const url = withDatabase(adminUrl, name);
      const boot = PgStore.connect(url, { max: 2 });
      await runMigrations(boot.pool, 'up');
      await boot.close();
      const rt = await openPgRuntime(url, { max: 4 });
      try {
        results.push(await runJourney(id, rt));
      } finally {
        await rt.close();
      }
    } catch (e) {
      results.push({ id, verdict: 'FAIL', checks: 0, detail: e instanceof Error ? e.name : 'error' });
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }
  return results;
}

export interface GateOptions {
  readonly apiRoot: string;
  readonly outFile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly steps?: readonly GateStep[];
  /** 여정 실행기(시험에서 바꾼다). 기본은 실제 PostgreSQL. */
  readonly journeys?: (databaseUrl: string) => Promise<JourneyResult[]>;
}

export function overall(steps: readonly { verdict: Verdict }[], journeys: readonly { verdict: Verdict }[]): Verdict {
  const all = [...steps, ...journeys];
  if (all.some((s) => s.verdict === 'FAIL')) return 'FAIL';
  if (all.some((s) => s.verdict === 'BLOCKED')) return 'BLOCKED';
  return 'PASS';
}

export async function runGate(opts: GateOptions): Promise<GateEvidence> {
  const url = opts.env['DATABASE_URL'] ?? '';
  const steps = (opts.steps ?? DEFAULT_STEPS).map((s) => runStep(s, opts.apiRoot, opts.env));
  const dbStep = steps.find((s) => s.id === 'test:db');
  const dbBlockedNote = url === '' ? 'BLOCKED: DATABASE_URL 없음' : dbStep?.verdict === 'BLOCKED' ? dbStep.note : null;

  let journeys: GateEvidence['journeys'];
  if (dbBlockedNote !== null) {
    journeys = JOURNEY_IDS.map((id) => ({ id, verdict: 'BLOCKED' as const, checks: 0 as const, detail: dbBlockedNote }));
  } else {
    try {
      journeys = await (opts.journeys ?? pgJourneys)(url);
    } catch (e) {
      journeys = JOURNEY_IDS.map((id) => ({ id, verdict: 'FAIL' as const, checks: 0, detail: e instanceof Error ? e.name : 'error' }));
    }
  }

  const verdict = overall(steps, journeys);
  const evidence: GateEvidence = {
    schema_version: 1,
    gate: 'core',
    verdict,
    tested_sha: 'pending',
    run_at: new Date().toISOString(),
    database: url === '' ? 'ABSENT' : 'PRESENT',
    steps,
    journeys,
    totals: {
      tests_passed: steps.reduce((n, s) => n + (s.tests?.passed ?? 0), 0),
      tests_failed: steps.reduce((n, s) => n + (s.tests?.failed ?? 0), 0),
      journeys_passed: journeys.filter((j) => j.verdict === 'PASS').length,
    },
    blocked_reason: verdict === 'BLOCKED' ? (dbBlockedNote ?? steps.find((s) => s.verdict === 'BLOCKED')?.note ?? null) : null,
  };
  mkdirSync(opts.outFile.slice(0, opts.outFile.lastIndexOf('/')), { recursive: true });
  writeFileSync(opts.outFile, `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}
