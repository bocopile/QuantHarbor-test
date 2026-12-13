# 보호 CLI `qh` 계약 요약

정본은 `api/docs/api-contract.yaml`의 `x-cli`다. 구현: `api/src/cli/qh.ts`(명령) · `main.ts`(프로세스 진입, `npm run qh -- <명령>`) · `runtime.ts`(조립). **금융 쓰기는 HTTP에 없고 여기뿐이다.**

- 모든 명령은 stdout에 JSON 한 줄 `{ ok, code, reason, next_action, data }`를 낸다. `DATABASE_URL`이 없으면 `BLOCKED: DATABASE_URL 없음`(stderr)과 `DB_UNAVAILABLE` JSON, exit 6이다.
- 인증: OWNER 토큰 파일(권한 0600이 아니면 `AUTH_INVALID`)을 `--owner-token-file` → `QH_OWNER_TOKEN_FILE` → `QH_HOME/owner.token` 순으로 읽는다. 토큰은 인자·출력·감사에 남지 않는다(감사에는 principal_id와 sha256 앞 8자만).
- 종료 코드: 0 OK · 1 INTERNAL_ERROR · 2 INPUT_INVALID(`SCHEMA_*`·`DECIMAL_*`·`QUANTITY_NOT_INTEGER`) · 3 AUTH_REJECTED(`AUTH_*`) · 4 RULE_REJECTED · 5 CONFLICT(`APPROVAL_ALREADY_CONSUMED`·`APPROVAL_ALREADY_DECIDED`·`FILL_CONFLICT`·`IMPORT_CONFLICT`·`AUTH_TOKEN_CONFLICT`) · 6 SYSTEM_BLOCKED(`SESSION_*`·`RECONCILIATION_*`·`ORDER_STATE_UNKNOWN`·`BROKER_*`).
- 모든 승인·거부·실행 시도는 `audit_event`로 남는다. 거부는 롤백과 무관하게 남고(트랜잭션 밖), 성공은 같은 트랜잭션에서 커밋된다.

