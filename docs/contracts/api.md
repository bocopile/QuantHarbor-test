# API 계약 요약 (읽기 전용 HTTP)

정본은 `api/docs/api-contract.yaml`(v0.3.0)이다. 이 문서는 M0·M1 과제가 구현한 값 규칙과 계약 사이의 연결만 적는다. 계약 버전 문자열은 이 문서에 복사하지 않는다.

## HTTP 원칙
- GET만 제공한다. OPTIONS는 CORS 사전 요청(204)용이고, 그 밖의 메서드는 405 `READ_ONLY_API`. 금융 쓰기는 HTTP에 없다(보호 CLI만, `cli.md`).
- 응답 envelope: `schema_version`·`request_id`·`as_of`·`state`·`data_version`·`source_ref`·`page`·`reasons`. 서버가 계산 정본이고 web은 계산하지 않는다.
- 모든 금액·가격·환율·비중은 Decimal 문자열이다(JSON number 금지).

## 이번 과제가 구현한 값 규칙 (api/src/domain)
| 규칙 | 구현 | 오류 코드(계약 x-reason-codes) |
|---|---|---|
| decimal 문자열만 허용 | `Decimal.parse` | `DECIMAL_NUMBER_INPUT`(number), `DECIMAL_NOT_FINITE`(NaN·Infinity), `DECIMAL_INVALID_FORMAT`, `DECIMAL_SCALE_EXCEEDED` |
| 필드 엄격성 | `assertExactKeys` | `SCHEMA_UNKNOWN_FIELD`, `SCHEMA_REQUIRED_FIELD_MISSING`, `SCHEMA_VERSION_UNSUPPORTED` |
| 통화 | `Money`·`Price`·`FxRate` | `CURRENCY_MISMATCH`, `CURRENCY_UNSUPPORTED` |
| 수량·가격 | `Quantity`·`Price` | `QUANTITY_NOT_INTEGER`, `QUANTITY_LOT_VIOLATION`, `PRICE_NOT_POSITIVE` |
| 종목 카탈로그 | `InstrumentCatalog` | `INSTRUMENT_EXCLUDED_LEVERAGED`, `INSTRUMENT_UNKNOWN` |
| 정규장 | `MarketCalendar.check` | `MARKET_CLOSED_OUTSIDE_SESSION`, `MARKET_HOLIDAY`, `MARKET_CLOSED_EARLY_CLOSE`, `CALENDAR_DATE_UNSUPPORTED` |
| 표현 | canonical JSON | 같은 경제 입력이면 같은 SHA-256 |

## 계약 다음 버전에 반영 요청(참고)
- `CANONICAL_UNSUPPORTED_VALUE`, `CLOCK_INVALID_INSTANT`: domain 내부 오류 코드다. API 응답으로 노출하게 되면 `x-reason-codes`에 추가해야 한다.
- 계약 `Instrument.quote` 등 읽기 응답은 M2~M4와 읽기 API 과제가 구현한다. 이번 과제는 `/api/v1/instruments`의 정적 부분(카탈로그)만 만든다.

## 경계 규칙(계약에 고정)
- 정규장은 `[open, close)`. 개장 정각 허용, 종료 정각 불허. 신선도 한도와 15분 분석 slot은 별개 설정이다. 자세한 값은 `fixtures.md`.

---

# M2 읽기 API 구현 (원장 · 자산 · 대사 · health)

구현 위치: `api/src/http/server.ts`(라우트·봉투) · `auth.ts`(Bearer 토큰) · `views.ts`(응답 모양). 계산은 `api/src/domain/{ledger,valuation,market-data,reconciliation}.ts`, 저장소 포트는 `api/src/app/ports.ts`, memory 어댑터는 `api/src/adapters/memory/`.
금액·수량·비중은 모두 decimal 문자열(USD 2자리, KRW 0자리, 비중 6자리)이다. JSON number는 `seq`·`ledger_seq`·`schema_version` 정수뿐이다.

## 엔드포인트
| 경로 | 인증 | 설명 |
|---|---|---|
| `GET /health` | 없음 | 계약의 health(봉투 없음). 아래 "설계 변경 요청"의 추가 필드 포함 |
| `GET /api/v1/health` | 없음 | 같은 내용을 봉투에 담는다. memory면 `state=PROVISIONAL` |
| `GET /api/v1/accounts` | Bearer | 토큰 범위 안의 계좌와 대사 상태 |
| `GET /api/v1/accounts/{accountId}/assets` | Bearer | 통화별 현금·예약·하한·가용·미결제, 보유·원가·평가, 통합 순자산, 대사, 차단 이유 |
| `GET /api/v1/accounts/{accountId}/ledger?limit=&cursor=` | Bearer | append-only 원장 사건, seq 오름차순 페이지 |
| 그 밖의 메서드 · 모든 경로 | — | POST·PUT·PATCH·DELETE·HEAD는 405 `READ_ONLY_API`(`Allow: GET, OPTIONS`). OPTIONS는 204(CORS) |

오류 판정 순서: 405 → 401(`AUTH_REQUIRED`·`AUTH_INVALID`) → 403(`ACCOUNT_FORBIDDEN`, 계좌가 실제로 있든 없든 범위 밖이면 같은 응답) → 400(`INVALID_QUERY`: limit 1~200 정수, cursor는 이전 응답의 불투명 값, 모르는 쿼리 키 거부) → 404(범위 안인데 없는 계좌) → 500(`INTERNAL_ERROR`, 예외 메시지·스택 비노출).

