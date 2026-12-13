# ADR-006 시간·달력·설정

- 정규장 경계: **개장 포함·종료 제외** `[open, close)`. 개장 정각은 허용, 종료 정각은 불허. 조기종료일은 조기종료 시각이 종료다.
- 가상 시계: 앞으로만 간다(`set`이 과거면 거부). 시험은 시스템 시각을 읽지 않는다. 운영에서는 DB `qh.clock_state`로 CLI 호출끼리 공유한다.
- 설정 키 분리(AC-5): `quote_freshness_seconds=60`(시세가 경과 ≤ 한도면 신선, 미래 시각 시세는 신선하지 않음), `analysis_slot_minutes=15`(UTC epoch 15분 정렬, 60의 약수), `candidate_ttl_minutes=15`. 신선도 값을 바꿔도 slot은 변하지 않고 그 반대도 같다.
- 달력 `calendar-core-v1`(합성, 실제 거래소 달력 아님): fixture 문서 참고. 이유 코드는 계약을 따른다: 개장 전·종료 이후·주말은 `MARKET_CLOSED_OUTSIDE_SESSION`, 합성 휴장은 `MARKET_HOLIDAY`, 조기종료 이후는 `MARKET_CLOSED_EARLY_CLOSE`, 달력 범위 밖은 `CALENDAR_DATE_UNSUPPORTED`(fail-closed).
- 시간대: UTC↔현지 변환은 `Intl` 시간대 데이터로 하고, 서머타임 공백·겹침의 현지 시각은 거부한다.
- 결제·후보 만료(기획 답, 자동 채택 제안 값): 결제 = 체결 현지 날짜의 다음 합성 거래일 개장 시각, 후보 만료 = min(생성+15분, 그날 정규장 종료).
- 이유: FR-05/11. 신선도·slot·만료를 서로 다른 값으로 둔다.
