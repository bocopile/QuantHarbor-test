// 마이그레이션 실행기. 사용: node scripts/migrate.ts up|down   (DATABASE_URL 필요)
// DATABASE_URL이 없으면 'BLOCKED: DATABASE_URL 없음'을 내고 exit 1이다(성공처럼 보이지 않는다).
import pg from 'pg';
import { latestApplied, runMigrations } from '../src/adapters/pg/migrations.ts';

const direction = process.argv[2];
if (direction !== 'up' && direction !== 'down') {
  console.error('usage: node scripts/migrate.ts up|down');
  process.exit(2);
}
const url = process.env['DATABASE_URL'] ?? '';
if (url === '') {
  console.error('BLOCKED: DATABASE_URL 없음');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 2 });
try {
  const changed = await runMigrations(pool, direction);
  for (const v of changed) console.log(`${direction} ${v}`);
  if (changed.length === 0) console.log(`${direction}: nothing to do`);
  console.log(`version: ${(await latestApplied(pool)) ?? 'none'}`);
} catch (e) {
  console.error(`migrate ${direction} failed: ${e instanceof Error ? e.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
