// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const nodeGlobals = {
  process: 'readonly',
  console: 'readonly',
  URL: 'readonly',
  Buffer: 'readonly',
};

// 시험 건너뛰기·단독 실행을 막는다(AC-1). 새 방식이 생기면 여기에 더한다.
const SKIP_MEMBERS = 'only|skip|todo|skipIf|runIf|fails|concurrent\\.only|concurrent\\.skip';
const TEST_FNS = 'it|test|describe|suite|bench';
const testBanSyntax = [
  {
    selector: `MemberExpression[object.name=/^(${TEST_FNS})$/][property.name=/^(${SKIP_MEMBERS})$/]`,
    message: '시험 only/skip/todo/skipIf/runIf/fails 금지(AC-1). 시험을 고치거나 보고한다.',
  },
  {
    selector: 'CallExpression[callee.name=/^(xit|xtest|xdescribe|fit|fdescribe)$/]',
    message: '시험 x*/f* 별칭 금지(AC-1).',
  },
];

// domain은 float 경로를 열지 않는다(AC-3, ADR-03). parseFloat·Number()·단항 +는 금지.
const domainBanSyntax = [
  { selector: "CallExpression[callee.name='parseFloat']", message: 'domain에서 parseFloat 금지(Decimal 사용).' },
  { selector: "CallExpression[callee.name='Number']", message: 'domain에서 Number() 금지(Decimal/bigint 사용).' },
  { selector: "NewExpression[callee.name='Number']", message: 'domain에서 new Number() 금지.' },
  {
    selector: "CallExpression[callee.object.name='Number'][callee.property.name='parseFloat']",
    message: 'domain에서 Number.parseFloat 금지.',
  },
  { selector: "UnaryExpression[operator='+']", message: 'domain에서 단항 + 숫자 변환 금지.' },
];

export default tseslint.config(
  { ignores: ['node_modules/**', 'coverage/**', 'dist/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{js,mjs,ts}'],
    languageOptions: { globals: nodeGlobals },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      eqeqeq: 'error',
    },
  },
  {
    files: ['test/**/*.ts', 'test-db/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', ...testBanSyntax] },
  },
  {
    files: ['src/domain/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...domainBanSyntax],
      // 경계: domain은 자기 폴더와 node:crypto만 안다(AC-34는 시험도 따로 검사).
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '^\\.\\./(adapters|infra|app|http|cli|pg)(/|$)', message: 'domain은 바깥 계층을 import하지 않는다(AC-34).' },
            { regex: '^(pg|fastify|undici|axios|node-fetch|got)$', message: 'domain에서 I/O 라이브러리 금지.' },
            { regex: '^node:(?!crypto$)', message: 'domain은 node:crypto 외 node 모듈을 쓰지 않는다.' },
          ],
        },
      ],
    },
  },
);
