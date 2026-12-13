# M0 동결 fixture `core-v1`

파일: `api/fixtures/core-v1.json`. 모든 값은 SYNTHETIC 합성 시험값이며 실제 금융 정책이 아니다. 각 블록의 출처는 JSON의 `sources`에 적었고 `api/test/fixture.test.ts`가 값을 대조한다.

## 출처 구분(basis)
- `SPEC`: 기획서 값 그대로(9.1 F01~F08, 12.4 PF-F03~F06).
- `PLANNING_ANSWER_SUGGESTED`: 기획 질문의 답. 사람 응답이 없어 추천안을 자동 채택한 값이라 사람이 정한 것이 아니다. 사람이 바꾸면 fixture를 고친다.
- `ADR`: 설계 결정(ADR-006 등).
- `ASSUMED`: 기획서에 값이 없어 임시로 정한 값(F05 정책의 objective·universe·max_order_amount·유효 기간).

## 값
| 항목 | 값 | basis |
|---|---|---|
| 통화 표시 자릿수 | USD 2, KRW 0 / FX 없음 | SPEC |
| 초기 가상 시계 | 2027-03-10T14:30:00Z | ADR |
| 시세 신선도 · 분석 slot · 후보 TTL | 60초 · 15분 · 15분 | ADR · SPEC · PLANNING_ANSWER_SUGGESTED |
| 결제 | 체결 다음 합성 거래일 개장 | PLANNING_ANSWER_SUGGESTED |
| 승인 유효 한도 | 후보 만료 이내 | PLANNING_ANSWER_SUGGESTED |
| 종목 | SYN-US-A(US·USD·STOCK) · SYN-US-E(US·USD·ETF) · SYN-KR-A(KR·KRW·STOCK) · SYN-KR-E(KR·KRW·ETF) 모두 SUPPORTED, SYN-X(LEVERAGED_ETF) EXCLUDED, SYN-UNKNOWN UNKNOWN | SPEC |
| 계좌 | SYN-ACCT-1(F01)·F02·F03·F04는 분리, SYN-ACCT-2는 격리 시험용. 모두 USD 1,000.00 · KRW 1,000,000 · USD 하한 100.00 · 예약 0 · SYN-US-A 0주 · 가격 100.00 | SPEC |

## 달력 `calendar-core-v1` (실제 거래소 달력 아님)
| 시장 | 시간대 | 정규장 | 범위 | 휴장 | 조기종료 |
|---|---|---|---|---|---|
| US | America/New_York | 09:30–16:00 | 2027-03-08 ~ 03-19 평일 | 03-12 | 03-11 13:00 |
| KR | Asia/Seoul | 09:00–15:30 | 같음 | 03-09 | 없음 |

- 서머타임: 2027-03-14 시작. 03-10 US 개장 = 14:30Z, 03-15 US 개장 = 13:30Z.
- 경계: `[open, close)`. 범위 밖 날짜는 `CALENDAR_DATE_UNSUPPORTED`.
- 결제 예: US 03-11 매도 → 03-15T13:30:00Z.

## 시나리오
- F01: BUY 3 @ limit 100, 비용 1/주 → 예약 303·가용 597. 1주 @99+1 → 현금 900·보유 1·예약 202·가용 598. 2주 @98+2 → 현금 702·보유 3·예약 0·가용 602·원가 298. 평가 100이면 평가액 300·미실현 +2.
- F02: F01 첫 체결 뒤 취소 — 확정 전 예약 202, 확정 후 예약 0·현금 900·보유 1·가용 800.
- F03: 예약 303·가용 597 유지, 외부 제출 1회.
- F04: 후보 둘 각 505, 합 1010 > 가용 900, 한 건만.
- F05: 유효 정책(0.45/0.45/현금 0.10, 밴드 0.05, 최소 거래 1.00)과 무효 변형 3종.
- PF-F03: 9주 909 > 900 BLOCKED, 최대 8주 808·잔여 192·가용 92.
- PF-F04: 60/40 → 66/34, 밴드 0.05, turnover 0.06. 상한 0.10 → 후보, 0.05 → 정책 action(NO_TRADE → NONE, BLOCK → BLOCKED). 경계 65/35 → NONE. 정기·혼합 모드는 M6.
- PF-F05: 입금 100 → 1,100, 출금 50 → 1,050, 같은 event_id 효과 1회, 다른 payload 거부.
- PF-F06: 최소 비중 합 1.5 > 1 → `POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE`.

## BLOCKED(기준 장비 미정)
NFR-07 성능 합격선 · SIM-13 연구 성능 · NFR-09 24h 시험.

## 미리보기 공용 VIEWER 토큰
`api/fixtures/core-v1/preview-viewer.token` — 값 `fake-qh-preview-viewer-core-v1-synthetic-only`(공개 합성 값). role=VIEWER, GET만. OWNER 토큰은 파일로 두지 않는다.
