import { stripComments } from './strip-comments.ts';

// 시험 파일 검사(AC-1): 단언이 없는 시험을 찾는다. skip·only·todo는 ESLint가 막는다.
const TEST_HEADER = /(?<![.\w$])(?:it|test)(?:\.each\s*\([^)]*\)\s*)?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g;
const ASSERTION = /\bexpect(?:Typeof)?\s*[.(]|\bassert(?:\.\w+)?\s*\(/;

/** `{`의 위치에서 짝이 맞는 `}`의 위치를 찾는다(문자열·주석 안의 괄호는 건너뜀). */
function matchingBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      i = src.indexOf('*/', i + 2);
      if (i < 0) return -1;
      i++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/** 각 위치가 코드(문자열·주석 밖)인지 표시한다. 문자열 속에 적힌 예제 시험을 진짜 시험으로 세지 않기 위해서다. */
function codeMask(src: string): Uint8Array {
  const mask = new Uint8Array(src.length).fill(1);
  const blank = (from: number, to: number) => mask.fill(0, from, Math.min(to, src.length));
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      const start = i;
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      blank(start, i + 1);
    } else if (c === '/' && src[i + 1] === '/') {
      const start = i;
      while (i < src.length && src[i] !== '\n') i++;
      blank(start, i);
    } else if (c === '/' && src[i + 1] === '*') {
      const start = i;
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      blank(start, i + 1);
    }
  }
  return mask;
}

export interface TestBlock {
  readonly name: string;
  readonly body: string;
}

export function findTestBlocks(source: string): TestBlock[] {
  const blocks: TestBlock[] = [];
  const mask = codeMask(source);
  for (const m of source.matchAll(TEST_HEADER)) {
    if (mask[m.index ?? 0] !== 1) continue;
    const start = (m.index ?? 0) + m[0].length;
    const arrow = source.indexOf('{', start);
    if (arrow < 0) continue;
    const end = matchingBrace(source, arrow);
    blocks.push({ name: m[2] ?? '', body: end < 0 ? source.slice(arrow) : source.slice(arrow + 1, end) });
  }
  return blocks;
}

/** 단언이 없거나 본문이 빈 시험의 이름. */
export function findAssertionlessTests(source: string): string[] {
  return findTestBlocks(source)
    .filter((b) => b.body.trim() === '' || !ASSERTION.test(stripComments(b.body)))
    .map((b) => b.name);
}
