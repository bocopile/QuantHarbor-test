# ADR-011 후보 ID와 불변성 (구현은 M3, 이번 과제는 만료 계산만)

- `candidate_id = "CND-" + sha256(canonical{account_id, policy_version_id, slot_start, intent_key})[0:24]`. 같은 slot·정책·의도 재실행은 같은 ID(INSERT … ON CONFLICT DO NOTHING).
- `expires_at = min(created_at + 15분, 그날 정규장 close)`. 정규장 밖에서는 후보를 만들 수 없다. 이번 과제에서 `MarketCalendar.candidateExpiresAt`로 구현했고 승인 `valid_until`은 이 값을 넘지 못한다는 규칙(기획 답 2)은 fixture `approval.valid_until_cap`에 적었다.
- 수동 9주 매수는 `INSUFFICIENT_AVAILABLE_CASH`로 BLOCKED이고 detail에 max_affordable_qty=8만 적는다.
