-- QuantHarbor-test CORE (M0~M4) 금융 정본 스키마
-- 적용: node scripts/migrate.mjs up   (DATABASE_URL 사용, 추적 테이블 public.qh_schema_migrations는 실행기가 관리)
-- 되돌리기: 0001_core.down.sql  (두 schema를 통째로 지운다 — 합성 데이터 전용 환경에서만 허용)
-- 금액·가격·환율은 numeric(38,10) (pg 드라이버는 문자열로 돌려줌 → Decimal 값 객체로 파싱), 수량은 bigint 정수 lot.

CREATE SCHEMA qh;
CREATE SCHEMA synbroker;

-- ---------------------------------------------------------------- 공통 가드
-- append-only 테이블: UPDATE·DELETE·TRUNCATE 전부 거부
CREATE FUNCTION qh.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'LEDGER_IMMUTABLE: % on %.% is not allowed', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END $$;

-- 부분 불변 테이블: TG_ARGV에 적은 열(상태 열)만 UPDATE 허용, DELETE 거부
CREATE FUNCTION qh.guard_immutable_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE: DELETE on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(OLD) - TG_ARGV) IS DISTINCT FROM (to_jsonb(NEW) - TG_ARGV) THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE: immutable column changed on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- 설정·시계·운영 세션
CREATE TABLE qh.setting (
  key        text PRIMARY KEY,           -- quote_freshness_seconds / analysis_slot_minutes / candidate_ttl_minutes ...
  value      text NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE qh.clock_state (
  environment text PRIMARY KEY CHECK (environment = 'SYNTHETIC'),
  now_at      timestamptz NOT NULL,      -- 가상 시계 (CLI 호출 사이에 공유)
  updated_at  timestamptz NOT NULL
);

CREATE TABLE qh.operational_session (
  environment text PRIMARY KEY CHECK (environment = 'SYNTHETIC'),
  status      text NOT NULL CHECK (status IN ('STOPPED','ACTIVE','RECOVERY_REQUIRED','RECONCILING','READY_TO_RESUME')),
  reason_code text,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL
);

-- ---------------------------------------------------------------- 주체·계좌
CREATE TABLE qh.principal (
  principal_id         text PRIMARY KEY,
  role                 text NOT NULL CHECK (role IN ('OWNER','VIEWER')),
  token_sha256         text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),  -- 원문 토큰은 저장하지 않음
  authority_generation integer NOT NULL CHECK (authority_generation >= 1),
  created_at           timestamptz NOT NULL,
  revoked_at           timestamptz
);

CREATE TABLE qh.account (
  account_id           text PRIMARY KEY,
  environment          text NOT NULL CHECK (environment = 'SYNTHETIC'),
  display_name         text NOT NULL,
  owner_principal_id   text NOT NULL REFERENCES qh.principal,
  authority_generation integer NOT NULL CHECK (authority_generation >= 1),  -- 현재 권한 세대
  created_at           timestamptz NOT NULL,
  archived_at          timestamptz
);

CREATE TABLE qh.principal_account (
  principal_id text NOT NULL REFERENCES qh.principal,
  account_id   text NOT NULL REFERENCES qh.account,
  PRIMARY KEY (principal_id, account_id)
);

-- ---------------------------------------------------------------- 종목·달력·시세·FX
CREATE TABLE qh.instrument (
  instrument_id  text PRIMARY KEY,
  market         text NOT NULL CHECK (market IN ('US','KR','UNKNOWN')),
  exchange       text NOT NULL,
  currency       text CHECK (currency IN ('USD','KRW')),
  product_type   text NOT NULL CHECK (product_type IN ('STOCK','ETF','LEVERAGED_ETF','UNKNOWN')),
  support_status text NOT NULL CHECK (support_status IN ('SUPPORTED','EXCLUDED','UNKNOWN')),
  status_reason  text,
  lot_size       bigint NOT NULL CHECK (lot_size >= 1),
  CHECK (support_status <> 'SUPPORTED'
         OR (currency IS NOT NULL AND market <> 'UNKNOWN' AND product_type IN ('STOCK','ETF')))
);

