# ADR-008 가용금·예약 (구현은 M2/M4, 이번 과제는 fixture 동결)

- `available = settled_cash − 활성 현금 예약 − cash_floor`(통화별). 정책이 없으면 floor가 없어 available=UNKNOWN이고 제출 불가.
- 매수 예약 = qty×limit + qty×fee_per_share. 체결마다 filled_qty×(limit+fee_per_share)만큼 해제, 나머지는 CANCELED·REJECTED·NOT_RECEIVED·FILLED에서 해제.
- fixture 동결 값: F01 303→202→0, 가용 597→598→602. F02 취소 확정 전 202 유지 → 0, 가용 800. F04 505+505 > 900.
