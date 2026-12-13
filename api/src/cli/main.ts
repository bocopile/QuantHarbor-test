// `npm run qh -- <명령>` 진입점. DATABASE_URL이 없으면 BLOCKED로 끝난다(성공처럼 보이지 않게 exit 6).
import { pathToFileURL } from 'node:url';
import { runCli } from './qh.ts';
import { openPgRuntime, type Runtime } from './runtime.ts';

async function main(): Promise<number> {
  const url = process.env['DATABASE_URL'] ?? '';
  if (url === '') {
    console.error('BLOCKED: DATABASE_URL 없음');
    console.log(JSON.stringify({ ok: false, code: 'DB_UNAVAILABLE', reason: 'BLOCKED: DATABASE_URL 없음', next_action: 'DATABASE_URL을 설정하고 npm run migrate -- up을 실행하세요.', data: {} }));
    return 6;
  }
  let rt: Runtime;
  try {
    rt = await openPgRuntime(url, { max: 4 });
  } catch {
    console.log(JSON.stringify({ ok: false, code: 'DB_UNAVAILABLE', reason: '저장소에 연결하지 못했거나 마이그레이션이 적용되지 않았습니다.', next_action: 'npm run migrate -- up을 실행하세요.', data: {} }));
    return 6;
  }
  try {
    const out = await runCli(process.argv.slice(2), rt, process.env);
    console.log(JSON.stringify(out.result));
    return out.exitCode;
  } finally {
    await rt.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    () => {
      console.log(JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', reason: '내부 오류입니다.', next_action: null, data: {} }));
      process.exit(1);
    },
  );
}
