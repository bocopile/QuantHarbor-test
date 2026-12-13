// `npm run seed:preview` — 세션 DB에 미리보기용 VIEWER 토큰을 등록한다(계약 x-preview). 몇 번을 돌려도 같은 결과다.
//  1) migrate up(이미 적용됐으면 건너뜀)  2) DB가 비었으면 qh init --fixture core-v1 --viewer-token-file …
//  3) 이미 초기화돼 있으면 QH_HOME/owner.token으로 qh auth viewer add. owner.token이 없으면 exit 6 PREVIEW_SEED_OWNER_TOKEN_MISSING(DB를 지우거나 토큰을 덮어쓰지 않는다).
import { existsSync } from 'node:fs';
import pg from 'pg';
import { runMigrations } from '../src/adapters/pg/migrations.ts';
import { runCli } from '../src/cli/qh.ts';
import { openPgRuntime } from '../src/cli/runtime.ts';

const url = process.env['DATABASE_URL'] ?? '';
if (url === '') {
  console.error('BLOCKED: DATABASE_URL 없음');
  process.exit(1);
}
const home = process.env['QH_HOME'] ?? `${process.env['HOME'] ?? '.'}/.qh`;
const viewerFile = new URL('../fixtures/core-v1/preview-viewer.token', import.meta.url).pathname;

const pool = new pg.Pool({ connectionString: url, max: 2 });
try {
  await runMigrations(pool, 'up');
} finally {
  await pool.end();
}

const rt = await openPgRuntime(url, { max: 4 });
let code: number;
try {
  const empty = (await rt.deps.store.accounts()).length === 0;
  if (!empty && !existsSync(`${home}/owner.token`)) {
    console.log(
      JSON.stringify({
        ok: false,
        code: 'PREVIEW_SEED_OWNER_TOKEN_MISSING',
        reason: 'owner.token이 없어 이미 초기화된 DB에 VIEWER 토큰을 더할 수 없습니다.',
        next_action: '그 DB를 초기화한 QH_HOME에서 다시 실행하세요. DB를 지우거나 토큰을 덮어쓰지 않습니다.',
        data: {},
      }),
    );
    code = 6;
  } else {
    const argv = empty ? ['init', '--fixture', 'core-v1', '--viewer-token-file', viewerFile] : ['auth', 'viewer', 'add', '--token-file', viewerFile];
    const out = await runCli(argv, rt, { ...process.env, QH_HOME: home });
    console.log(JSON.stringify(out.result));
    code = out.exitCode;
  }
} finally {
  await rt.close();
}
process.exit(code);