## 응답 예시 (실제 서버 출력을 줄인 것, `request_id`는 요청마다 다르다)
`GET /api/v1/health` — 200
```json
{"schema_version":1,"request_id":"req-258237ac-…","correlation_id":"req-258237ac-…","as_of":"2027-03-10T14:30:00Z",
 "state":"PROVISIONAL","data_version":"store:memory","source_ref":"memory:core-v1",
 "data":{"status":"OK","environment":"SYNTHETIC","db":"DOWN","migration":null,"store":"memory","readiness":"READY","state":"PROVISIONAL"},
 "page":{"next_cursor":null,"complete":true},"reasons":[]}
```

`GET /api/v1/accounts/DEMO-F01-S2/assets` — F01 단계 2(현금 702 · 예약 0 · 가용 602 · 보유 3 · 원가 298 · 평가 300 · 손익 2)
```json
{"schema_version":1,"request_id":"req-…","correlation_id":"req-…","as_of":"2027-03-10T14:30:00Z","state":"UNKNOWN",
 "data_version":"ledger_seq:7/recon:none","source_ref":"memory:core-v1",
 "data":{"account_id":"DEMO-F01-S2",
  "cash":[{"currency":"USD","settled_cash":"702.00","reserved":"0.00","cash_floor":"100.00","available":"602.00","unsettled_proceeds":"0.00","next_settlement_at":null},
          {"currency":"KRW","settled_cash":"1000000","reserved":"0","cash_floor":null,"available":null,"unsettled_proceeds":"0","next_settlement_at":null}],
  "positions":[{"instrument_id":"SYN-US-A","currency":"USD","quantity":"3","reserved_quantity":"0",
    "cost_basis":{"state":"READY","amount":"298.00","currency":"USD"},
    "price":{"state":"READY","price":"100.00","as_of":"2027-03-10T14:30:00Z","received_at":"2027-03-10T14:30:00Z","source_id":"fixture:core-v1","reason":null},
    "market_value":{"state":"READY","amount":"300.00","currency":"USD"},
    "unrealized_pnl":{"state":"READY","amount":"2.00","currency":"USD"}}],
  "sleeves":[{"currency":"USD","total_assets":{"state":"READY","amount":"1002.00","currency":"USD"},"policy_version_id":null,
              "weights":[{"key":"SYN-US-A","state":"READY","actual":"0.299401","target":null,"deviation":null},{"key":"CASH","state":"READY","actual":"0.700599","target":null,"deviation":null}]},
            {"currency":"KRW","total_assets":{"state":"READY","amount":"1000000","currency":"KRW"},"policy_version_id":null,"weights":[{"key":"CASH","state":"READY","actual":"1.000000","target":null,"deviation":null}]}],
  "combined_net_worth":{"state":"UNKNOWN","amount":null,"currency":"KRW","reason":{"code":"FX_UNVERIFIED","message":"검증된 환율이 없어 KRW와 USD를 합산하지 않습니다.","next_action":"…","retry_after":null,"detail":{}}},
  "reconciliation":{"state":"UNKNOWN","recon_id":null,"run_at":null},
  "blocking_reasons":[{"code":"RECONCILIATION_NOT_READY","message":"…","next_action":"…","retry_after":null,"detail":{}},
                      {"code":"POLICY_NOT_ACTIVE","message":"KRW 현금 하한을 정한 활성 정책이 없어 …","next_action":"정책을 적용하세요.","retry_after":null,"detail":{"currency":"KRW"}}],
  "ledger_seq":7},
 "page":{"next_cursor":null,"complete":true},"reasons":[{"code":"RECONCILIATION_NOT_READY","message":"아직 대사를 실행하지 않았습니다.","next_action":"…","retry_after":null,"detail":{}}]}
```

시세가 STALE일 때 보유 한 줄(`DEMO-QUOTE-STATES`의 SYN-US-E) — 값은 0도 이전 값도 아니다
```json
{"instrument_id":"SYN-US-E","currency":"USD","quantity":"2","reserved_quantity":"0",
 "cost_basis":{"state":"READY","amount":"200.00","currency":"USD"},
 "price":{"state":"STALE","price":null,"as_of":"2027-03-10T14:28:00Z","received_at":"2027-03-10T14:30:00Z","source_id":"demo:synquote","reason":{"code":"QUOTE_STALE","message":"시세가 오래되어 평가하지 않습니다.","next_action":"새 시세가 들어올 때까지 기다리세요.","retry_after":null,"detail":{}}},
 "market_value":{"state":"UNKNOWN","amount":null,"currency":"USD","reason":{"code":"QUOTE_STALE","…":"…"}},
 "unrealized_pnl":{"state":"UNKNOWN","amount":null,"currency":"USD","reason":{"code":"QUOTE_STALE","…":"…"}}}
```

