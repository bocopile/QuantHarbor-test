# ADR-005 저장소와 마이그레이션

- 결정: 포트 하나에 구현 둘 — InMemory(M1~M3 단위 시험)와 Pg(M4). 마이그레이션은 순수 SQL(`api/migrations/NNNN_name.{up,down}.sql`)과 자체 실행기 `api/scripts/migrate.mjs up|down`이다. 추적 테이블은 `public.qh_schema_migrations`.
- package.json: `agentcrew.migrations = { up: "node scripts/migrate.mjs up", down: "node scripts/migrate.mjs down" }`. `down`은 적용된 마이그레이션을 역순으로 전부 되돌린다(`qh`·`synbroker` schema 삭제, 합성 리허설 DB 전용).
- DATABASE_URL이 없으면 `BLOCKED: DATABASE_URL 없음`을 출력하고 exit 1이다.
- 현황: 이 환경에는 PostgreSQL이 없어 실행기를 실제 DB에서 돌려 보지 못했다(up→down→up 미확인). M4 관문에서 확인한다.
- 이유: M1~M3 메모리 허용, M4 실제 PostgreSQL. 새 마이그레이션 의존성 없이 up→down→up 리허설이 가능하다.
