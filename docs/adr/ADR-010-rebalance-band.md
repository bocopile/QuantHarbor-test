# ADR-010 리밸런싱(BAND 단일) (구현은 M3, 이번 과제는 fixture 동결)

- CORE는 mode=BAND만 지원한다(정기·혼합은 기획 답 3에 따라 M6, `POLICY_TRIGGER_MODE_UNSUPPORTED`).
- 이탈은 `|actual−target| > band`. 정확히 같으면 `REBALANCE_WITHIN_BAND` → NONE. 편도 turnover = 0.5×Σ|target−actual|(현금 포함). 상한을 넘으면 정책의 `turnover_cap_action`(BLOCK|NO_TRADE)대로 BLOCKED 또는 NONE, 이유 `REBALANCE_TURNOVER_CAP_EXCEEDED`.
- fixture 동결: PF-F04 목표 60/40, 실제 66/34, 밴드 0.05, turnover 0.06, 상한 0.10 → 후보, 0.05 → 정책 action, 경계 65/35 → NONE. PF-F03 9주 909 > 900 → BLOCKED, 최대 8주 808·잔여 192·가용 92(자동 축소 없음).