`GET /api/v1/accounts/SYN-ACCT-1/ledger?limit=2` — 200, 첫 페이지
```json
{"schema_version":1,"request_id":"req-…","correlation_id":"req-…","as_of":"2027-03-10T14:30:00Z","state":"READY","data_version":"ledger_seq:3","source_ref":"memory:core-v1",
 "data":[{"seq":1,"event_id":"BASE-SYN-ACCT-1-CASH-USD","event_type":"BASELINE_CASH","currency":"USD","settled_cash_delta":"1000.00","unsettled_cash_delta":"0.00","instrument_id":null,"quantity_delta":"0","cost_delta":null,"cost_status":"NOT_APPLICABLE","settle_at":null,"economic_at":"2027-03-10T14:30:00Z","recorded_at":"2027-03-10T14:30:00Z","source_ref":"fixture:core-v1","parent_ref":null,"payload_hash":"978accc…","is_cashflow":false},
         {"seq":2,"event_id":"BASE-SYN-ACCT-1-CASH-KRW","…":"…"}],
 "page":{"next_cursor":"czoy","complete":false},"reasons":[]}
```

오류 — `POST /api/v1/accounts` 405 · 토큰 없음 401 · 범위 밖 계좌 403 (본문에 스택·내부 정보 없음)
```json
{"schema_version":1,"request_id":"req-…","correlation_id":"req-…","error":{"code":"READ_ONLY_API","reason":"이 API는 읽기 전용입니다. 금융 쓰기는 보호 CLI(qh)로만 할 수 있습니다.","next_action":"GET으로 조회하세요."}}
{"schema_version":1,"request_id":"req-…","correlation_id":"req-…","error":{"code":"AUTH_REQUIRED","reason":"인증이 필요합니다.","next_action":"Authorization: Bearer <viewer token> 헤더를 보내세요."}}
{"schema_version":1,"request_id":"req-…","correlation_id":"req-…","error":{"code":"ACCOUNT_FORBIDDEN","reason":"이 토큰으로 열람할 수 없는 계좌입니다.","next_action":"열람 권한이 있는 계좌를 요청하세요."}}
```

## 값 규칙 (이번 과제가 정한 것)
- **원장 재처리**: 같은 `event_id`·같은 payload → 효과 0(`DUPLICATE`). 같은 `event_id`·다른 payload → `LEDGER_EVENT_CONFLICT`. 지원 유형은 BASELINE_CASH·BASELINE_POSITION·DEPOSIT·WITHDRAWAL·TRADE·FEE·SETTLEMENT뿐이고 dividend·split·fx·tax·정정은 `LEDGER_EVENT_TYPE_UNSUPPORTED`. 포트에는 append만 있고 수정·삭제가 없다(저장된 사건은 얼려 있다). 쓰기는 유스케이스(`ingestLedgerEvent`·`observeCashflow`)로만 들어오며 HTTP에는 없다.
- **원가**: baseline 보유에 `cost_delta`가 없으면 `cost_status=UNKNOWN`, 응답의 `cost_basis`·`unrealized_pnl`은 `state=UNKNOWN`(이유 `COST_UNKNOWN`)이다. 0으로 만들지 않는다. 평가액은 원가와 무관하게 READY 시세로 계산한다.
- **가용** = 결제된 현금 − 예약 − 현금 하한(통화별). 미결제 매도대금은 `unsettled_proceeds`로 따로 보이고 `SETTLEMENT` 사건 뒤에 현금이 된다. 하한을 모르는 통화(예: KRW, 활성 정책 없음)는 `available=null`이고 `POLICY_NOT_ACTIVE`가 차단 이유에 오른다.
- **외부 입출금**: 관측(`complete=true`)만 `DEPOSIT`/`WITHDRAWAL` 사건이 된다. `complete=false`는 `OBSERVATION_INCOMPLETE`로 거부하고 아무것도 붙이지 않는다. 출금은 가용금을 넘으면 `WITHDRAWAL_EXCEEDS_CASH`. 원장 응답의 `is_cashflow=true`는 수익 계산에서 제외한다는 표시다.
- **시세 상태**: `READY` · `STALE`(경과 > 60초 또는 미래 시각) · `MISSING`(관측 없음) · `PARTIAL`(원천이 불완전) · `FAILED`(조회 실패·가격 없음) · `EMPTY`(결과 0행) · `ZERO`(가격 0). READY가 아니면 `price=null`, 평가·손익 UNKNOWN이고 해당 종목의 이유가 `blocking_reasons`에 오른다(`QUOTE_*`, `detail.instrument_id`). 이후 후보·제출 단계(M3·M4)는 `isTradable`(READY만 true)로 거른다.
- **통합 순자산**: 계좌가 통화를 둘 이상 쓰면 검증된 `USD→KRW` 환율이 있을 때만 KRW로 합산하고, 없으면 `UNKNOWN`(`FX_UNVERIFIED`). 어느 통화든 평가가 UNKNOWN이면 통합도 UNKNOWN이다. 단일 통화 계좌는 그 통화 총자산이 통합값이다.
- **대사**: 원장 재생 결과(통화별 settled·unsettled 현금, 종목별 수량)와 합성 브로커 관측을 비교한다. 하나라도 불일치 → `BLOCKED`(`RECON_CASH_MISMATCH`·`RECON_POSITION_MISMATCH`). 불일치는 없지만 조회가 `PARTIAL`·`FAILED`이거나 관측이 없으면 → `PROVISIONAL`(`RECON_QUERY_INCOMPLETE`, `final=false`). 전부 일치하고 `COMPLETE`면 → `READY`(`final=true`). 불완전 조회에서 이미 보인 불일치는 BLOCKED다. COMPLETE 조회에서 브로커 목록에 없는 현금·종목은 0, 그 밖에는 "모름"이다. 대사를 한 번도 안 했으면 `UNKNOWN`. **READY 대사 뒤에 원장 사건이 더 들어오면 조회 결과는 PROVISIONAL로 내려간다**(옛 대사는 지금 상태의 확정이 아니다).
- **차단 이유**(`blocking_reasons`): 대사가 READY가 아니면 `RECONCILIATION_NOT_READY`/`RECONCILIATION_BLOCKED`, 보유 종목의 시세가 READY가 아니면 `QUOTE_*`, 현금 하한이 없는 통화는 `POLICY_NOT_ACTIVE`.
- **봉투 `state`(assets)**: 대사 상태를 따른다(READY·PROVISIONAL·BLOCKED, 대사 없음 → UNKNOWN). 값 하나하나의 UNKNOWN은 각 필드의 `state`·`reason`에 있다.
- **비중**: `weights[].actual` = 평가액 ÷ 통화별 총자산(현금은 결제 + 미결제 현금), 6자리 반올림(HALF_EVEN). `target`·`deviation`은 정책(M3)이 생길 때까지 null이다.

