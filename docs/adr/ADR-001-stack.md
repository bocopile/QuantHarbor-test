# ADR-001 스택

- 상태: 채택(기획 답 2, 사람 응답 없음 · 추천안 자동 채택 — 사람이 정한 것이 아님)
- 결정: api·web 모두 Node 24 + TypeScript. api는 Fastify + pg, web은 React + Vite. TypeScript는 Node 24의 타입 제거로 바로 실행하고(`erasableSyntaxOnly`) 빌드 산출물은 없다. 시험 러너는 vitest, 정적 검사는 ESLint(typescript-eslint)다.
- 이유: 작업 공간에 python3가 없다. CI는 package.json이 있는 폴더만 검사한다. 기획서는 FastAPI 권고와 함께 "또는 동등"을 허용한다.
- 이번 과제의 의존성: 런타임 `pg`(마이그레이션 실행기만), 개발 `typescript`·`vitest`·`eslint`·`@eslint/js`·`typescript-eslint`·`@types/node`. Fastify는 읽기 API 과제가 더한다.
- 충돌 기록: `api/docs/adr.md`의 ADR-19는 러너를 `node --test`로 적었으나 이번 과제 지시는 vitest(`vitest.config.ts`)를 명시한다. vitest를 따랐고 ADR-19는 시험·관문 과제가 갱신한다(설계 변경 요청으로 보고).
