// M4 PostgreSQL 어댑터 중 DB 없이 확인되는 것: DATABASE_URL × 저장소 조합, 마이그레이션 파일 규칙(되돌리기 짝·번호), jsonb 부호화.
// DB가 있어야 하는 시험은 test-db/ (npm run test:db).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode, encode, hashJson } from '../src/adapters/pg/codec.ts';
import { listMigrations, MIGRATIONS_DIR, versionNumber } from '../src/adapters/pg/migrations.ts';
import { Decimal } from '../src/domain/decimal.ts';
import { buildMemoryApp, buildPgApp, storeKindFor } from '../src/http/server.ts';

describe('DATABASE_URL × 저장소 조합(AC-37)', () => {
  it('DATABASE_URL 없음 × memory: store=memory이고 state=PROVISIONAL이다', async () => {
    expect(storeKindFor({})).toBe('memory');
    expect(storeKindFor({ DATABASE_URL: '' })).toBe('memory');
    const app = await buildMemoryApp({}, false);
    const r = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(JSON.parse(r.body)).toMatchObject({ state: 'PROVISIONAL', data: { store: 'memory', environment: 'SYNTHETIC', readiness: 'READY', migration_version: null, server_version: null } });
  });

  it('DATABASE_URL 없음 × postgres: PostgreSQL 저장소를 만들 수 없다(조용히 memory로 대체하지 않는다)', () => {
    expect(() => buildPgApp({}, false)).toThrow(/DATABASE_URL is required/);
  });

  it('DATABASE_URL 있음 × postgres: 서버가 postgres 저장소로 뜨고, DB에 닿지 않으면 memory로 숨지 않고 503 DB_UNAVAILABLE(store=postgres)이며 접속 정보를 싣지 않는다', async () => {
    const env = { DATABASE_URL: 'postgres://nobody:fakepw-not-real@127.0.0.1:1/none' }; // agentcrew:allow-secret
    expect(storeKindFor(env)).toBe('postgres');
    const { app, store } = buildPgApp(env, false);
    try {
      const r = await app.inject({ method: 'GET', url: '/health' });
      expect(r.statusCode).toBe(503);
      expect(JSON.parse(r.body)).toMatchObject({ status: 'DB_UNAVAILABLE', store: 'postgres', readiness: 'NOT_READY' });
      expect(r.body).not.toMatch(/fakepw-not-real|nobody|127\.0\.0\.1/);
      const v1 = await app.inject({ method: 'GET', url: '/api/v1/health' });
      expect([v1.statusCode, JSON.parse(v1.body).error.code]).toEqual([503, 'DB_UNAVAILABLE']);
    } finally {
      await store.close();
    }
  });

  it('DATABASE_URL 있음 × memory(개발용으로 memory 앱을 직접 만든 경우): URL이 있어도 memory 앱은 memory로 뜨고 DB에 접속하지 않는다', async () => {
    const app = await buildMemoryApp({ DATABASE_URL: 'postgres://nobody:fakepw-not-real@127.0.0.1:1/none' }, false); // agentcrew:allow-secret
    const r = await app.inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ store: 'memory', state: 'PROVISIONAL' });
  });
});

describe('마이그레이션 파일 규칙(db-migration-rollback)', () => {
  it('번호가 0001부터 빈틈없이 이어지고 마이그레이션마다 되돌리는 파일(down)이 있으며 비어 있지 않다', () => {
    const ids = listMigrations();
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect(ids.map(versionNumber)).toEqual(ids.map((_, i) => i + 1));
    expect(ids[0]).toBe('0001_core');
    for (const id of ids) {
      for (const dir of ['up', 'down']) expect(readFileSync(new URL(`${id}.${dir}.sql`, MIGRATIONS_DIR), 'utf8').replace(/--.*$/gm, '').trim().length, `${id}.${dir}`).toBeGreaterThan(20);
    }
    // 짝이 없는 파일이 없다
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    expect(files).toHaveLength(ids.length * 2);
  });

  it('앱 코드(src)는 표를 만들거나 고치지 않는다 — 스키마는 migrations/만 바꾼다(추적 표를 관리하는 실행기만 예외)', () => {
    const hits: string[] = [];
    const walk = (dir: URL): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const child = new URL(e.name + (e.isDirectory() ? '/' : ''), dir);
        if (e.isDirectory()) walk(child);
        else if (e.name.endsWith('.ts') && e.name !== 'migrations.ts' && /\b(CREATE|ALTER|DROP)\s+(TABLE|SCHEMA|INDEX)\b/i.test(readFileSync(child, 'utf8'))) hits.push(e.name);
      }
    };
    walk(new URL('../src/', import.meta.url));
    expect(hits).toEqual([]);
  });
});

describe('jsonb 부호화', () => {
  it('Decimal은 자릿수까지, bigint는 값 그대로 저장했다가 되돌아오고, 키 순서가 달라도 같은 hash다', () => {
    const value = { total: Decimal.parse('1000.50'), legs: [{ quantity: 9n, price: Decimal.parse('0.100') }], note: null, tag: 'x' };
    const stored = JSON.parse(JSON.stringify(encode(value))) as unknown; // jsonb를 거친 것과 같다
    const back = decode(stored) as typeof value;
    expect(back.total.toString()).toBe('1000.50');
    expect(back.legs[0]?.price.toString()).toBe('0.100');
    expect(back.legs[0]?.quantity).toBe(9n);
    expect(back.note).toBeNull();
    expect(hashJson(encode({ a: 1, b: Decimal.parse('2') }))).toBe(hashJson(encode({ b: Decimal.parse('2'), a: 1 })));
    expect(hashJson(encode({ a: Decimal.parse('2') }))).not.toBe(hashJson(encode({ a: Decimal.parse('3') })));
  });

  it('유한하지 않은 숫자와 함수는 저장하지 않는다', () => {
    expect(() => encode({ x: Number.NaN })).toThrow(RangeError);
    expect(() => encode({ f: () => 1 })).toThrow(TypeError);
  });
});