CREATE TABLE qh.market_session (
  market           text NOT NULL CHECK (market IN ('US','KR')),
  trading_date     date NOT NULL,
  session_type     text NOT NULL CHECK (session_type IN ('REGULAR','EARLY_CLOSE','HOLIDAY')),
  time_zone        text NOT NULL,
  open_at          timestamptz,
  close_at         timestamptz,
  calendar_version text NOT NULL,
  PRIMARY KEY (market, trading_date),
  CHECK ((session_type = 'HOLIDAY' AND open_at IS NULL AND close_at IS NULL)
         OR (session_type <> 'HOLIDAY' AND open_at < close_at))
);

CREATE TABLE qh.quote_batch (
  batch_id      text PRIMARY KEY,
  source_id     text NOT NULL,
  requested     jsonb NOT NULL,            -- 요청한 instrument_id 배열
  query_status  text NOT NULL CHECK (query_status IN ('COMPLETE','PARTIAL','FAILED','EMPTY')),
  received_at   timestamptz NOT NULL,
  payload_hash  text NOT NULL
);

CREATE TABLE qh.price_observation (
  observation_id text PRIMARY KEY,
  batch_id       text NOT NULL REFERENCES qh.quote_batch,
  instrument_id  text NOT NULL REFERENCES qh.instrument,
  source_id      text NOT NULL,
  revision       integer NOT NULL CHECK (revision >= 0),
  price          numeric(38,10) CHECK (price >= 0),          -- 0은 ZERO 상태로 표시, 거래 불가
  currency       text CHECK (currency IN ('USD','KRW')),
  as_of          timestamptz NOT NULL,                       -- 경제 시점
  received_at    timestamptz NOT NULL,                       -- 수집 시각
  completeness   text NOT NULL CHECK (completeness IN ('COMPLETE','PARTIAL','FAILED')),
  rights_status  text NOT NULL CHECK (rights_status = 'SYNTHETIC'),
  payload_hash   text NOT NULL,
  UNIQUE (source_id, instrument_id, as_of, revision),
  CHECK (completeness <> 'COMPLETE' OR (price IS NOT NULL AND currency IS NOT NULL))
);
CREATE INDEX price_observation_latest ON qh.price_observation (instrument_id, as_of DESC, revision DESC);

CREATE TABLE qh.fx_observation (
  observation_id text PRIMARY KEY,
  base_currency  text NOT NULL CHECK (base_currency IN ('USD','KRW')),
  quote_currency text NOT NULL CHECK (quote_currency IN ('USD','KRW')),
  rate           numeric(38,10) NOT NULL CHECK (rate > 0),
  as_of          timestamptz NOT NULL,
  source_id      text NOT NULL,
  verification   text NOT NULL CHECK (verification IN ('VERIFIED','UNVERIFIED')),
  CHECK (base_currency <> quote_currency)
);

-- ---------------------------------------------------------------- 입력 기록 · 원장
CREATE TABLE qh.ingest_record (
  ingest_seq   bigserial PRIMARY KEY,
  account_id   text NOT NULL REFERENCES qh.account,
  kind         text NOT NULL CHECK (kind IN ('ACCOUNT_IMPORT','CASHFLOW_OBSERVATION','LEDGER_EVENT')),
  external_id  text NOT NULL,
  payload      jsonb NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  outcome      text NOT NULL CHECK (outcome IN ('ACCEPTED','DUPLICATE','CONFLICT','REJECTED')),
  reason_code  text,
  received_at  timestamptz NOT NULL
);

