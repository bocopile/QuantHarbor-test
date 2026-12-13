-- 0002_pg_adapter 되돌리기(역순). 합성 리허설 DB 전용.
-- 6) 이후에 한 slot에 판단이 둘 이상 쌓였으면 옛 UNIQUE를 다시 걸 수 없다 — 그 경우 이 되돌리기는 오류로 멈춘다(데이터를 지우지 않는다).

DROP TABLE qh.broker_call_log;
DROP TABLE qh.broker_observation;

ALTER TABLE qh.rebalance_decision DROP COLUMN seq;
ALTER TABLE qh.approval DROP COLUMN seq;
ALTER TABLE qh.order_candidate DROP COLUMN seq;
ALTER TABLE qh.account DROP COLUMN seq;

ALTER TABLE qh.reconciliation_item DROP COLUMN item_no;
DROP INDEX qh.reconciliation_written;
ALTER TABLE qh.reconciliation DROP COLUMN seq;

ALTER TABLE qh.order_candidate DROP COLUMN reservation_amount;

DROP INDEX qh.price_observation_written;
ALTER TABLE qh.price_observation DROP COLUMN obs_seq;
-- as_of를 NOT NULL로 되돌린다. 비어 있는 as_of가 있으면 여기서 멈춘다.
ALTER TABLE qh.price_observation ALTER COLUMN as_of SET NOT NULL;

ALTER TABLE qh.ledger_event DROP CONSTRAINT ledger_event_account_seq_key;
ALTER TABLE qh.ledger_event DROP COLUMN account_seq;

ALTER TABLE qh.account DROP COLUMN cash_floor;
ALTER TABLE qh.account DROP COLUMN currencies;

ALTER TABLE qh.rebalance_decision DROP CONSTRAINT rebalance_decision_slot_outcome_key;
ALTER TABLE qh.rebalance_decision
  ADD CONSTRAINT rebalance_decision_account_id_policy_version_id_slot_start_trigger_type_key
  UNIQUE (account_id, policy_version_id, slot_start, trigger_type);
