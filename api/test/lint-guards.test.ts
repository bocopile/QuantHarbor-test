// AC-1: 단언 없는 시험을 잡는 검사기와, ESLint가 skip·only·domain float 경로를 실제로 막는지 본다.
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { findAssertionlessTests, findTestBlocks } from '../scripts/lib/check-tests.ts';

const apiRoot = new URL('../', import.meta.url).pathname;

async function lintMessages(filePath: string, code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: apiRoot });
  const [res] = await eslint.lintText(code, { filePath: `${apiRoot}${filePath}` });
  return (res?.messages ?? []).map((m) => m.ruleId ?? 'parse-error');
}

describe('단언 없는 시험 검사(AC-1)', () => {
  it('본문이 비었거나 expect가 없는 시험을 이름과 함께 찾는다', () => {
    const src = `
      it('빈 시험', () => {});
      it('호출만 하는 시험', () => { run(); });
      it('정상 시험', () => { expect(1).toBe(1); });
      test('다른 형태', async () => { const x = await f(); expect(x).toBeDefined(); });
    `;
    expect(findAssertionlessTests(src)).toEqual(['빈 시험', '호출만 하는 시험']);
    expect(findTestBlocks(src)).toHaveLength(4);
  });

  it('문자열 안의 중괄호와 주석 속 expect는 속지 않는다', () => {
    const src = "it('중괄호 문자열', () => { const s = '}'; // expect(1)\n run(s); });";
    expect(findAssertionlessTests(src)).toEqual(['중괄호 문자열']);
  });
});

describe('ESLint 규칙(AC-1, AC-3, AC-34)', () => {
  it('시험의 .only·.skip·.todo·xit·fit은 lint 오류다', async () => {
    for (const bad of ["it.only('a', () => { expect(1).toBe(1); });", "describe.skip('a', () => {});", "it.todo('a');", "xit('a', () => {});", "fit('a', () => {});", "it.skipIf(true)('a', () => {});"]) {
      expect(await lintMessages('test/x.test.ts', bad), bad).toContain('no-restricted-syntax');
    }
    expect(await lintMessages('test/x.test.ts', "it('a', () => { expect(1).toBe(1); });")).toEqual([]);
  });

  it('domain에서 parseFloat·Number()·단항 +는 lint 오류다', async () => {
    for (const bad of ['export const a = parseFloat("1");', 'export const a = Number("1");', 'export const a = +"1";', 'export const a = Number.parseFloat("1");']) {
      expect(await lintMessages('src/domain/x.ts', bad), bad).toContain('no-restricted-syntax');
    }
    expect(await lintMessages('src/app/x.ts', 'export const a = Number("1");')).toEqual([]);
  });

  it('domain이 바깥 계층·pg·node:fs를 import하면 lint 오류다', async () => {
    for (const bad of ["import { a } from '../http/x.ts'; export const b = a;", "import pg from 'pg'; export const b = pg;", "import fs from 'node:fs'; export const b = fs;"]) {
      expect(await lintMessages('src/domain/x.ts', bad), bad).toContain('no-restricted-imports');
    }
  });
});