CREATE TABLE qh.ledger_event (
  seq                  bigserial PRIMARY KEY,
  event_id             text NOT NULL,
  account_id           text NOT NULL REFERENCES qh.account,
  environment          text NOT NULL CHECK (environment = 'SYNTHETIC'),
  event_type           text NOT NULL CHECK (event_type IN
                         ('BASELINE_CASH','BASELINE_POSITION','DEPOSIT','WITHDRAWAL','TRADE','FEE','SETTLEMENT')),
  currency             text NOT NULL CHECK (currency IN ('USD','KRW')),
  settled_cash_delta   numeric(38,10) NOT NULL,
  unsettled_cash_delta numeric(38,10) NOT NULL,
  instrument_id        text REFERENCES qh.instrument,
  quantity_delta       bigint NOT NULL,
  cost_delta           numeric(38,10),
  cost_status          text NOT NULL CHECK (cost_status IN ('KNOWN','UNKNOWN','NOT_APPLICABLE')),
  settle_at            timestamptz,                              -- 매도 TRADE의 결제 예정 시각
  economic_at          timestamptz NOT NULL,
  recorded_at          timestamptz NOT NULL,
  source_ref           text NOT NULL,
  parent_ref           text,                                     -- fill_id / intent_id / ingest external_id
  payload              jsonb NOT NULL,
  payload_hash         text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  schema_version       integer NOT NULL,
  UNIQUE (account_id, event_id),
  CHECK ((cost_status = 'KNOWN') = (cost_delta IS NOT NULL)),
  CHECK (event_type NOT IN ('TRADE','BASELINE_POSITION') OR instrument_id IS NOT NULL)
);
CREATE INDEX ledger_event_account_seq ON qh.ledger_event (account_id, seq);

-- ---------------------------------------------------------------- 정책
CREATE TABLE qh.policy (
  policy_id         text PRIMARY KEY,
  account_id        text NOT NULL REFERENCES qh.account,
  sleeve_currency   text NOT NULL CHECK (sleeve_currency IN ('USD','KRW')),
  active_version_id text,                                        -- 포인터만 갱신 가능, 버전 내용은 불변
  created_at        timestamptz NOT NULL,
  UNIQUE (account_id, sleeve_currency)
);

CREATE TABLE qh.policy_version (
  policy_version_id     text PRIMARY KEY,
  policy_id             text NOT NULL REFERENCES qh.policy,
  version               integer NOT NULL CHECK (version >= 1),
  content               jsonb NOT NULL,
  content_hash          text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  supersedes_version_id text REFERENCES qh.policy_version,
  created_by            text NOT NULL,
  created_at            timestamptz NOT NULL,
  UNIQUE (policy_id, version)
);
ALTER TABLE qh.policy ADD CONSTRAINT policy_active_version_fk
  FOREIGN KEY (active_version_id) REFERENCES qh.policy_version DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE qh.policy_change (
  change_id       text PRIMARY KEY,
  policy_id       text NOT NULL REFERENCES qh.policy,
  from_version_id text REFERENCES qh.policy_version,
  to_version_id   text NOT NULL REFERENCES qh.policy_version,
  impact          jsonb NOT NULL,          -- 적용 전 보여 준 영향(활성 후보·승인·접수 주문·예약)
  impact_hash     text NOT NULL,
  applied_by      text NOT NULL,
  applied_at      timestamptz NOT NULL
);

-- ---------------------------------------------------------------- 판단·후보·승인
CREATE TABLE qh.rebalance_decision (
  decision_id       text PRIMARY KEY,
  account_id        text NOT NULL REFERENCES qh.account,
  policy_version_id text NOT NULL REFERENCES qh.policy_version,
  slot_start        timestamptz NOT NULL,
  trigger_type      text NOT NULL CHECK (trigger_type IN ('BAND','MANUAL')),
  result            text NOT NULL CHECK (result IN ('NONE','CANDIDATE','BLOCKED')),
  reasons           jsonb NOT NULL,
  snapshot          jsonb NOT NULL,       -- actual/target/deviation/turnover/available/required, 시세·원장 버전
  content_hash      text NOT NULL,
  created_at        timestamptz NOT NULL,
  UNIQUE (account_id, policy_version_id, slot_start, trigger_type)
);