## 상태별 미리보기 데모 계좌 (memory 저장소 전용)
서버가 DB 없이 뜰 때만 `core-v1` 계좌 5개에 더해 아래 계좌가 보인다(`QH_MEMORY_DEMO=0`이면 끔). 읽기 전용 서버에서도 상태를 바로 보기 위한 시드이며 `api/src/adapters/memory/demo.ts`가 만든다. 시각은 가상 시계(2027-03-10T14:30:00Z) 기준 상대값이다.

| 상태 | 주소 (공용 VIEWER 토큰) |
|---|---|
| F01 단계 0 — 예약 303 · 현금 1000 · 가용 597 · 보유 0 | `/api/v1/accounts/DEMO-F01-S0/assets` |
| F01 단계 1 — 현금 900 · 예약 202 · 가용 598 · 보유 1 | `/api/v1/accounts/DEMO-F01-S1/assets` |
| F01 단계 2 — 현금 702 · 예약 0 · 가용 602 · 보유 3 · 원가 298 · 평가 300 · 손익 2 | `/api/v1/accounts/DEMO-F01-S2/assets` |
| 시세 STALE(SYN-US-E) · MISSING(SYN-KR-A) · PARTIAL(SYN-KR-E) | `/api/v1/accounts/DEMO-QUOTE-STATES/assets` |
| 원가 없는 import(원가·손익 UNKNOWN, 평가 READY) | `/api/v1/accounts/DEMO-COST-UNKNOWN/assets` |
| 대사 READY / BLOCKED / PROVISIONAL | `/api/v1/accounts/DEMO-RECON-READY/assets` · `DEMO-RECON-BLOCKED` · `DEMO-RECON-PROVISIONAL` |
| 매도대금 미결제(미결제 101.00, 가용에 불포함) | `/api/v1/accounts/DEMO-SETTLEMENT-PENDING/assets` |
| 원장 페이지 | `/api/v1/accounts/DEMO-F01-S2/ledger?limit=3` |
| 기본 상태(대사 안 함 → UNKNOWN, FX 없음) | `/api/v1/accounts/SYN-ACCT-1/assets` |

시세 FAILED·EMPTY·ZERO와 "FX 있음"은 데모 계좌 없이 시험(`test/market-quality.test.ts`, `test/ledger-matrix.test.ts`)에서만 확인한다(종목마다 시세가 하나라 같은 서버에서 모든 상태를 동시에 보일 수 없고, FX는 서버 전체에 적용되기 때문).
재확인 명령: 서버를 띄운 뒤 `cd api && npm run -s verify:live -- http://127.0.0.1:<port>`(실제 HTTP로 위 값을 대조, 실패가 있으면 exit 1).

## 설계 변경 요청 (계약 다음 버전에 반영 필요 — 계약 파일은 고치지 않았다)
이번 과제의 수용 기준(AC-27·AC-37)이 계약 v0.3.0에 없는 것을 요구해 **계약에 없는 필드·경로를 더했다**. 기존 필드는 그대로이므로 계약대로 읽는 클라이언트는 영향이 없다.
1. **`correlation_id`**: AC-27은 응답 봉투에 `correlation_id`를 요구하지만 계약 `Envelope`·`ErrorEnvelope`에는 없다. 성공·오류 응답 모두에 넣었다(`x-correlation-id` 헤더가 `^[A-Za-z0-9._:-]{1,100}$`이면 그 값, 아니면 `request_id`).
2. **`GET /api/v1/health`**: AC-37은 이 경로를 요구하지만 계약의 health는 `/health`(봉투 없음)뿐이다. 두 경로 모두 제공한다.
3. **health 추가 필드**: AC-37의 `store`(memory|postgres)·`readiness`·`state`가 계약 `Health`(status·environment·db·migration)에 없다. 추가했다. memory 저장소일 때 `db=DOWN`(PostgreSQL에 연결되지 않았다는 뜻)이어도 `status=OK`·`readiness=READY`로 200을 낸다 — 계약은 "DB 연결 불가면 503"이라고 하므로 memory 모드의 의미를 계약에 적어야 한다.
4. **오류 필드 이름**: AC-27 문구의 `error_code`는 계약의 `error.code`로 구현했다(계약 따름).
5. 새 이유 코드를 계약 `x-reason-codes`에 더해야 하는 곳은 없다. 사용한 코드(`RECONCILIATION_NOT_READY`·`RECONCILIATION_BLOCKED`·`POLICY_NOT_ACTIVE`·`QUOTE_*`·`RECON_*`·`COST_UNKNOWN`·`FX_UNVERIFIED`·`OBSERVATION_INCOMPLETE`)는 모두 계약에 있다. `CURRENCY_MISMATCH`는 계좌가 쓰지 않는 통화의 사건을 거부할 때 쓴다.