## 이번 과제가 구현한 명령
| 명령 | 효과 |
|---|---|
| `qh init --fixture core-v1 [--viewer-token-file f]` | 계좌·원장 baseline·시세·브로커 시작 잔고를 심고 세션을 STOPPED로 둔다. owner 토큰은 새로 만들어 `QH_HOME/owner.token`(0600)에만 쓴다. 이미 초기화됐으면 exit 5 `IMPORT_CONFLICT` |
| `qh seed --scenario f01\|f02\|f03\|f04\|showcase` | `api/fixtures/scenarios/<이름>.json`의 단계를 실제 유스케이스로 실행(아래 표). 출력 `labels`에 후보·승인·주문 ID |
| `qh clock show \| set <iso> \| advance <90s\|15m\|2h\|1d>` | 가상 시계(DB에 저장, 뒤로 못 감) |
| `qh policy diff\|apply --account --file [--confirm-impact]` · `qh rebalance --account` · `qh candidate propose --account --instrument --side --qty --intent` | M3 유스케이스를 CLI로 |
| `qh approve --candidate --account --env SYNTHETIC --hash --policy-version --action --qty [--valid-until]` | env·account·후보 hash·정책 버전·행동·수량·권한 세대에 결속. `valid_until` 기본 = 후보 만료, 넘으면 `APPROVAL_VALIDITY_EXCEEDS_CANDIDATE` |
| `qh deny --candidate --account --reason` · `qh revoke --approval --account` | 후보 DENIED / 승인 REVOKED(후보는 INVALIDATED, 이유 `APPROVAL_REVOKED`) |
| `qh execute --approval --account` (= `qh run --approval …`) | 실행 직전 재검사 → [TX] 승인 소비·예약·intent·attempt·outbox·감사 → [TX 밖] 합성 제출 1회 → 결과 기록. 응답 유실·timeout이면 exit 6 `ORDER_STATE_UNKNOWN`(예약 유지, 재제출 없음), 거절이면 exit 4 `BROKER_REJECTED` |
| `qh run --account` | 계약대로 밴드 판단 후 승인 단계에서 멈추고 `qh approve` 명령을 안내 |
| `qh broker sync --account` | 열린 주문을 브로커에 조회: UNKNOWN 해소, 체결 반영(fill_id 멱등), 취소 확정. 429·timeout은 한 주문당 최대 3회, 인증 오류는 1회 |
| `qh cancel --intent --account` | CANCEL_PENDING(예약 유지) → 다음 조회에서 브로커가 확인하면 CANCELED·잔여 예약 해제 |
| `qh settle --account` | 가상 시계 ≥ settle_at인 매도 대금을 `settle:<fill_id>` SETTLEMENT 사건으로 결제 |
| `qh reconcile --account` | `broker sync` → 브로커 스냅샷 → 원장 재생과 비교. UNKNOWN 주문이 남으면 `PROVISIONAL`(`RECON_UNKNOWN_ORDER_PENDING`) |
| `qh stop [--reason]` · `qh resume` · `qh session` | 신규 제출 0 / 모든 계좌 최신 대사가 READY일 때만 ACTIVE / 세션·계좌 현황 |
| `qh auth rotate --account` | 권한 세대 +1, 새 owner 토큰(파일 교체, 옛 토큰은 `AUTH_INVALID`), 그 계좌의 APPROVED 승인 INVALIDATED |
| `qh auth viewer add\|revoke --token-file [--accounts]` | 계약 x-cli 그대로(`VIEWER_TOKEN_ALREADY_REGISTERED`·`AUTH_TOKEN_CONFLICT`·`VIEWER_TOKEN_NOT_FOUND`) |
| `qh synbroker plan --file` | 합성 브로커 시나리오 제어: `{plans:[{op,match,fault,times}], scripts:[{match,fills:[{fill_id,qty,price,fee,late?}]}], release:[{intent_id,count}]}`. `match`는 client_order_id(= intent_id)·`acct:<계좌>`·`*` |
| `npm run seed:preview` | migrate up → 빈 DB는 `qh init --viewer-token-file`, 아니면 `qh auth viewer add`. `owner.token`이 없으면 exit 6 `PREVIEW_SEED_OWNER_TOKEN_MISSING` |

## 시나리오 파일
| 이름 | 준비되는 상태 | 이어서 사람이 하는 일 |
|---|---|---|
| `f01` | SYN-ACCT-1: 정책·대사 READY·세션 ACTIVE, BUY 3 후보(예약 303 예정), 체결 스크립트 1주 @99+1·2주 @98+2 | approve → execute → `synbroker plan --file`(release) → `broker sync` |
| `f02` | SYN-ACCT-F02: F01과 같음, 둘째 체결은 취소 확정 때 사라짐 | 첫 체결 sync 뒤 `cancel` → `broker sync` |
| `f03` | SYN-ACCT-F03: 제출 응답 유실 계획 | execute → exit 6 → `reconcile` |
| `f04` | SYN-ACCT-F04: BUY 5주 후보 둘(각 505) | 둘 다 approve 후 동시에 execute |
| `showcase` | 화면 상태용: SYN-ACCT-1 후보 EXPIRED·DENIED·INVALIDATED(철회) / F04 CONSUMED 후보 + FILLED 주문 / F02 PARTIALLY_FILLED·CANCEL_PENDING 주문 / F03 UNKNOWN 주문 / 세션 STOPPED | 읽기 화면에서 확인 |

## 이번 범위 밖(구현하지 않음)
`qh report`(보고 파일) · `account import` · `cashflow observe` · `ledger append` · `quote ingest` · `fx ingest` · `policy validate` · `gate:core`. 승인 `PENDING`은 저장하지 않는다(승인은 한 번의 결정이다).