CREATE TABLE qh.order_candidate (
  candidate_id         text PRIMARY KEY,   -- sha256(account|policy_version|slot_start|intent_key) 앞부분
  decision_id          text NOT NULL REFERENCES qh.rebalance_decision,
  account_id           text NOT NULL REFERENCES qh.account,
  environment          text NOT NULL CHECK (environment = 'SYNTHETIC'),
  instrument_id        text NOT NULL REFERENCES qh.instrument,
  side                 text NOT NULL CHECK (side IN ('BUY','SELL')),
  quantity             bigint NOT NULL CHECK (quantity > 0),
  limit_price          numeric(38,10) NOT NULL CHECK (limit_price > 0),
  fee_cap              numeric(38,10) NOT NULL CHECK (fee_cap >= 0),
  currency             text NOT NULL CHECK (currency IN ('USD','KRW')),
  policy_version_id    text NOT NULL REFERENCES qh.policy_version,
  policy_hash          text NOT NULL,
  market_snapshot_hash text NOT NULL,
  ledger_seq           bigint NOT NULL,
  rationale            jsonb NOT NULL,
  intent_key           text NOT NULL,
  slot_start           timestamptz NOT NULL,
  content_hash         text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_at           timestamptz NOT NULL,
  expires_at           timestamptz NOT NULL CHECK (expires_at > created_at),
  status               text NOT NULL CHECK (status IN ('ACTIVE','EXPIRED','INVALIDATED','DENIED','CONSUMED')),
  status_reason        text,
  status_at            timestamptz NOT NULL,
  UNIQUE (account_id, policy_version_id, slot_start, intent_key)
);

CREATE TABLE qh.approval (
  approval_id          text PRIMARY KEY,
  candidate_id         text NOT NULL REFERENCES qh.order_candidate,
  account_id           text NOT NULL REFERENCES qh.account,
  environment          text NOT NULL CHECK (environment = 'SYNTHETIC'),
  principal_id         text NOT NULL REFERENCES qh.principal,
  authority_generation integer NOT NULL,
  candidate_hash       text NOT NULL,
  policy_version_id    text NOT NULL REFERENCES qh.policy_version,
  action               text NOT NULL CHECK (action IN ('BUY','SELL')),
  quantity             bigint NOT NULL CHECK (quantity > 0),
  decision             text NOT NULL CHECK (decision IN ('APPROVE','DENY')),
  valid_until          timestamptz,
  status               text NOT NULL CHECK (status IN ('APPROVED','DENIED','REVOKED','EXPIRED','INVALIDATED','CONSUMED')),
  status_reason        text,
  decided_at           timestamptz NOT NULL,
  status_at            timestamptz NOT NULL,
  CHECK ((decision = 'APPROVE') = (valid_until IS NOT NULL))
);
CREATE UNIQUE INDEX approval_one_live_per_candidate
  ON qh.approval (candidate_id) WHERE status IN ('APPROVED','CONSUMED');

-- ---------------------------------------------------------------- 실행(OMS)
CREATE TABLE qh.order_intent (
  intent_id       text PRIMARY KEY,
  client_order_id text NOT NULL UNIQUE,     -- 합성 브로커 멱등 키 (= intent_id)
  approval_id     text NOT NULL UNIQUE REFERENCES qh.approval,
  candidate_id    text NOT NULL UNIQUE REFERENCES qh.order_candidate,
  account_id      text NOT NULL REFERENCES qh.account,
  instrument_id   text NOT NULL REFERENCES qh.instrument,
  side            text NOT NULL CHECK (side IN ('BUY','SELL')),
  quantity        bigint NOT NULL CHECK (quantity > 0),
  limit_price     numeric(38,10) NOT NULL,
  fee_cap         numeric(38,10) NOT NULL,
  currency        text NOT NULL,
  status          text NOT NULL CHECK (status IN ('RESERVED','SUBMITTING','UNKNOWN','ACCEPTED','PARTIALLY_FILLED',
                                                  'FILLED','CANCEL_PENDING','CANCELED','REJECTED','NOT_RECEIVED')),
  filled_qty      bigint NOT NULL CHECK (filled_qty >= 0),
  status_reason   text,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL,
  CHECK (filled_qty <= quantity)
);