6. **health 추가 필드 2개(api-m4-postgres)**: `migration_version`(정수, `migration` ID의 번호. memory는 null)와 `server_version`(`SHOW server_version`, memory는 null)을 `Health`에 더해야 한다. 마이그레이션이 남아 있으면 `status=MIGRATION_PENDING`·`readiness=NOT_READY`·503(계약의 enum에 이미 있음). 계약 파일은 고치지 않았다.
7. **ADR-11 · `qh.rebalance_decision` UNIQUE 해소**: 위 5번 요청대로 `0002_pg_adapter`가 UNIQUE를 `(account_id, policy_version_id, slot_start, trigger_type, content_hash)`로 넓혔다. 판단 `decision_id`는 결과 hash를 포함하므로 같은 결과면 한 번만, 다르면 따로 남는다(memory와 같다). 후보가 `decision_id`를 외래 키로 가리켜서 `generate-candidates`가 판단을 먼저 남기고 후보를 넣도록 순서를 바꿨다(`candidateIds`·결과는 같다).
8. **PostgreSQL이 채우는 값**: `policy_version.created_by`·`policy_change.applied_by`는 보호 CLI(후속 과제)가 주체를 넘기기 전까지 `SYSTEM`이다. `policy_change.impact`에는 `{impact, diff}`를 담는다. "접수된 주문" = intent 상태가 SUBMITTING·UNKNOWN·ACCEPTED·PARTIALLY_FILLED·CANCEL_PENDING.

## 이번 범위 밖(남긴 것)
- `/api/v1/meta` · `/instruments` · `/reconciliations` · `/policies` · `/rebalances` · `/candidates` · `/orders` · `/reports` · `/audit`: 후속 과제(대사 결과는 이번에는 `/assets`의 `reconciliation`으로만 보인다).
- PostgreSQL 저장소와 `DATABASE_URL`: M4. `DATABASE_URL`이 있어도 지금은 memory 저장소로 뜨고(경고 한 줄) health가 `store=memory`·`PROVISIONAL`을 알린다.
- 주문 예약·체결이 만드는 `reserved`·`reserved_quantity`: M4. 지금은 저장소의 예약 입구(`MemoryStore.setCashReservation`)가 대신하며 기본값은 0이다.
- 대사가 낡았는지는 응답에서 `READY→PROVISIONAL`로만 반영한다. 제출 직전의 "최신 대사 READY" 검사(`ledger_seq` 비교 포함)는 M4가 한다.

---

# M3 정책 · 후보 · 판단 읽기 API

구현 위치: 규칙은 `api/src/domain/{policy,allocation,rebalance,candidate}.ts`, 유스케이스는 `api/src/app/{policy-service,generate-candidates,candidate-queries}.ts`, 응답 모양은 `api/src/http/views-candidates.ts`. 쓰기(정책 적용·후보 생성)는 HTTP에 없고 보호 CLI(M4)가 `applyPolicy`·`generateBandCandidates`·`proposeManualCandidate`를 부른다. 지금은 시험과 데모 시드가 같은 함수를 부른다.

## 엔드포인트 (모두 GET, 계좌 범위 토큰)
| 경로 | 설명 |
|---|---|
| `GET /api/v1/accounts/{accountId}/policies` | 정책 버전 이력(최신 먼저). 활성 표시 · `content_hash` · 변경 영향(`change.impact`·`impact_hash`·`diff`). 정책이 없으면 `state=EMPTY` + 이유 `POLICY_NOT_ACTIVE`. 쿼리 없음 |
| `GET /api/v1/accounts/{accountId}/candidates?status=&cursor=&limit=` | 후보 목록(최신 먼저). `status`는 ACTIVE·EXPIRED·INVALIDATED·DENIED·CONSUMED. 만료 시각이 지났으면 저장값이 ACTIVE여도 EXPIRED(`status_reason=CANDIDATE_EXPIRED`) |
| `GET /api/v1/accounts/{accountId}/candidates/{candidateId}` | 후보 상세 + 승인 이력 + `cli_hint` + `web_controls=DISABLED`. 없으면 404 `NOT_FOUND` |
| `GET /api/v1/accounts/{accountId}/rebalances?cursor=&limit=` | 판단 기록(최신 먼저). BAND·MANUAL, 결과 NONE·CANDIDATE·BLOCKED, 이유, 비중·편차·turnover, 다리별 상태. **BLOCKED·거래 없음은 후보가 아니므로 이 경로로만 이유가 보인다** |

