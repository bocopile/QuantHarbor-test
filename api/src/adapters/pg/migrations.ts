// 번호가 붙은 SQL 마이그레이션 실행(ADR-05). 스키마는 이 파일들로만 바뀐다 — 앱 시작 코드는 표를 만들거나 고치지 않는다.
// 추적 표: public.qh_schema_migrations(version, applied_at). 마이그레이션 하나는 한 트랜잭션이다(SQL + 추적 행).
import { readdirSync, readFileSync } from 'node:fs';
import type { Pool } from 'pg';

export const MIGRATIONS_DIR = new URL('../../../migrations/', import.meta.url);
export const TRACKING_TABLE = 'public.qh_schema_migrations';
/** 마이그레이션 실행기끼리 서로 기다리게 하는 advisory lock 키(동시에 두 곳에서 up을 돌려도 한 번만 적용된다). */
const LOCK_KEY = 7_303_001;

export type Direction = 'up' | 'down';

/** 디스크의 마이그레이션 ID(`0001_core`)를 오름차순으로. up·down 파일이 짝이 아니면 던진다. */
export function listMigrations(dir: URL = MIGRATIONS_DIR): string[] {
  const files = readdirSync(dir);
  const ups = files.filter((f) => f.endsWith('.up.sql')).map((f) => f.slice(0, -'.up.sql'.length));
  for (const v of ups) {
    if (!/^\d{4}_[a-z0-9_]+$/.test(v)) throw new Error(`migration name must look like 0001_name: ${v}`);
    if (!files.includes(`${v}.down.sql`)) throw new Error(`migration ${v} has no ${v}.down.sql (되돌리는 방법이 없다)`);
  }
  return ups.sort();
}

/** `0002_pg_adapter` → 2 */
export function versionNumber(migrationId: string): number {
  const m = /^(\d{4})_/.exec(migrationId);
  if (m?.[1] === undefined) throw new RangeError('not a migration id');
  return parseInt(m[1], 10);
}

/** 적용된 마지막 마이그레이션 ID. 추적 표가 없거나 비어 있으면 null. */
export async function latestApplied(pool: Pool): Promise<string | null> {
  const exists = await pool.query<{ t: string | null }>(`SELECT to_regclass('${TRACKING_TABLE}')::text AS t`);
  if (exists.rows[0]?.t === null || exists.rows[0] === undefined) return null;
  const r = await pool.query<{ version: string }>(`SELECT version FROM ${TRACKING_TABLE} ORDER BY version DESC LIMIT 1`);
  return r.rows[0]?.version ?? null;
}

/**
 * up: 적용 안 된 것을 번호 순으로 적용. down: 적용된 것을 역순으로 전부 되돌린다(합성 리허설 DB 전용).
 * 돌려주는 값은 이번에 바뀐 마이그레이션 ID 목록(없으면 빈 배열 — 두 번 실행해도 같은 version에서 멈춘다).
 */
export async function runMigrations(pool: Pool, direction: Direction, dir: URL = MIGRATIONS_DIR): Promise<string[]> {
  const all = listMigrations(dir);
  const c = await pool.connect();
  const changed: string[] = [];
  try {
    await c.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await c.query(`CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = new Set((await c.query<{ version: string }>(`SELECT version FROM ${TRACKING_TABLE}`)).rows.map((r) => r.version));
    const todo = direction === 'up' ? all.filter((v) => !applied.has(v)) : all.filter((v) => applied.has(v)).reverse();
    for (const v of todo) {
      const sql = readFileSync(new URL(`${v}.${direction}.sql`, dir), 'utf8');
      await c.query('BEGIN');
      try {
        await c.query(sql);
        if (direction === 'up') await c.query(`INSERT INTO ${TRACKING_TABLE} (version) VALUES ($1)`, [v]);
        else await c.query(`DELETE FROM ${TRACKING_TABLE} WHERE version = $1`, [v]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      }
      changed.push(v);
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    c.release();
  }
  return changed;
}