CREATE TABLE qh.reservation (
  reservation_id   text PRIMARY KEY,
  intent_id        text NOT NULL UNIQUE REFERENCES qh.order_intent,
  account_id       text NOT NULL REFERENCES qh.account,
  kind             text NOT NULL CHECK (kind IN ('CASH','POSITION')),
  currency         text CHECK (currency IN ('USD','KRW')),
  amount_initial   numeric(38,10),
  amount_remaining numeric(38,10),
  instrument_id    text REFERENCES qh.instrument,
  qty_initial      bigint,
  qty_remaining    bigint,
  status           text NOT NULL CHECK (status IN ('ACTIVE','RELEASED')),
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  CHECK (kind <> 'CASH' OR (currency IS NOT NULL AND amount_remaining >= 0 AND amount_remaining <= amount_initial)),
  CHECK (kind <> 'POSITION' OR (instrument_id IS NOT NULL AND qty_remaining >= 0 AND qty_remaining <= qty_initial))
);

CREATE TABLE qh.reservation_event (
  seq            bigserial PRIMARY KEY,
  reservation_id text NOT NULL REFERENCES qh.reservation,
  event_kind     text NOT NULL CHECK (event_kind IN ('RESERVE','CONSUME_FILL','RELEASE')),
  amount_delta   numeric(38,10),
  qty_delta      bigint,
  ref_id         text NOT NULL,              -- intent_id / fill_id / cancel_id
  reason_code    text,
  at             timestamptz NOT NULL,
  UNIQUE (reservation_id, event_kind, ref_id)
);

CREATE TABLE qh.submission_attempt (
  attempt_id      text PRIMARY KEY,
  intent_id       text NOT NULL UNIQUE REFERENCES qh.order_intent,   -- 의도당 제출 1회 (재전송 구조적 금지)
  attempt_no      integer NOT NULL CHECK (attempt_no = 1),
  status          text NOT NULL CHECK (status IN ('PREPARED','SUBMITTING','ACCEPTED','REJECTED','UNKNOWN','NOT_RECEIVED')),
  broker_order_id text,
  error_code      text,
  prepared_at     timestamptz NOT NULL,
  sent_at         timestamptz,
  resolved_at     timestamptz
);

CREATE TABLE qh.broker_order (
  broker_order_id text PRIMARY KEY,
  intent_id       text NOT NULL UNIQUE REFERENCES qh.order_intent,
  broker_status   text NOT NULL,
  cum_filled_qty  bigint NOT NULL CHECK (cum_filled_qty >= 0),
  leaves_qty      bigint NOT NULL CHECK (leaves_qty >= 0),
  last_broker_seq bigint NOT NULL,
  observed_at     timestamptz NOT NULL
);

CREATE TABLE qh.fill (
  fill_id         text PRIMARY KEY,           -- 브로커 체결 ID (중복 반영 방지)
  broker_order_id text NOT NULL REFERENCES qh.broker_order,
  intent_id       text NOT NULL REFERENCES qh.order_intent,
  account_id      text NOT NULL REFERENCES qh.account,
  side            text NOT NULL CHECK (side IN ('BUY','SELL')),
  quantity        bigint NOT NULL CHECK (quantity > 0),
  price           numeric(38,10) NOT NULL CHECK (price > 0),
  fee             numeric(38,10) NOT NULL CHECK (fee >= 0),
  currency        text NOT NULL,
  broker_seq      bigint NOT NULL,
  filled_at       timestamptz NOT NULL,
  settle_at       timestamptz,
  payload_hash    text NOT NULL,
  applied_at      timestamptz NOT NULL
);

