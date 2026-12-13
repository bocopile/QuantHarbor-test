# 상태 계약

기획서 3.3·CORE-03을 요약한다. 상태 이름보다 관찰 의미와 안전성이 우선이다. 구현은 M3·M4 과제에서 하고, 이번 M0·M1 과제는 값 규칙과 시간 경계만 구현했다.

| 축 | 값 | 규칙 |
|---|---|---|
| 승인 | PENDING · APPROVED · DENIED · REVOKED · EXPIRED · INVALIDATED · CONSUMED | 확정된 승인은 한 번만 소비. 정책·후보·권한 세대가 바뀌면 새 승인이 필요 |
| 주문 | PREPARED · RESERVED · SUBMITTING · UNKNOWN · ACCEPTED · PARTIALLY_FILLED · FILLED · CANCEL_PENDING · CANCELED · REJECTED · EXPIRED | 정의되지 않은 전이는 `INVALID_TRANSITION`. 누적 체결량으로 단조 진행, CANCEL_PENDING 중 예약 유지 |
| 대사·조회 | READY · PROVISIONAL · UNKNOWN · EMPTY · ZERO · MISSING · STALE · FAILED · BLOCKED | 신규 제출은 최신 대사가 READY일 때만 |
| 운영 세션 | STOPPED · ACTIVE · RECOVERY_REQUIRED · RECONCILING · READY_TO_RESUME | 사용자 수동 재개만 ACTIVE |
| 종목 지원 | SUPPORTED · EXCLUDED · UNKNOWN | SUPPORTED만 후보 대상. 목록 밖 종목은 UNKNOWN과 같이 취급(fail-closed) — **이번 과제 구현** |
| 정규장 세션 | REGULAR · EARLY_CLOSE · HOLIDAY · NON_TRADING_DAY | `[open, close)`. 이번 과제 구현 |

## 시간 관련 확정 규칙(이번 과제, 시험 있음)
- 개장 정각 허용, 종료 정각 불허, 조기종료 시각 이후는 `MARKET_CLOSED_EARLY_CLOSE`.
- 시세 신선도: 경과 ≤ `quote_freshness_seconds`이면 신선, 미래 시각 시세는 신선하지 않음.
- 분석 slot: UTC epoch를 `analysis_slot_minutes`로 내림 정렬. 신선도와 무관.
- 가상 시계는 뒤로 갈 수 없다.
- 후보 만료 = min(생성+TTL, 정규장 종료). 승인 `valid_until` ≤ 후보 만료.
- 결제 시점 = 체결 다음 합성 거래일 개장(실제 T+1/T+2 아님).
