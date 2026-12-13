// 시험 위생 검사(AC-1): skip · only · todo · 빈 시험 · 단언 없는 시험이 있으면 실패한다.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../test/', import.meta.url).pathname;
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.test\.(ts|tsx)$/.test(name)) files.push(p);
  }
})(root);

const problems = [];
const banned = /\b(?:it|test|describe)\s*\.\s*(?:skip|only|todo|skipIf|runIf)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/;
let total = 0;

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  if (banned.test(text)) problems.push(`${file}: skip/only/todo 사용`);
  // `it('이름', ...)` / `test('이름', ...)` 한 개씩 잘라 본문에 expect가 있는지 본다.
  const starts = [...text.matchAll(/(?:^|\n)\s*(?:it|test)\s*\(\s*(['"`])(.+?)\1/g)];
  starts.forEach((m, i) => {
    total += 1;
    const from = m.index ?? 0;
    const to = starts[i + 1]?.index ?? text.length;
    const body = text.slice(from, to);
    if (!/\bexpect\s*[(.]|\bexpect\.assertions\b|\bassert\w*\(/.test(body)) problems.push(`${file}: 단언 없는 시험 "${m[2]}"`);
  });
}

if (files.length === 0) problems.push('시험 파일이 없습니다');
if (total === 0) problems.push('실행되는 시험이 0개입니다');

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`check-tests: ${files.length}개 파일, ${total}개 시험 — skip/only/todo/빈 시험 없음`);