CREATE TABLE qh.cancel_request (
  cancel_id    text PRIMARY KEY,
  intent_id    text NOT NULL REFERENCES qh.order_intent,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL,
  status       text NOT NULL CHECK (status IN ('REQUESTED','CONFIRMED','REJECTED','UNKNOWN')),
  resolved_at  timestamptz
);
CREATE UNIQUE INDEX cancel_request_one_open ON qh.cancel_request (intent_id) WHERE status IN ('REQUESTED','UNKNOWN');

CREATE TABLE qh.outbox (
  outbox_id    text PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('SUBMIT_ORDER','CANCEL_ORDER','DELIVER_REPORT')),
  ref_id       text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL CHECK (status IN ('PENDING','DISPATCHED','DONE','UNKNOWN','FAILED')),
  created_at   timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL,
  UNIQUE (kind, ref_id)
);

-- ---------------------------------------------------------------- 대사·보고·감사
CREATE TABLE qh.reconciliation (
  recon_id             text PRIMARY KEY,
  account_id           text NOT NULL REFERENCES qh.account,
  ledger_seq           bigint NOT NULL,
  broker_snapshot_hash text,
  broker_query_status  text NOT NULL CHECK (broker_query_status IN ('COMPLETE','PARTIAL','FAILED')),
  status               text NOT NULL CHECK (status IN ('READY','PROVISIONAL','BLOCKED')),
  reasons              jsonb NOT NULL,
  run_at               timestamptz NOT NULL
);
CREATE INDEX reconciliation_latest ON qh.reconciliation (account_id, run_at DESC);

CREATE TABLE qh.reconciliation_item (
  recon_id     text NOT NULL REFERENCES qh.reconciliation,
  item_key     text NOT NULL,                 -- CASH:USD:SETTLED / POSITION:SYN-US-A / ORDER:<intent_id>
  ledger_value text,
  broker_value text,
  status       text NOT NULL CHECK (status IN ('MATCH','MISMATCH','UNKNOWN')),
  PRIMARY KEY (recon_id, item_key)
);

CREATE TABLE qh.report (
  report_id       text PRIMARY KEY,
  account_id      text NOT NULL REFERENCES qh.account,
  trading_date    date NOT NULL,
  finality        text NOT NULL CHECK (finality IN ('PROVISIONAL','FINAL')),
  recon_id        text REFERENCES qh.reconciliation,
  content         jsonb NOT NULL,
  content_hash    text NOT NULL,
  file_path       text,
  delivery_status text NOT NULL CHECK (delivery_status IN ('DELIVERED','FAILED','UNKNOWN')),
  created_at      timestamptz NOT NULL
);

CREATE TABLE qh.audit_event (
  seq         bigserial PRIMARY KEY,
  audit_id    text NOT NULL UNIQUE,
  occurred_at timestamptz NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('PRINCIPAL','SYSTEM','ANONYMOUS')),
  actor_id    text,
  action      text NOT NULL,                  -- approve / deny / revoke / execute / cancel / policy.apply / stop / resume ...
  account_id  text,
  target_type text NOT NULL,
  target_id   text,
  outcome     text NOT NULL CHECK (outcome IN ('ALLOWED','REJECTED','INFO')),
  reason_code text,
  details     jsonb NOT NULL                  -- 토큰·비밀값 금지 (마스킹 후 기록)
);
CREATE INDEX audit_event_account ON qh.audit_event (account_id, seq);

-- ---------------------------------------------------------------- 합성 브로커 (외부 측 상태; 제품은 BrokerPort로만 접근)
CREATE TABLE synbroker.sb_cash (
  account_id text NOT NULL,
  currency   text NOT NULL,
  settled    numeric(38,10) NOT NULL,
  unsettled  numeric(38,10) NOT NULL,
  PRIMARY KEY (account_id, currency)
);

