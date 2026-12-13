# ADR-013 실행 트랜잭션과 단일 egress (구현은 M4, 이번 과제는 정적 검사만)

- 실행 직전 재검사 순서: 세션 ACTIVE → 최신 대사 READY → 승인 유효 → 후보 미만료 → 정책 활성 → 종목 SUPPORTED → 정규장 → 시세 READY → 위험 한도 → 가용금. TX1(`pg_advisory_xact_lock(계좌)` + 조건부 UPDATE)에서 승인 CONSUMED·예약·intent·attempt·outbox·audit를 한 번에 커밋하고, 트랜잭션 밖에서 합성 브로커 제출을 1회 호출한 뒤 TX2에서 결과를 기록한다. 의도당 attempt는 1개(DB UNIQUE)라 재전송이 구조적으로 불가능하다. UNKNOWN이면 예약을 유지하고 조회로만 푼다.
- 이번 과제: 합성 브로커 어댑터 밖의 네트워크 호출이 없음을 정적 검사로 보장한다(AC-33, ADR-002).
