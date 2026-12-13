// AC-26: DATABASE_URL이 없으면 test:db는 PASS가 아니라 BLOCKED다(문구 + 0이 아닌 종료 코드). 실제 DB 시험 자체는 test-db/ 에서 `npm run test:db`로 돈다.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const apiRoot = new URL('../', import.meta.url).pathname;

function run(script: string, args: string[], env: Record<string, string | undefined>) {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base['DATABASE_URL'];
  delete base['QH_TEST_ADMIN_URL'];
  const r = spawnSync(process.execPath, [script, ...args], { cwd: apiRoot, env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('AC-26 DB 관문: DATABASE_URL 없음 → BLOCKED', () => {
  it('npm run test:db가 가리키는 스크립트는 DATABASE_URL이 없으면 "BLOCKED: DATABASE_URL 없음"을 내고 exit 1이며 시험 통과 문구를 내지 않는다', () => {
    const scripts = (JSON.parse(readFileSync(`${apiRoot}package.json`, 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['test:db']).toBe('node scripts/test-db.ts');
    const r = run('scripts/test-db.ts', [], {});
    expect(r.status).toBe(1);
    expect(r.out).toContain('BLOCKED: DATABASE_URL 없음');
    expect(r.out).not.toMatch(/passed|PASS/);
  });

  it('DATABASE_URL이 빈 문자열이어도 같다', () => {
    const r = run('scripts/test-db.ts', [], { DATABASE_URL: '' });
    expect([r.status, r.out.includes('BLOCKED: DATABASE_URL 없음')]).toEqual([1, true]);
  });

  it('npm run migrate도 DATABASE_URL이 없으면 BLOCKED + exit 1이고, 방향이 틀리면 사용법 오류 exit 2다', () => {
    for (const dir of ['up', 'down']) {
      const r = run('scripts/migrate.ts', [dir], {});
      expect([r.status, r.out.includes('BLOCKED: DATABASE_URL 없음')]).toEqual([1, true]);
    }
    expect(run('scripts/migrate.ts', ['sideways'], {}).status).toBe(2);
  });

  it('DATABASE_URL이 있어도 서버에 닿지 않으면 BLOCKED(접속 못 함) exit 1이고 접속 정보를 출력하지 않는다', () => {
    const r = run('scripts/test-db.ts', [], { DATABASE_URL: 'postgres://qhuser:fakepw-not-real@127.0.0.1:1/qh' }); // agentcrew:allow-secret
    expect(r.status).toBe(1);
    expect(r.out).toContain('BLOCKED: DATABASE_URL로 접속하지 못함');
    expect(r.out).not.toMatch(/fakepw-not-real|qhuser/);
  });
});
