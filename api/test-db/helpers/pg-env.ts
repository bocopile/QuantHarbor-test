// PostgreSQL 시험 환경. 시험마다 새 scratch 데이터베이스를 만들어 마이그레이션을 적용하고 끝나면 지운다.
// 세션 DB(DATABASE_URL이 가리키는 DB)의 표는 건드리지 않는다 — 서버에 CREATE DATABASE만 한다(되돌리기 시험이 다른 역할의 데이터를 지우지 않게).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PgStore } from '../../src/adapters/pg/store.ts';
import { runMigrations } from '../../src/adapters/pg/migrations.ts';
import { seedCoreV1Pg } from '../../src/adapters/pg/seed.ts';
import { sha256OfToken } from '../../src/adapters/memory/store.ts';
import { ingestLedgerEvent, type AppDeps } from '../../src/app/services.ts';
import { formatInstant, VirtualClock } from '../../src/domain/clock.ts';
import { loadCoreV1 } from '../../src/fixtures/core-v1.ts';
import { createApp } from '../../src/http/server.ts';
import { VIEWER_TOKEN, type Res } from '../../test/helpers/app.ts';
import type { Env, Writer } from '../../test/helpers/store-env.ts';

// 시험 전용 가짜 토큰(형식만 실제와 같다).
export const OWNER_TOKEN = 'fake-qh-test-owner-token-0000000000001'; // agentcrew:allow-secret

export function adminUrl(): string {
  const url = process.env['QH_TEST_ADMIN_URL'] ?? process.env['DATABASE_URL'] ?? '';
  if (url === '') throw new Error('BLOCKED: DATABASE_URL 없음');
  return url;
}

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

export interface Scratch {
  readonly url: string;
  drop(): Promise<void>;
}

/** 빈 scratch 데이터베이스. */
export async function createScratchDb(): Promise<Scratch> {
  const name = `qh_t_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  return {
    url: withDatabase(adminUrl(), name),
    drop: async () => {
      const c = new pg.Client({ connectionString: adminUrl() });
      await c.connect();
      try {
        await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await c.end();
      }
    },
  };
}

/** 마이그레이션 전부 적용 + core-v1 시드 + 읽기 앱. */
export async function makePgEnv(): Promise<Env & { readonly pgStore: PgStore; readonly scratch: Scratch }> {
  const scratch = await createScratchDb();
  const store = PgStore.connect(scratch.url, { max: 8 });
  await runMigrations(store.pool, 'up');
  const core = loadCoreV1();
  const clock = new VirtualClock(formatInstant(core.initialClock));
  const deps: AppDeps = { store, catalog: core.catalog, settings: core.settings, clock, calendar: core.calendar };
  await seedCoreV1Pg(store, deps, core, { ownerTokenSha256: sha256OfToken(OWNER_TOKEN), viewerToken: VIEWER_TOKEN });
  const app = createApp({ deps });
  const now = core.initialClock;

  const writer: Writer = {
    addAccount: async (account) => {
      await store.addAccount(account, 'PRN-OWNER-CORE-V1', now);
      await store.grantAccounts('PRN-PREVIEW-VIEWER', [account.accountId]);
    },
    putQuote: (o) => store.putQuote(o),
    addVerifiedFx: (r) => store.addVerifiedFx(r, now),
    setBrokerObservation: (accountId, o) => store.setBrokerObservation(accountId, o),
    addViewer: async (principalId, token, accountIds) => {
      await store.addPrincipal(principalId, 'VIEWER', sha256OfToken(token), now);
      await store.grantAccounts(principalId, accountIds);
    },
    revokeViewer: (principalId) => store.revokePrincipal(principalId, now),
  };

  return {
    kind: 'postgres',
    core,
    store,
    pgStore: store,
    scratch,
    deps,
    clock,
    writer,
    viewerToken: VIEWER_TOKEN,
    get: async (url, token = VIEWER_TOKEN): Promise<Res> => {
      const headers: Record<string, string> = token === null ? {} : { authorization: `Bearer ${token}` };
      const r = await app.inject({ method: 'GET', url, headers });
      let body: unknown;
      try {
        body = r.body === '' ? null : JSON.parse(r.body);
      } catch {
        body = null;
      }
      return { status: r.statusCode, headers: r.headers, body, text: r.body };
    },
    ingest: (accountId, raw) => ingestLedgerEvent(deps, accountId, raw),
    close: async () => {
      await app.close();
      await store.close();
      await scratch.drop();
    },
  };
}
