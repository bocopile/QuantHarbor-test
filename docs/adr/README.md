# 설계 결정(ADR) 색인

범위: QuantHarbor-test CORE(M0~M4) + 읽기 화면 UI-01·03·04·08. SYNTHETIC 전용.

- 원본 표: `api/docs/adr.md`(ADR-01~21). 이 폴더는 그중 M0·M1(기본형·Decimal·hash·종목·달력) 과제가 읽고 구현하는 ADR-001~013을 파일 하나씩으로 풀어 쓴 것이다. 번호는 표의 ADR-01~13과 같다(ADR-001 = 표의 ADR-01).
- ADR-014 이후(합성 브로커·상태 머신·대사·세션·읽기 API·시험 관문·배포·미리보기 토큰)는 해당 구현 과제가 이 폴더에 파일로 옮긴다. 그전까지는 `api/docs/adr.md`가 정본이다.
- 기획서의 결정 번호 D-xx와 이 폴더의 ADR 번호는 별개다. D-xx 원문은 이번 입력에 없어 표의 ADR을 기준으로 삼았다.

| ADR | 제목 | 이번 과제에서 구현한 곳 |
|---|---|---|
| [ADR-001](ADR-001-stack.md) | 스택 | `api/package.json`, `tsconfig.json`, `eslint.config.js`, `vitest.config.ts` |
| [ADR-002](ADR-002-modular-monolith.md) | 모듈러 모놀리스와 의존 방향 | `api/src/domain`, `test/architecture.test.ts` |
| [ADR-003](ADR-003-decimal.md) | Decimal 값 객체 | `api/src/domain/decimal.ts` |
| [ADR-004](ADR-004-canonical-hash.md) | canonical JSON·hash | `api/src/domain/canonical.ts` |
| [ADR-005](ADR-005-storage-migrations.md) | 저장소와 마이그레이션 | `api/migrations/`, `api/scripts/migrate.mjs` |
| [ADR-006](ADR-006-time-calendar.md) | 시간·달력·설정 | `api/src/domain/clock.ts`, `calendar.ts` |
| [ADR-007](ADR-007-ledger.md) | 원장 모델 | (M2) fixture만 동결 |
| [ADR-008](ADR-008-available-cash.md) | 가용금·예약 | (M2/M4) fixture만 동결 |
| [ADR-009](ADR-009-policy.md) | 정책 v1 | (M3) F05·PF-F06 fixture만 동결 |
| [ADR-010](ADR-010-rebalance-band.md) | 리밸런싱(BAND 단일) | (M3) PF-F04 fixture만 동결 |
| [ADR-011](ADR-011-candidate.md) | 후보 ID와 불변성 | (M3) 후보 만료 계산만 |
| [ADR-012](ADR-012-protected-approval.md) | 보호 승인 | `api/src/cli/qh.ts`, `app/approval-service.ts` (api-m4-approval-execution에서 구현) |
| [ADR-013](ADR-013-execution-tx.md) | 실행 트랜잭션과 단일 egress | `app/guard.ts`, `execute.ts`, `adapters/broker/synthetic.ts` (구현됨) |
| [ADR-014](ADR-014-broker-state-and-oms-ports.md) | 합성 브로커 상태 문서와 OMS 포트 | `app/oms-ports.ts`, `adapters/{memory,pg}/oms.ts`, `migrations/0003_oms_broker` |
