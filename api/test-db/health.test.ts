// AC-37: GET /api/v1/health는 environment=SYNTHETIC, store, 적용된 migration version, server_version, readiness를 준다. DB가 없거나 마이그레이션이 남으면 503.
import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listMigrations, MIGRATIONS_DIR, runMigrations } from '../src/adapters/pg/migrations.ts';
import { PgStore } from '../src/adapters/pg/store.ts';
import { loadCoreV1 } from '../src/fixtures/core-v1.ts';
import { formatInstant, VirtualClock } from '../src/domain/clock.ts';
import { createApp } from '../src/http/server.ts';
import { createScratchDb, makePgEnv } from './helpers/pg-env.ts';
import { pick } from '../test/helpers/app.ts';

const ids = listMigrations();

function appFor(store: PgStore) {
  const core = loadCoreV1();
  const clock = new VirtualClock(formatInstant(core.initialClock));
  return createApp({ deps: { store, catalog: core.catalog, settings: core.settings, clock, calendar: core.calendar } });
}

describe('health(PostgreSQL)', () => {
  let env: Awaited<ReturnType<typeof makePgEnv>>;
  beforeAll(async () => {
    env = await makePgEnv();
  });
  afterAll(async () => {
    await env.close();
  });

  it('store=postgres · migration_version · server_version · readiness=READY이고 state=READY이며 금융 데이터는 담지 않는다', async () => {
    const r = await env.get('/api/v1/health', null); // 인증 없음
    expect(r.status).toBe(200);
    expect(pick(r.body, 'state')).toBe('READY');
    expect(pick(r.body, 'data.environment')).toBe('SYNTHETIC');
    expect(pick(r.body, 'data.store')).toBe('postgres');
    expect(pick(r.body, 'data.migration')).toBe(ids.at(-1));
    expect(pick(r.body, 'data.migration_version')).toBe(parseInt((ids.at(-1) ?? '').slice(0, 4), 10));
    expect(String(pick(r.body, 'data.server_version'))).toMatch(/^\d+(\.\d+)?/);
    expect(pick(r.body, 'data.db')).toBe('UP');
    expect(pick(r.body, 'data.readiness')).toBe('READY');
    expect(r.text).not.toMatch(/SYN-ACCT|settled_cash/);
    const server = await env.pgStore.pool.query<{ v: string }>("SELECT current_setting('server_version') AS v");
    expect(pick(r.body, 'data.server_version')).toBe(server.rows[0]?.v);
  });

  it('GET /health(계약 경로)도 같은 내용을 봉투 없이 준다', async () => {
    const app = appFor(env.pgStore);
    const r = await app.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ status: 'OK', store: 'postgres', migration: ids.at(-1), readiness: 'READY' });
  });
});

describe('health: 준비되지 않은 저장소', () => {
  it('마이그레이션이 남아 있으면 503 MIGRATION_PENDING이고 readiness=NOT_READY다', async () => {
    const s = await createScratchDb();
    const first = mkdtempSync(join(tmpdir(), 'qh-health-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.startsWith(`${ids[0]}.`))) cpSync(new URL(f, MIGRATIONS_DIR), join(first, f));
    const store = PgStore.connect(s.url);
    try {
      await runMigrations(store.pool, 'up', pathToFileURL(`${first}/`));
      const r = await appFor(store).inject({ method: 'GET', url: '/health' });
      expect(r.statusCode).toBe(503);
      expect(JSON.parse(r.body)).toMatchObject({ status: 'MIGRATION_PENDING', store: 'postgres', migration: ids[0], readiness: 'NOT_READY' });
    } finally {
      await store.close();
      await s.drop();
    }
  });

  it('DB에 닿지 않으면 503 DB_UNAVAILABLE이고 접속 주소·오류 문구를 응답에 싣지 않는다', async () => {
    const store = PgStore.connect('postgres://nobody:fake@127.0.0.1:1/none'); // agentcrew:allow-secret
    try {
      const r = await appFor(store).inject({ method: 'GET', url: '/health' });
      expect(r.statusCode).toBe(503);
      expect(JSON.parse(r.body)).toMatchObject({ status: 'DB_UNAVAILABLE', store: 'postgres', readiness: 'NOT_READY' });
      expect(r.body).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|nobody/);
    } finally {
      await store.close();
    }
  });
});
