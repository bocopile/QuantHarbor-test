// `npm run test:db` — 실제 PostgreSQL 관문(AC-26, M4).
//  - DATABASE_URL이 없으면 'BLOCKED: DATABASE_URL 없음'을 내고 exit 1이다. PASS처럼 보이지 않는다(CORE 관문 증적에는 BLOCKED로 적는다).
//  - 있으면 마이그레이션 적용 · F01 여정(memory와 같은 결과) · 동시성 · 재시작 보존 · append-only 시험을 돌린다.
//    시험은 서버에 scratch 데이터베이스를 만들어 쓰고 지운다 — DATABASE_URL이 가리키는 DB의 표는 건드리지 않는다.
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const url = process.env['DATABASE_URL'] ?? '';
if (url === '') {
  console.error('BLOCKED: DATABASE_URL 없음');
  process.exit(1);
}

// 서버에 닿고 scratch DB를 만들 수 있는지 먼저 본다. 못 하면 시험이 아니라 환경이 막은 것이다(BLOCKED).
const probe = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
try {
  await probe.connect();
  const r = await probe.query<{ ok: boolean }>('SELECT (rolcreatedb OR rolsuper) AS ok FROM pg_roles WHERE rolname = current_user');
  if (r.rows[0]?.ok !== true) {
    console.error('BLOCKED: DATABASE_URL의 사용자에게 CREATE DATABASE 권한 없음(시험은 scratch 데이터베이스를 만든다)');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(`BLOCKED: DATABASE_URL로 접속하지 못함 (${e instanceof Error ? e.name : 'error'})`);
  process.exitCode = 1;
} finally {
  await probe.end().catch(() => undefined);
}
if (process.exitCode === 1) process.exit(1);

const vitest = new URL('../node_modules/vitest/vitest.mjs', import.meta.url).pathname;
const run = spawnSync(process.execPath, [vitest, 'run', '--config', 'vitest.db.config.ts'], {
  stdio: 'inherit',
  env: { ...process.env, QH_TEST_ADMIN_URL: url },
});
process.exit(run.status ?? 1);
