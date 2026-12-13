# ADR-002 모듈러 모놀리스와 의존 방향

- 결정: `api/src/{domain,app,infra,http,cli}`. domain(순수 계산·규칙) ← app(유스케이스·포트) ← infra(pg·합성 브로커·시계)/http(GET)/cli(qh). 역방향 import는 금지한다.
- 이번 과제의 강제 수단(AC-34): ① ESLint `no-restricted-imports`가 domain에서 바깥 계층·`pg`·`fastify`·`node:crypto` 외 `node:*`를 막는다. ② `test/architecture.test.ts`가 `src/domain` 전체를 읽어 상대 경로가 domain 밖으로 나가거나 허용 목록 밖 모듈을 import하면 실패한다. 검사기 자체도 위반 샘플로 시험한다.
- 이름 메모: 과제 지시의 `adapters`와 이 ADR의 `infra`는 같은 계층이다. 두 이름을 모두 막는다.
- egress(AC-33): `src/adapters/broker/` 또는 `src/infra/broker/`(합성 브로커 어댑터) 밖에서 `node:http(s)`·`net`·`child_process` 등과 `fetch`·`WebSocket`을 쓰면 시험이 실패한다. DB(pg)는 합성 DB이므로 egress가 아니다.
- 이유: ARC-01 경계를 시험 가능한 규칙으로 고정한다. 기획서 3장은 MSA·K8s를 요구하지 않는다.
