-- 0002_pg_adapter: PostgreSQL 어댑터(M4)가 포트를 구현하는 데 모자란 열·표를 더한다. 0001은 건드리지 않는다.
-- 되돌리기: 0002_pg_adapter.down.sql. 모든 변경은 빈 표에서도, 이미 행이 있는 표에서도 적용된다
-- (NOT NULL 열은 "기본값 또는 nullable로 추가 → 채우기 → 제약" 순서).

-- 1) rebalance_decision: 한 slot에 판단이 여럿일 수 있다(MANUAL 의도 여러 개, 결제 사건 뒤 BAND 재판단 — ADR-11 설계 변경 요청).
--    같은 slot·정책·trigger라도 결과 hash(content_hash)가 같으면 한 번만 남기고, 다르면 따로 남긴다.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'qh.rebalance_decision'::regclass AND contype = 'u';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE qh.rebalance_decision DROP CONSTRAINT %I', c);
  END IF;
END $$;
ALTER TABLE qh.rebalance_decision
  ADD CONSTRAINT rebalance_decision_slot_outcome_key
  UNIQUE (account_id, policy_version_id, slot_start, trigger_type, content_hash);

-- 2) account: 통화 목록과 통화별 현금 하한(포트 AccountRecord)
ALTER TABLE qh.account ADD COLUMN currencies text[] NOT NULL DEFAULT '{}';
ALTER TABLE qh.account ADD COLUMN cash_floor jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 3) ledger_event: 계좌별 연속 번호(account_seq). 응답의 seq·페이지 cursor·대사의 ledger_seq는 이 번호다(memory와 같다).
--    ledger_event는 UPDATE를 거부하므로 채우는 동안만 트리거를 끈다(같은 트랜잭션 안에서).
ALTER TABLE qh.ledger_event ADD COLUMN account_seq bigint;
ALTER TABLE qh.ledger_event DISABLE TRIGGER ledger_event_immutable;
UPDATE qh.ledger_event e SET account_seq = r.n
  FROM (SELECT seq, row_number() OVER (PARTITION BY account_id ORDER BY seq) AS n FROM qh.ledger_event) r
 WHERE e.seq = r.seq;
ALTER TABLE qh.ledger_event ENABLE TRIGGER ledger_event_immutable;
ALTER TABLE qh.ledger_event ALTER COLUMN account_seq SET NOT NULL;
ALTER TABLE qh.ledger_event ADD CONSTRAINT ledger_event_account_seq_key UNIQUE (account_id, account_seq);

-- 4) price_observation: 조회 실패·결과 없음은 경제 시점이 없다. 쓴 순서(obs_seq)가 "최신"이다.
ALTER TABLE qh.price_observation ALTER COLUMN as_of DROP NOT NULL;
ALTER TABLE qh.price_observation ADD COLUMN obs_seq bigserial;
CREATE INDEX price_observation_written ON qh.price_observation (instrument_id, obs_seq DESC);

-- 5) order_candidate: 매수 예약 금액(수량 × 상한 가격 + 수수료 상한). 매도는 NULL.
ALTER TABLE qh.order_candidate ADD COLUMN reservation_amount numeric(38,10) CHECK (reservation_amount >= 0);

-- 6) reconciliation: 쓴 순서와 항목 순서
ALTER TABLE qh.reconciliation ADD COLUMN seq bigserial;
CREATE INDEX reconciliation_written ON qh.reconciliation (account_id, seq DESC);
ALTER TABLE qh.reconciliation_item ADD COLUMN item_no integer NOT NULL DEFAULT 0;

-- 6-1) 포트는 "넣은 순서"로 돌려준다(memory와 같다). 순서를 담는 열(seq)을 더한다. 빈 표든 아니든 bigserial이 기존 행에도 번호를 준다.
ALTER TABLE qh.account ADD COLUMN seq bigserial;
ALTER TABLE qh.order_candidate ADD COLUMN seq bigserial;
ALTER TABLE qh.approval ADD COLUMN seq bigserial;
ALTER TABLE qh.rebalance_decision ADD COLUMN seq bigserial;

-- 7) 합성 브로커가 알려 준 계좌 관측(대사의 입력)과 브로커 호출 기록. 둘 다 append-only.
CREATE TABLE qh.broker_observation (
  observation_seq bigserial PRIMARY KEY,
  account_id      text NOT NULL REFERENCES qh.account,
  query_status    text NOT NULL CHECK (query_status IN ('COMPLETE','PARTIAL','FAILED')),
  observed_at     timestamptz NOT NULL,
  cash            jsonb NOT NULL,        -- {"USD":{"settled":"1000.00","unsettled":"0.00"}}
  positions       jsonb NOT NULL,        -- {"SYN-US-A":"3"}
  snapshot_hash   text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX broker_observation_latest ON qh.broker_observation (account_id, observation_seq DESC);

CREATE TABLE qh.broker_call_log (
  call_id         bigserial PRIMARY KEY,
  op              text NOT NULL CHECK (op IN ('SUBMIT','QUERY','CANCEL','SNAPSHOT','FILLS')),
  account_id      text REFERENCES qh.account,
  client_order_id text,
  request_hash    text,
  outcome         text NOT NULL CHECK (outcome IN ('OK','REJECTED','TIMEOUT','LOST_RESPONSE','ERROR')),
  error_code      text,
  started_at      timestamptz NOT NULL,
  finished_at     timestamptz
);
CREATE INDEX broker_call_log_order ON qh.broker_call_log (client_order_id);

CREATE TRIGGER broker_observation_immutable BEFORE UPDATE OR DELETE ON qh.broker_observation
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER broker_call_log_immutable BEFORE UPDATE OR DELETE ON qh.broker_call_log
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
