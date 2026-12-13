# ADR-009 정책 v1과 버전 (구현은 M3, 이번 과제는 fixture 동결)

- 정책 내용은 계약 `PolicyContent`(모르는 필드 금지). 정적 검증 실패: `POLICY_WEIGHT_SUM_INVALID`, `POLICY_REQUIRED_FIELD_MISSING`, `POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE`, `POLICY_BOUNDS_CONTRADICTION`, `POLICY_TRIGGER_MODE_UNSUPPORTED`. 상태 검증 실패(현금 하한이 총현금 초과): `POLICY_CASH_FLOOR_EXCEEDS_CASH`.
- 버전은 불변. 적용하면 활성 후보·미소비 승인은 INVALIDATED, 접수 주문·예약은 그대로.
- fixture 동결: F05 유효 정책과 무효 변형 3종(합 1.10, 필수 누락, 하한 2,000 > 현금), PF-F06(최소 비중 합 1.5 > 1). F05 정책의 objective·universe·max_order_amount·유효 기간은 기획서에 값이 없어 fixture에 `ASSUMED`로 표시했다.
