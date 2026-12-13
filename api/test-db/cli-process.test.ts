// 실제 `qh` 프로세스(node src/cli/main.ts)를 실제 PostgreSQL에 대고 돌린다: 종료 코드·stdout JSON 한 줄·토큰 파일 권한·재시작(프로세스마다 새 연결).
// 호출마다 새 프로세스이므로 가상 시계·세션·주문은 모두 DB에서 이어진다.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/adapters/pg/migrations.ts';
import { PgStore } from '../src/adapters/pg/store.ts';
import { dict, tmpHome } from '../test/helpers/exec.ts';
import { createScratchDb, type Scratch } from './helpers/pg-env.ts';

let scratch: Scratch | undefined;
afterEach(async () => {
  await scratch?.drop();
  scratch = undefined;
});

const API_ROOT = new URL('../', import.meta.url).pathname;

function qh(url: string, home: string, args: string[]): { status: number; out: Record<string, unknown> } {
  const r = spawnSync(process.execPath, ['src/cli/main.ts', ...args], { cwd: API_ROOT, env: { ...process.env, DATABASE_URL: url, QH_HOME: home }, encoding: 'utf8' });
  const line = r.stdout.trim().split('\n').at(-1) ?? '{}';
  return { status: r.status ?? -1, out: JSON.parse(line) as Record<string, unknown> };
}

describe('qh 프로세스 · F01~F03 · 실제 PostgreSQL', () => {
  it('init → seed f03 → approve → execute(exit 6 ORDER_STATE_UNKNOWN) → 프로세스를 다시 띄워도 제출은 1회, reconcile로 해소된다', async () => {
    scratch = await createScratchDb();
    const boot = PgStore.connect(scratch.url, { max: 2 });
    await runMigrations(boot.pool, 'up');
    await boot.close();
    const home = tmpHome();
    const url = scratch.url;

    const init = qh(url, home, ['init', '--fixture', 'core-v1']);
    expect([init.status, init.out['code']]).toEqual([0, 'OK']);
    expect((statSync(`${home}/owner.token`).mode & 0o777).toString(8)).toBe('600');
    expect(JSON.stringify(init.out)).not.toMatch(/"[A-Za-z0-9_-]{43}"/); // 토큰 원문은 stdout에 나오지 않는다
    const again = qh(url, home, ['init', '--fixture', 'core-v1']);
    expect([again.status, again.out['code']]).toEqual([5, 'IMPORT_CONFLICT']);

    const seeded = qh(url, home, ['seed', '--scenario', 'f03']);
    expect(seeded.status).toBe(0);
    const label = dict(dict(dict(seeded.out['data'])['labels'])['f03']) as Record<string, string>;
    const approve = qh(url, home, ['approve', '--candidate', label['candidate_id'] ?? '', '--account', 'SYN-ACCT-F03', '--env', 'SYNTHETIC', '--hash', label['hash'] ?? '', '--policy-version', label['policy_version'] ?? '', '--action', 'BUY', '--qty', '3']);
    expect(approve.status).toBe(0);
    const approvalId = String(dict(approve.out['data'])['approval_id']);

    const run = qh(url, home, ['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F03']);
    expect([run.status, run.out['code']]).toEqual([6, 'ORDER_STATE_UNKNOWN']);
    const retry = qh(url, home, ['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F03']);
    expect([retry.status, retry.out['code']]).toEqual([5, 'APPROVAL_ALREADY_CONSUMED']);

    const rec = qh(url, home, ['reconcile', '--account', 'SYN-ACCT-F03']);
    expect([rec.status, dict(rec.out['data'])['status']]).toEqual([0, 'READY']);
    const pool = PgStore.connect(url, { max: 2 });
    const submits = await pool.pool.query("SELECT count(*)::int AS n FROM qh.broker_call_log WHERE op = 'SUBMIT'");
    await pool.close();
    expect(submits.rows[0]).toEqual({ n: 1 });

    // 권한 없는 파일(0644)은 인증 거부다.
    writeFileSync(`${home}/loose.token`, 'fake-qh-m4-loose-token-0000000000000001\n', { mode: 0o644 }); // agentcrew:allow-secret
    const loose = qh(url, home, ['stop', '--owner-token-file', `${home}/loose.token`]);
    expect([loose.status, loose.out['code']]).toEqual([3, 'AUTH_INVALID']);
  });

  it('seed:preview — 빈 DB는 init으로, 이미 초기화된 DB는 auth viewer add로 같은 공용 VIEWER 토큰을 등록하고, owner.token이 없으면 exit 6이다', async () => {
    scratch = await createScratchDb();
    const url = scratch.url;
    const home = tmpHome();
    const seed = (h: string) => {
      const r = spawnSync(process.execPath, ['scripts/seed-preview.ts'], { cwd: API_ROOT, env: { ...process.env, DATABASE_URL: url, QH_HOME: h }, encoding: 'utf8' });
      return { status: r.status ?? -1, out: JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown> };
    };
    const first = seed(home); // 마이그레이션 + init
    expect([first.status, first.out['code']]).toEqual([0, 'OK']);
    const second = seed(home); // 이미 등록됨
    expect([second.status, second.out['code']]).toEqual([0, 'VIEWER_TOKEN_ALREADY_REGISTERED']);
    const missing = seed(tmpHome()); // 다른 QH_HOME: owner.token 없음
    expect([missing.status, missing.out['code']]).toEqual([6, 'PREVIEW_SEED_OWNER_TOKEN_MISSING']);
    const store = PgStore.connect(url, { max: 2 });
    const viewer = await store.findPrincipalByTokenSha256(createHash('sha256').update('fake-qh-preview-viewer-core-v1-synthetic-only', 'utf8').digest('hex'));
    await store.close();
    expect(viewer?.role).toBe('VIEWER');
    expect(viewer?.accountIds.has('SYN-ACCT-1')).toBe(true);
  });

  it('DATABASE_URL 없이 실행하면 BLOCKED이고 exit 6이다(성공처럼 보이지 않는다)', () => {
    const env = { ...process.env, QH_HOME: tmpHome() } as Record<string, string | undefined>;
    delete env['DATABASE_URL'];
    const r = spawnSync(process.execPath, ['src/cli/main.ts', 'stop'], { cwd: API_ROOT, env: env as NodeJS.ProcessEnv, encoding: 'utf8' });
    expect(r.status).toBe(6);
    expect(r.stderr).toContain('BLOCKED: DATABASE_URL 없음');
  });
});
