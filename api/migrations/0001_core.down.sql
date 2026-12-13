-- 0001_core 되돌리기: CORE 스키마 전체 제거.
-- 합성(SYNTHETIC) 리허설 DB 전용. 운영 데이터가 있는 DB에서 실행하지 않는다(FR-24/31: 운영 DB 덮어쓰기·무단 삭제 금지).
-- 실행: node scripts/migrate.mjs down  → 이 파일 실행 후 public.qh_schema_migrations에서 '0001_core' 행 삭제.
-- 다시 적용: node scripts/migrate.mjs up (0001_core.up.sql이 빈 상태에서 그대로 재생성)

DROP SCHEMA IF EXISTS synbroker CASCADE;
DROP SCHEMA IF EXISTS qh CASCADE;
