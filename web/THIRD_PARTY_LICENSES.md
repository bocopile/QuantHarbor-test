# 제3자 라이선스 (web/)

`web/package.json`의 직접 의존성과 설치된 버전의 라이선스(`node_modules/<패키지>/package.json`의 `license` 필드에서 읽음).
모두 허용형 라이선스(MIT · Apache-2.0)이며, 복사 의무가 있는 코드(소스 복제)는 들어 있지 않다.
원본 QuantHarbor 소스·테스트·로고·UI 코드는 사용하지 않았다.

| 패키지 | 버전 | 라이선스 | 구분 |
|---|---|---|---|
| react | 19.3.1 | MIT | 런타임(번들) |
| react-dom | 19.3.1 | MIT | 런타임(번들) |
| scheduler (react-dom의 하위 의존성) | 0.28.0 | MIT | 런타임(번들) |
| @eslint/js | 9.39.5 | MIT | 개발 |
| @testing-library/jest-dom | 8.0.0 | MIT | 개발 |
| @testing-library/react | 16.3.3 | MIT | 개발 |
| @testing-library/user-event | 14.6.15 | MIT | 개발 |
| @types/node | 26.6.12 | MIT | 개발 |
| @types/react | 19.3.3 | MIT | 개발 |
| @types/react-dom | 19.3.0 | MIT | 개발 |
| @vitejs/plugin-react | 6.3.1 | MIT | 개발 |
| eslint | 9.39.5 | MIT | 개발 |
| eslint-plugin-jsx-a11y | 6.10.2 | MIT | 개발 |
| eslint-plugin-react-hooks | 7.1.1 | MIT | 개발 |
| globals | 17.15.0 | MIT | 개발 |
| jsdom | 31.2.0 | MIT | 개발 |
| typescript | 6.0.3 | Apache-2.0 | 개발 |
| typescript-eslint | 8.75.0 | MIT | 개발 |
| vite | 8.4.2 | MIT | 개발 |
| vitest | 5.1.2 | MIT | 개발 |

새 의존성을 더한 이유: 과제가 Vite + React + TS, eslint, vitest + testing-library를 요구했고, `eslint-plugin-jsx-a11y`는 버튼·입력 이름 같은 접근성 규칙(AC-31)을 린트로 지키려고 더했다.
`eslint`는 `eslint-plugin-jsx-a11y`가 ESLint 10을 지원하지 않아 9로 고정했다. `eslint-plugin-vitest`는 하위 의존성의 npm audit 경고(minimatch) 때문에 빼고 `scripts/check-tests.mjs`로 skip·only·todo·단언 없는 시험을 막는다.
