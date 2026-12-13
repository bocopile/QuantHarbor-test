// `npm run lint`의 두 번째 단계: 시험이 실제로 있고 모두 단언을 가지는지 본다(AC-1).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findAssertionlessTests, findTestBlocks } from './lib/check-tests.ts';

// test/ (npm test)와 test-db/ (npm run test:db) 둘 다 본다.
const roots = ['../test', '../test-db'].map((r) => new URL(r, import.meta.url).pathname);
const files = roots.flatMap((root) =>
  (readdirSync(root, { recursive: true, encoding: 'utf8' }) as string[]).filter((f) => f.endsWith('.test.ts')).map((f) => join(root, f)),
);
let total = 0;
const problems: string[] = [];
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  total += findTestBlocks(src).length;
  for (const name of findAssertionlessTests(src)) problems.push(`${f}: 단언 없는 시험 "${name}"`);
}
if (total === 0) problems.push('시험이 하나도 없다(test/**/*.test.ts)');
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`check-tests: ${files.length}개 파일, ${total}개 시험 모두 단언이 있다`);
