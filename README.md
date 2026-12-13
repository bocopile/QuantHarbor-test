# QuantHarbor-test (SYNTHETIC ONLY)

합성 데이터·합성 브로커로만 동작하는 CORE(M0~M4) 금융 수직 흐름과 읽기 전용 화면(UI-01·03·04·08)을 새로 구현하는 저장소다. 실제 증권사·실계좌·실제 투자 모델·외부 시세에 연결하지 않는다.

## 현재 상태 (이 문서가 권위 문서다. 아래 표만 믿는다)

| 단계 | 내용 | 상태 |
|---|---|---|
| M0·M1 | 값 객체(Decimal·Money·Price·Quantity·FxRate), canonical JSON·SHA-256, 종목 카탈로그, 합성 달력·가상 시계, fixture `core-v1`, ADR·계약·추적표 | **구현됨**(api) |
| M2 | 원장·평가·대사 | **구현됨**(api) |
| M3 | 정책·정수 목표·BAND 후보 | **구현됨**(api) |
| M4 | 보호 CLI 승인·예약·합성 주문·UNKNOWN·결제·보고, 실제 PostgreSQL 관문 | **승인·실행·체결·취소·UNKNOWN·결제·중단/재개·주문/대사/세션 읽기 API·보고(`qh report`, `GET …/reports`)·CORE 관문(`npm run gate:core`) 구현됨**(api). 실제 PostgreSQL 시험은 `DATABASE_URL`이 있어야 하고 없으면 **BLOCKED**. 이 저장소의 현재 증적(`docs/evidence/core-gate.json`)은 DB 없이 돌린 **BLOCKED**다 |
| 화면 | UI-01·03·04·08 읽기 전용(web) | 미구현 |
| 다음 범위 | M5 투자 AI · M6 연구/10k/최적화 · M7 복원/24h/부하 · 1440x900·1920x1080 Chrome | 범위 밖 |

미측정·BLOCKED: NFR-07 성능 합격선, SIM-13, NFR-09(24h) — 기준 장비가 정해지지 않았다.
`qh`(`npm run qh -- <명령>`, 명세 `docs/contracts/cli.md`)와 `seed:preview`는 `DATABASE_URL`이 있어야 하고, 없으면 `BLOCKED: DATABASE_URL 없음`(exit 1·6)이다.

## 구성

```
api/        Node 24 + TypeScript. domain(순수 규칙) · fixtures · test · migrations · docs
web/        (아직 없음) React + Vite 읽기 전용 화면
docs/       adr/ 설계 결정 · contracts/ 계약 요약 · traceability.csv 136개 추적표
```

## 설치·실행 (api)

요구: Node 24 이상, npm. DB 없이 아래 관문이 모두 돈다.

```bash
cd api
npm ci                 # package-lock.json 기준 설치
npm run lint           # ESLint(skip·only·domain float 금지) + 단언 없는 시험 검사
npm run typecheck      # tsc --noEmit (strict)
npm test               # vitest
npm run licenses       # THIRD_PARTY_LICENSES.md 다시 만들기(lock이 바뀐 뒤)
```

PostgreSQL 마이그레이션(실제 DB가 있을 때만):

```bash
DATABASE_URL=postgres://... npm run migrate -- up     # 적용
DATABASE_URL=postgres://... npm run migrate -- down   # 전부 되돌리기(합성 리허설 DB 전용)
```
`DATABASE_URL`이 없으면 `BLOCKED: DATABASE_URL 없음`을 출력하고 exit 1이다. 실행기는 이 환경에서 실제 DB에 돌려 보지 못했다.

## 보고 (FR-23)

```bash
cd api
DATABASE_URL=postgres://... npm run qh -- report --account SYN-ACCT-1 --date 2027-03-10
```
- 로컬 파일 `api/var/reports/<report_id>.json`·`.md`를 만든다(`QH_REPORT_DIR`로 바꿈, 외부 전송 없음). 기준 시점·시장 거래일·통화·비용(수수료)·현금·보유·미체결·대사, 잠정(PROVISIONAL)/확정(FINAL), `candidate → approval → intent → attempt → order → fill → ledger → reconciliation` ID 연결을 담는다. 확정은 대사가 READY이고 그 뒤 원장이 바뀌지 않았고 UNKNOWN 주문이 없을 때뿐이다. 거래일은 보고의 표시 값이며, 내용은 `기준 시점`까지의 계좌 전체 상태다.
- 보고는 읽기만 한다: 브로커 호출 0건, 주문 재실행 없음. 다시 만들면 새 `report_id`와 관계(`FIRST`·`REGENERATED`·`FINALIZES`·`CORRECTS`, `supersedes`)가 남는다.
- 전달(파일 쓰기)이 실패하면 보고 행을 `FAILED`로 남기고 `REPORT_DELIVERY_FAILED`(exit 6)로 끝나며, 세션이 ACTIVE였다면 STOPPED로 바꾼다. 재개는 대사가 READY일 때 `qh resume`으로 수동뿐이다. 시험용 주입: `--inject-delivery fail|unknown`.
- 읽기 API: `GET /api/v1/accounts/{accountId}/reports`(목록, content 없음)·`…/reports/{reportId}`(상세, content 포함). VIEWER 토큰으로 읽는다.

## CORE 관문 (`npm run gate:core`)

```bash
cd api
DATABASE_URL=postgres://... npm run gate:core      # test → test:db → F01~F06 CLI 여정(실제 PostgreSQL scratch DB)
```
- 결과는 `docs/evidence/core-gate.json`에 명령·종료 코드·시험 수·판정(`PASS`·`FAIL`·`BLOCKED`)으로 남는다. `tested_sha`는 AgentCrew 커밋 뒤 채우므로 `pending`이다. `DATABASE_URL` 값은 적지 않는다(있음/없음만).
- 종료 코드: PASS 0 · BLOCKED 1 · FAIL 2. `DATABASE_URL`이 없거나 서버에 닿지 않으면 `BLOCKED: DATABASE_URL 없음`(또는 접속 못 함)이고 PASS가 아니다. 시험 실패는 BLOCKED보다 우선하는 FAIL이다.
- F01~F06 여정은 `qh`와 같은 진입점(`runCli`)으로 실행하고 값은 보고 파일에서 읽는다(F05 정책, F06 안전 거부 포함). 같은 여정 코드를 memory 실행 환경에서도 `npm test`가 돌린다. 실제 PostgreSQL 쪽 `test-db/report.pg.test.ts`와 여정은 이 저장소 환경(DB 없음)에서는 돌려 보지 못했다.

## 문서
- 설계 결정: `docs/adr/` (색인 `docs/adr/README.md`, 원본 표 `api/docs/adr.md`)
- 계약: `api/docs/api-contract.yaml`(정본) · `docs/contracts/{api,states,cli,fixtures}.md`
- 추적표: `docs/traceability.csv` — 상태는 VERIFIED·PARTIAL·PLANNED·DEFERRED·BLOCKED. 시험 이름이 실제 시험 제목과 맞는지 `api/test/traceability.test.ts`가 확인한다.
- M0 fixture: `api/fixtures/core-v1.json` — 출처(`sources`)에 사람이 정하지 않은 값(`PLANNING_ANSWER_SUGGESTED`)을 구분해 두었다.
- 의존성 라이선스: `api/THIRD_PARTY_LICENSES.md`
