# ADR-012 보호 승인 (구현은 M4, 이번 과제는 계약만)

- 승인·거절·철회·실행·취소·정책·중단·재개는 CLI `qh`로만 한다. HTTP는 GET과 CORS 사전 요청용 OPTIONS(204)만 두고 나머지 메서드는 405 `READ_ONLY_API`.
- OWNER 토큰은 `QH_OWNER_TOKEN_FILE`(0600)에서 읽고 sha256만 비교한다. 승인은 env·account·candidate content_hash·policy_version·action·qty·authority_generation에 결속하고 `valid_until`은 후보 만료를 넘지 못한다.
- 종료 코드: 0 OK · 2 입력 · 3 인증 · 4 규칙 거부 · 5 충돌 · 6 시스템 차단 · 1 내부.