## 값 규칙 (이번 과제가 정한 것)
- **정책 검증 순서**(이유가 구체적이도록): 모르는 필드(`SCHEMA_UNKNOWN_FIELD`) → 필수 누락(`POLICY_REQUIRED_FIELD_MISSING`, `detail.field`) → `schema_version`(`SCHEMA_VERSION_UNSUPPORTED`) → 모드 `POLICY_TRIGGER_MODE_UNSUPPORTED` · 수량 축소 `POLICY_QTY_REDUCTION_UNSUPPORTED` → **최소 비중 합 > 1** `POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE` → 목표 비중 합(현금 포함) ≠ 1 `POLICY_WEIGHT_SUM_INVALID` → 경계 모순 `POLICY_BOUNDS_CONTRADICTION` → 계좌·통화·종목(`ACCOUNT_MISMATCH`·`CURRENCY_MISMATCH`·`INSTRUMENT_*`) → 상태: 현금 하한 > sleeve 총 현금(결제+미결제) `POLICY_CASH_FLOOR_EXCEEDS_CASH`. 최소 비중 합이 1을 넘으면 어떤 목표도 모순이라 PF-F06은 그 이유를 먼저 말한다. 값을 임의로 채우지 않는다(`cash_min_weight`만 선택이고 없으면 최소 0으로 본다).
- **정책 버전**: `policy_version_id = POL-<account>-v<n>`, `content_hash`는 canonical JSON의 SHA-256이라 키·종목 순서·`0.45`/`0.450` 표기와 무관하다. 한 번 만든 버전은 바뀌지 않고 과거 버전은 응답의 `content`를 다시 읽으면 같은 hash다. 내용이 활성 버전과 같으면 새 버전을 만들지 않는다.
- **변경**: `previewPolicyChange`(`qh policy diff`)가 필드 diff · 영향 목록 · `impact_hash`를 낸다. `applyPolicy`(`qh policy apply --confirm-impact`)는 `impact_hash`가 지금 영향과 같을 때만 적용한다(`POLICY_IMPACT_HASH_MISMATCH`). 적용하면 활성 후보 · `APPROVED` 승인은 INVALIDATED(승인 이유 `APPROVAL_POLICY_VERSION_STALE`), 접수 주문 · 활성 예약은 그대로다. `checkApprovalForSubmission`은 승인이 묶인 정책 버전이 활성 버전과 다르면 거부한다.
- **비중·편차**: 분모는 sleeve 통화의 총자산(현금 = 결제 + 미결제 포함). 응답 비중은 6자리, `deviation = actual − target`. **밴드 판정은 나눗셈 없이 정확한 곱셈 비교**라 정확히 5%p는 초과가 아니다. 이탈 대상은 목표가 있는 종목과 `CASH`(정책 밖 보유 종목은 청산하지 않고 비교에서도 뺀다). 편도 turnover = 0.5 × Σ|목표 − 실제|(현금 포함), 상한과 같으면 초과가 아니다.
- **결과**: 허용 폭 이내 → `NONE`(`REBALANCE_WITHIN_BAND`). turnover 초과 → 정책 `turnover_cap_action`에 따라 `NONE` 또는 `BLOCKED`(`REBALANCE_TURNOVER_CAP_EXCEEDED`). 다리(종목·방향)마다 `CANDIDATE`/`BLOCKED`이고 하나라도 후보면 판단은 `CANDIDATE`, 후보가 없고 막힌 다리만 있으면 `BLOCKED`. 모든 다리가 최소 거래 금액 미만이면 `NONE`(`REBALANCE_BELOW_MIN_TRADE`). 매도 먼저, 그다음 매수(종목 ID 순). 수량은 lot 단위 **내림**이고 모자라도 줄이지 않는다.
- **가용금**: 매수는 `settled − reserved − cash_floor`(정책 하한)만 쓴다. 미결제 매도대금(원장 + 같은 판단의 매도 다리)으로 메울 수 있으면 `SETTLEMENT_PROCEEDS_PENDING`(`pending_amount`·`next_settlement_at`), 아니면 `INSUFFICIENT_AVAILABLE_CASH`(`required_amount`·`available_amount`·`shortfall_amount`·`max_affordable_qty`), 다른 통화에 결제된 현금이 있으면 이어서 `FX_MANUAL_CONVERSION_REQUIRED`(`required_amount` = 부족액). 환전 포트는 없어 호출은 0건이다.
- **후보**: `candidate_id = CND-<sha256{account, policy_version, slot_start, intent_key}[0:24]>`, intent_key는 `BAND:<종목>:<방향>` 또는 `MANUAL:<키>`. 같은 slot이면 같은 ID이고, 같은 정책 버전·의도의 **활성 후보가 남아 있으면 다음 slot에서도 새로 만들지 않는다**. 수량·상한 가격·수수료 상한·통화·정책/시장/원장 버전·근거·`content_hash`·`expires_at`은 만든 뒤 바뀌지 않는다. `expires_at = min(created_at + 15분, 그날 정규장 종료)`(조기 종료일 포함). 정규장 밖이면 후보 없음(`MARKET_*`). BUY의 `reservation_amount = 수량 × 상한 가격 + fee_cap`.
- **정책 적용 뒤 자산 조회**: 활성 정책이 있으면 `/assets`의 sleeve에 `policy_version_id`, 각 비중의 `target`·`deviation`이 채워지고 sleeve 통화의 현금 하한은 정책 값이다(`POLICY_NOT_ACTIVE` 차단 이유도 그 통화에서 사라진다).
- **PF-F03을 F05 fixture 그대로 돌리면**: F05 정책의 `max_order_amount`(500, `ASSUMED`)가 9주(900)·8주(800) 매수를 `RISK_MAX_ORDER_AMOUNT_EXCEEDED`로도 막는다. 한도 이유는 가용금 이유 뒤에 함께 나오므로 첫 이유는 `INSUFFICIENT_AVAILABLE_CASH`다. 시험과 데모는 `max_order_amount=1000.00`을 쓴다.

