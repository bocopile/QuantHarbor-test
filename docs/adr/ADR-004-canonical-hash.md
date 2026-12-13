# ADR-004 canonical JSON·hash

- 결정: 키는 UTF-16 코드 단위 순으로 정렬하고 공백이 없다. Decimal·Money·Price·FxRate는 뒤 0을 뗀 정규화 문자열로 쓰고 Quantity는 정수 문자열로 쓴다. JSON number는 안전 정수만 허용한다. undefined·float·bigint·Date·클래스 인스턴스는 `CANONICAL_UNSUPPORTED_VALUE`로 거부한다. 해시는 SHA-256 소문자 hex(`node:crypto`).
- 비경제 메타: `request_id`·`recorded_at`·`correlation_id`는 `economicHash`가 어느 깊이에서든 뺀다. 같은 경제 입력이면 키 순서·메타와 무관하게 같은 hash다.
- 이유: AC-3(키 순서만 바꿔도 같은 SHA-256), NFR-02 재현성.
- 계약 참고 요청: `CANONICAL_UNSUPPORTED_VALUE`는 `api-contract.yaml` x-reason-codes에 아직 없다. HTTP 응답에 나갈 일이 생기면 계약 다음 버전에 추가를 요청한다.
