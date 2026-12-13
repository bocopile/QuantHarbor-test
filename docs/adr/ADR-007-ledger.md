# ADR-007 원장 모델 (구현은 M2/M4, 이번 과제는 fixture 동결)

- 지원 사건: BASELINE_CASH, BASELINE_POSITION, DEPOSIT, WITHDRAWAL, TRADE, FEE, SETTLEMENT. 그 밖(tax·dividend·split·fx·정정)은 `LEDGER_EVENT_TYPE_UNSUPPORTED`.
- 현금 버킷은 settled와 unsettled. 매수 체결은 settled에서 바로 차감, 매도대금은 unsettled에 두었다가 SETTLEMENT 사건(체결 다음 합성 거래일 개장)에서 settled로 옮긴다. 원가는 수수료 포함 이동평균. F01 장부원가 298 = (99+1)+(196+2).
- 멱등: (account_id, event_id) + payload_hash. 같은 hash는 효과 0, 다르면 `LEDGER_EVENT_CONFLICT`. UPDATE·DELETE·TRUNCATE는 DB 트리거가 거부한다.
- 이번 과제: F01·PF-F05 값을 `api/fixtures/core-v1.json`에 동결하고 센트 정수 oracle로 대조한다.