## 데모 계좌 추가 (memory 저장소 전용, 정책 적용·판단·후보까지 실제 유스케이스를 지난 값)
| 상태 | 주소 (공용 VIEWER 토큰) |
|---|---|
| PF-F04: A 66% · 편차 6%p · turnover 0.06 · 상한 0.10 → A 6주 매도 후보 | `/api/v1/accounts/DEMO-PF-F04/{policies,rebalances,candidates}` |
| PF-F03: 목표 9주 BLOCKED(909 > 900, 최대 8주) · 수동 환전 안내 9.00 USD · 수동 8주 후보(808) | `/api/v1/accounts/DEMO-PF-F03/{policies,rebalances,candidates}` |

재확인: 서버를 띄운 뒤 `cd api && npm run -s verify:live -- http://127.0.0.1:<port>`(M3 oracle 포함, 실패가 있으면 exit 1).

## 설계 변경 요청 · 충돌 (계약 파일은 고치지 않았다)
1. **이유 코드 이름**: 과제 문구의 `INSUFFICIENT_AVAILABLE`·`UNSETTLED_PROCEEDS`는 계약 `x-reason-codes`에 없다. 계약대로 `INSUFFICIENT_AVAILABLE_CASH`·`SETTLEMENT_PROCEEDS_PENDING`을 썼다.
2. **경로**: 과제 문구의 `GET /api/v1/policies`·`/candidates`는 계약대로 `/api/v1/accounts/{accountId}/…`다. 계약에 있는 `/rebalances`도 함께 구현했다(BLOCKED·거래 없음의 이유를 볼 곳이 이것뿐이라서).
3. **PF-F03 9주(F05 fixture)**: 위 마지막 항목 — F05 `max_order_amount=500`(ASSUMED)이 PF-F03 입력(9주=900)과 맞지 않는다. 사람이 정할 값이다(1,000 이상이어야 PF-F03의 8주=800이 한도 안).
4. 계약 `PolicyVersion.change`에 `diff`(필드별 before/after)를 더했다. 기존 필드는 그대로다.
5. **ADR-11 · `migrations/0001_core` `qh.rebalance_decision`**: `UNIQUE (account_id, policy_version_id, slot_start, trigger_type)`는 한 slot에 판단을 하나만 허용한다. 그런데 (a) 같은 slot에서 수동 의도(MANUAL)를 서로 다른 `--intent`로 여러 번 내면 판단이 여럿이고, (b) 같은 slot에서 결제 사건이 들어온 뒤 BAND를 다시 돌리면 결과가 달라진 판단을 새로 남겨야 한다(후보 ID는 의도 단위라 이미 멱등이다). 메모리 어댑터는 `decision_id = hash(계좌, 정책 버전, slot, trigger, 결과 hash)`로 같은 결과면 한 번만 남기고 결과가 다르면 따로 남긴다. PostgreSQL 어댑터(M4)에서는 UNIQUE를 `content_hash`까지 넓히는 마이그레이션이 필요하다. 이번 과제는 마이그레이션을 바꾸지 않았다. 이 밖에 어댑터가 채울 값: `policy_version.created_by`(보호 CLI 주체), `order_candidate.status_at`(ACTIVE일 때 `created_at`).

## 이번 범위 밖(남긴 것)
- 승인 생성·소비·실행 재검사(M4). 승인 기록은 읽기·무효화만 하고 만들지 않는다(시험은 `MemoryStore.addApproval` 입구).
- 접수 주문·활성 예약의 실데이터(M4). 영향 목록의 두 항목은 저장소 포트(`acceptedOrderIds`·`activeReservationIds`)가 채운다.
- `RISK_CONCENTRATION_EXCEEDED`·`cash_min_weight` 위반 판정(BAND 다리는 목표 이하로 내림해 사므로 지금 입력으로는 나오지 않는다), 정기·혼합 모드(M6).
- PostgreSQL 저장소는 `api-m4-postgres`에서 구현했다(`src/adapters/pg/`). 승인 생성·소비·주문 실행·브로커 호출·결제·보고(M4 후속 과제), `qh` CLI·`seed:preview`·`gate:core`는 아직 NOT_IMPLEMENTED다.

---

# M4 주문·대사·운영 세션 읽기 API (api-m4-approval-execution)

구현 위치: 라우트 `api/src/http/server.ts` · 응답 모양 `views-orders.ts`. 쓰기(승인·실행·취소·중단·재개·결제)는 HTTP에 없고 보호 CLI(`cli.md`)뿐이다 — 이 경로들에 POST·PUT·PATCH·DELETE는 405 `READ_ONLY_API`.

| 경로 | 설명 |
|---|---|
| `GET /api/v1/accounts/{accountId}/orders?cursor=&limit=` | 주문 의도 목록(최신 먼저). 수량·체결량·잔량, 상태, 예약 남은 값. 매도는 `reservation_remaining`이 수량(정수 문자열)이다 |
| `GET /api/v1/accounts/{accountId}/orders/{intentId}` | candidate→approval→intent→attempt→broker order→fills→ledger events 연결과 취소 요청·예약 이력(`RESERVE`·`CONSUME_FILL`·`RELEASE`). 없으면 404 |
| `GET /api/v1/accounts/{accountId}/reconciliations?cursor=&limit=` | 대사 실행 이력(최신 먼저)과 항목별 MATCH·MISMATCH·UNKNOWN. UNKNOWN 주문이 남은 대사는 PROVISIONAL(`RECON_UNKNOWN_ORDER_PENDING`) |
| `GET /api/v1/ops/session` | 운영 세션 상태(`STOPPED`·`ACTIVE`·`RECOVERY_REQUIRED` …)와 토큰 범위 안 계좌별 대사·미체결·UNKNOWN 수. `accepts_new_submissions`, 재개 안내(`qh resume`) 포함 |