CREATE TABLE synbroker.sb_position (
  account_id    text NOT NULL,
  instrument_id text NOT NULL,
  quantity      bigint NOT NULL,
  PRIMARY KEY (account_id, instrument_id)
);

CREATE TABLE synbroker.sb_order (
  client_order_id text PRIMARY KEY,           -- 같은 client_order_id 재수신 시 새 주문 생성 안 함
  broker_order_id text NOT NULL UNIQUE,
  account_id      text NOT NULL,
  instrument_id   text NOT NULL,
  side            text NOT NULL,
  quantity        bigint NOT NULL,
  limit_price     numeric(38,10) NOT NULL,
  status          text NOT NULL CHECK (status IN ('ACCEPTED','PARTIALLY_FILLED','FILLED','CANCEL_PENDING','CANCELED','REJECTED')),
  cum_filled_qty  bigint NOT NULL,
  seq             bigint NOT NULL,
  received_at     timestamptz NOT NULL
);

CREATE TABLE synbroker.sb_fill (
  fill_id         text PRIMARY KEY,
  broker_order_id text NOT NULL REFERENCES synbroker.sb_order (broker_order_id),
  quantity        bigint NOT NULL,
  price           numeric(38,10) NOT NULL,
  fee             numeric(38,10) NOT NULL,
  seq             bigint NOT NULL,
  filled_at       timestamptz NOT NULL
);

CREATE TABLE synbroker.sb_fault_plan (
  plan_id    text PRIMARY KEY,
  op         text NOT NULL CHECK (op IN ('SUBMIT','QUERY','CANCEL','SNAPSHOT','FILLS')),
  match_ref  text NOT NULL,                   -- client_order_id 또는 '*'
  fault      text NOT NULL CHECK (fault IN ('LOSE_RESPONSE','TIMEOUT','RATE_LIMIT','AUTH_ERROR','REJECT',
                                            'DUPLICATE_FILL','REORDER','PARTIAL_QUERY')),
  remaining  integer NOT NULL CHECK (remaining >= 0),
  created_at timestamptz NOT NULL
);

CREATE TABLE synbroker.sb_call_log (
  seq             bigserial PRIMARY KEY,
  op              text NOT NULL,
  client_order_id text,
  outcome         text NOT NULL,
  at              timestamptz NOT NULL
);

-- ---------------------------------------------------------------- 불변 트리거
CREATE TRIGGER ledger_event_immutable BEFORE UPDATE OR DELETE ON qh.ledger_event
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER ledger_event_no_truncate BEFORE TRUNCATE ON qh.ledger_event
  FOR EACH STATEMENT EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER ingest_record_immutable BEFORE UPDATE OR DELETE ON qh.ingest_record
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER policy_version_immutable BEFORE UPDATE OR DELETE ON qh.policy_version
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER policy_change_immutable BEFORE UPDATE OR DELETE ON qh.policy_change
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER rebalance_decision_immutable BEFORE UPDATE OR DELETE ON qh.rebalance_decision
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER reservation_event_immutable BEFORE UPDATE OR DELETE ON qh.reservation_event
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER fill_immutable BEFORE UPDATE OR DELETE ON qh.fill
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER audit_event_immutable BEFORE UPDATE OR DELETE ON qh.audit_event
  FOR EACH ROW EXECUTE FUNCTION qh.forbid_mutation();
CREATE TRIGGER audit_event_no_truncate BEFORE TRUNCATE ON qh.audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION qh.forbid_mutation();

CREATE TRIGGER order_candidate_guard BEFORE UPDATE OR DELETE ON qh.order_candidate
  FOR EACH ROW EXECUTE FUNCTION qh.guard_immutable_columns('status','status_reason','status_at');
CREATE TRIGGER approval_guard BEFORE UPDATE OR DELETE ON qh.approval
  FOR EACH ROW EXECUTE FUNCTION qh.guard_immutable_columns('status','status_reason','status_at');
