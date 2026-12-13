# CI 관문 (QuantHarbor-test)

SYNTHETIC ONLY. 근거: NFR-13(빠른 회귀·CI), ADR-19(시험·관문), AC-2.

## 원칙

- Node는 24다. 루트 `.nvmrc`와 `.node-version`이 둘 다 `24`를 가리킨다.
- **GitHub Actions를 쓰지 않는다.** `.github/workflows` 폴더는 만들지 않는다.
  AgentCrew 런타임이 부분(package.json이 있는 폴더)마다 아래 package.json 스크립트를 돌린다.
  필요한 검사는 모두 package.json 스크립트로 둔다.
- 루트 package.json(workspaces)과 별도 CI 스크립트(`ci/run-all.sh` 같은)는 없다. 부분은 `api/`와 `web/`이고 각각 독립이다.
- 런타임은 작업 공간에서 한 번, 커밋된 내용만 깨끗한 폴더에 받아 한 번 더 돌린다. 그래서 `package-lock.json`이 반드시 커밋되어 있어야 한다.

## 판정

| 판정 | 뜻 | 종료 코드 |
|---|---|---|
| PASS | 명령이 실행됐고 모든 시험이 단언과 함께 통과했다 | 0 |
| FAIL | 시험·검사 실패, 또는 빈 시험·skip·only·todo로 시간·범위를 줄였다 | 0이 아님(`gate:core`는 2) |
| BLOCKED | 선행 조건(예: DB, 기준 장비)이 없어 판정할 수 없다. 첫 줄에 `BLOCKED: <이유>`를 출력한다 | 1 |

- BLOCKED는 PASS가 아니다. 어떤 관문도 BLOCKED를 PASS로 바꿔 적지 않는다.
- 빈 시험, skip, 실제 DB 생략으로 시간 목표를 달성하면 FAIL이다(NFR-13).
- 검사 기준(시험·lint·typecheck 스크립트, 엄격 설정)을 낮춰서 통과시키지 않는다.

## 1. 빠른 관문 (부분별)

DB 없이 돈다. `api/`와 `web/` 각각의 폴더에서 순서대로 실행한다.

```
npm ci
npm run lint
npm run typecheck
npm test
```

- api의 `npm test`는 `vitest run`(`vitest.config.ts`, `test/**/*.test.ts`)이고 DB 없이 돈다. `expect.requireAssertions: true`라서 단언 없는 시험은 실패한다.
- api의 `npm run lint`는 `eslint . && node scripts/check-tests.ts`다. `check-tests.ts`가 `test/`와 `test-db/`에서 skip · only · todo · 빈 시험 · 단언 없는 시험을 찾아 실패 처리한다.
- web의 `npm test`도 `vitest run`(jsdom, `test/**/*.test.{ts,tsx}`)이고, `npm run lint`는 `eslint . && node scripts/check-tests.mjs`(같은 위생 검사, `test/` 대상)다.
- 판정: 네 명령이 모두 종료 코드 0이면 그 부분은 PASS. 하나라도 0이 아니면 FAIL.
- 5분 이하 목표(NFR-13)는 승인된 기준 장비가 정해지지 않아 **BLOCKED**로 둔다. 시간은 측정해 적되 합격선으로 쓰지 않는다.

## 2. DB 관문 (api)

```
cd api
npm run test:db
```

- 세션 DB의 `DATABASE_URL`(필요하면 `TEST_DATABASE_URL`)을 쓴다. DB 이름을 가정하지 않는다.
- `DATABASE_URL`이 없으면 `BLOCKED: DATABASE_URL 없음`을 출력하고 exit 1로 끝난다 → 판정 BLOCKED.
- 접속하지 못하거나 사용자에게 CREATE DATABASE 권한이 없어도 BLOCKED(exit 1)다. 시험이 아니라 환경이 막은 것이기 때문이다.
- DB가 있으면 `vitest run --config vitest.db.config.ts`(`test-db/**/*.test.ts`)를 돌린다. 시험마다 서버에 scratch 데이터베이스를 만들어 쓰고 지우며, `DATABASE_URL`이 가리키는 DB의 표는 건드리지 않는다. 모두 통과하면 PASS, 실패하면 FAIL.

## 3. CORE 관문 (api)

```
cd api
npm run gate:core
```

- 순서: `npm test` → `npm run test:db` → CLI 여정(F01~F06, `scripts/lib/journeys.ts`; `qh`와 같은 진입점으로 실행)을 실제 PostgreSQL에서 실행. lint와 typecheck는 이 관문에 들어 있지 않고 빠른 관문(1)에서 따로 돈다.
- 종료 코드: PASS 0 · BLOCKED 1 · FAIL 2.
- 결과를 `docs/evidence/core-gate.json`에 쓴다(`QH_GATE_OUT`으로 경로를 바꿀 수 있다). 단계별 명령 · 종료 코드 · 시험 수(passed/failed/skipped) · 판정, 여정별 판정, 합계, `blocked_reason`을 담는다. `tested_sha`는 AgentCrew가 커밋한 뒤 채우므로 `pending`이고, `DATABASE_URL` 값은 적지 않는다(있음/없음만).
- 전체 판정: 모든 단계 PASS면 PASS. 하나라도 FAIL이면 FAIL. FAIL이 없고 BLOCKED가 있으면 BLOCKED.
  - 예: `DATABASE_URL` 없음 → test:db와 CLI 여정이 BLOCKED → M4 CORE 관문은 **BLOCKED**(PASS 아님).

## BLOCKED 기록 규칙

1. 명령이 `BLOCKED: <이유>`를 출력(stderr)하고 exit 1로 끝낸다. 조용히 건너뛰거나 exit 0으로 끝내지 않는다.
2. 이유, 영향받는 관문·수용 기준, 풀리는 선행 조건을 보고(작업 결과 · `docs/evidence/core-gate.json`)에 적는다.
3. 아직 BLOCKED로 두는 항목: NFR-13 5분 목표, NFR-07 성능 합격선, SIM-13, 24h 시험(NFR-09)은 기준 장비 미정이다. 1440x900·1920x1080 Chrome 검증은 M5/M7 범위다.
4. 돌리지 않은 것을 통과로 적지 않는다. 실제로 돌린 명령과 종료 코드만 증거로 쓴다.

## 스크립트 이름 대응

| 부분 | 스크립트 |
|---|---|
| api | `lint`, `typecheck`, `test`, `test:db`, `gate:core`, `seed:preview` (그 밖에 `start`, `migrate`, `qh`, `build`, `licenses`, `verify:live`) |
| web | `lint`, `typecheck`, `test` (그 밖에 `dev`, `start`, `build`) |

문서의 명령은 위 이름과 각 부분 package.json의 `scripts`와 같아야 한다. 스크립트 이름을 바꾸면 이 문서를 같은 작업에서 고친다(NFR-14).