값 규칙: 봉투 필드는 M2·M3와 같다(`correlation_id` 포함). 금액·수량은 decimal 문자열. 토큰이 없으면 401, 범위 밖 계좌는 403, 내부 예외·스택은 응답에 없다. 세션 행이 없으면 STOPPED로 본다(fail-closed).

## 설계 변경 요청 (계약 파일은 고치지 않았다)
1. **`GET /api/v1/ops/session`**: 이번 과제가 요구했지만 계약 v0.3.0에 경로·스키마가 없다. 위 모양으로 구현했다. 계약에 `OpsSession`(environment·status·reason_code·changed_by·changed_at·accepts_new_submissions·resume_hint·accounts[])을 더해야 한다.
2. **`x-cli` 추가분**: `qh seed --scenario <이름>` · `qh session` · `qh run --approval`(= execute) · `--owner-token-file` 옵션 · `qh synbroker plan --file`의 `scripts`·`release` 필드(`cli.md`). 계약의 `qh synbroker plan`은 `plans`만 말한다.
3. **이유·상태 문구**: `x-reason-codes`에 없는 값을 감사·상태 이유로 쓴다 — `NOT_RECEIVED`(주문 상태는 계약 `OrderStatus`에 있음)·`CANCEL_CONFIRMED`·`PROCESS_RESTARTED_DURING_SUBMIT`·`BROKER_HAS_NO_SUCH_ORDER`·`UNKNOWN_RESOLVED`(모두 `status_reason`·감사 이유, 호출자가 분기하는 코드가 아니다). CLI 입력 거부로 `NOT_FOUND`(시나리오·주문 없음)와 `CLOCK_INVALID_INSTANT`(시계 되돌리기)를 쓴다.
4. **승인 `PENDING`**: 상태 열거에는 있지만 저장하지 않는다. 승인은 `qh approve` 한 번의 결정이라 APPROVED로 바로 생긴다. 계약 `ApprovalStatus`에서 PENDING을 "표시 전용"으로 적어야 한다.
5. **브로커 쪽 상태 저장**: ADR-14의 `sb_order`·`sb_fill` 개별 표 대신 `synbroker.sb_state` 한 행(jsonb 문서)을 쓴다(마이그레이션 `0003_oms_broker`, `docs/adr/ADR-014-…`).

## 이번 범위 밖(남긴 것)
- 보고(`qh report`)와 `/reports`·`/audit` 읽기 경로, 계좌 import·입출금 관측·시세/FX ingest CLI.
- 화면(web)이 이 API를 읽는 일은 화면 과제가 한다.
- 정규장·최대 주문 금액 단계는 정상 흐름에서는 앞 단계(후보 만료 = min(생성+15분, 그날 종료), 후보 생성 때의 한도 검사)가 먼저 막는다. 그래서 시험(`api/test/execution-matrix.test.ts`)은 "승인 뒤 바뀐 사실"을 주입해 재검사가 스스로 막는지 본다: 실행 시점에 닫힘을 돌려주는 달력, 같은 정책 버전에서 트랜잭션 안에서 읽는 `max_order_amount`를 299.00으로 낮춘 저장소. 실제 달력·정책을 바꾸는 운영 경로(임시 휴장 등록 등)는 없다.

## showcase 상태 → 주소 (화면용 시드)
시드: `cd api && npm run qh -- init --fixture core-v1 … && npm run qh -- seed --scenario showcase`(PostgreSQL), 또는 DB 없이 `QH_MEMORY_SHOWCASE=1`로 서버를 띄운다(이 모드는 가상 시계가 시나리오 동안 16분 움직여 기본 데모 계좌를 함께 켜지 않는다). 모든 주소는 공용 VIEWER 토큰으로 GET한다. 시각은 가상 시계(2027-03-10T14:30:00Z 시작) 기준 상대값이다.

| 상태 | 주소 |
|---|---|
| 후보 EXPIRED · DENIED · INVALIDATED(철회, 이유 `APPROVAL_REVOKED`) | `/api/v1/accounts/SYN-ACCT-1/candidates?limit=200` |
| 후보 CONSUMED + 주문 FILLED(체결 1건) | `/api/v1/accounts/SYN-ACCT-F04/candidates` · `/api/v1/accounts/SYN-ACCT-F04/orders` |
| 주문 PARTIALLY_FILLED(체결 1/3, 예약 202.00) · CANCEL_PENDING(예약 유지) | `/api/v1/accounts/SYN-ACCT-F02/orders` → 각 `/orders/{intent_id}` |
| 주문 UNKNOWN(예약 303 아님: 1주 = 101.00 유지) | `/api/v1/accounts/SYN-ACCT-F03/orders` |
| 대사 이력(항목별 MATCH) | `/api/v1/accounts/SYN-ACCT-F02/reconciliations` |
| 운영 세션 STOPPED(신규 제출 0, 재개는 CLI뿐) | `/api/v1/ops/session` |
| 빈 목록 | `/api/v1/accounts/SYN-ACCT-1/orders` · `/api/v1/accounts/SYN-ACCT-2/orders` |
