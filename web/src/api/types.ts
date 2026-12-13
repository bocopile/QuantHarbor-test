// 계약 api/docs/api-contract.yaml(v0.3.0)의 읽기 응답 모양. 금액·가격·비중은 모두 서버가 준 Decimal 문자열이다.
// 웹은 이 문자열을 숫자로 바꾸지 않는다(AC-32).

export type Currency = 'USD' | 'KRW';

export type DataState =
  | 'READY'
  | 'PROVISIONAL'
  | 'UNKNOWN'
  | 'EMPTY'
  | 'ZERO'
  | 'MISSING'
  | 'STALE'
  | 'PARTIAL'
  | 'FAILED'
  | 'BLOCKED';

export interface Reason {
  code: string;
  message: string;
  next_action?: string | null;
  retry_after?: string | null;
  detail?: Record<string, unknown>;
}

export interface Page {
  next_cursor: string | null;
  complete: boolean;
}

export interface Envelope<T> {
  schema_version: 1;
  request_id: string;
  as_of: string;
  state: DataState;
  data_version: string;
  source_ref: string;
  data: T;
  page?: Page;
  reasons?: Reason[];
}

export type ErrorCode =
  | 'INVALID_QUERY'
  | 'AUTH_REQUIRED'
  | 'AUTH_INVALID'
  | 'ACCOUNT_FORBIDDEN'
  | 'NOT_FOUND'
  | 'READ_ONLY_API'
  | 'DB_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export interface ErrorBody {
  schema_version: 1;
  request_id: string;
  error: { code: string; reason: string; next_action: string | null };
}

export type ReconState = 'READY' | 'PROVISIONAL' | 'BLOCKED' | 'UNKNOWN';
export type SessionStatus = 'STOPPED' | 'ACTIVE' | 'RECOVERY_REQUIRED' | 'RECONCILING' | 'READY_TO_RESUME';

export interface Meta {
  environment: 'SYNTHETIC';
  clock_now: string;
  session: { status: SessionStatus; reason_code?: string | null; changed_at?: string };
  principal: { principal_id?: string; role?: 'OWNER' | 'VIEWER' };
  accounts: string[];
  settings: { quote_freshness_seconds: number; analysis_slot_minutes: number; candidate_ttl_minutes: number };
}

export interface AccountSummary {
  account_id: string;
  environment: 'SYNTHETIC';
  display_name: string;
  currencies: Currency[];
  reconciliation_state: ReconState;
}

export interface MaybeMoney {
  state: 'READY' | 'UNKNOWN';
  amount: string | null;
  currency: Currency;
  reason?: Reason | null;
}

export interface QuoteStatus {
  state: 'READY' | 'STALE' | 'MISSING' | 'PARTIAL' | 'FAILED' | 'EMPTY' | 'ZERO';
  price: string | null;
  as_of: string | null;
  received_at?: string | null;
  source_id: string | null;
  reason?: Reason | null;
}

export interface CashBalance {
  currency: Currency;
  settled_cash: string;
  reserved: string;
  cash_floor: string | null;
  available: string | null;
  unsettled_proceeds: string;
  next_settlement_at?: string | null;
}

export interface Position {
  instrument_id: string;
  currency: Currency;
  quantity: string;
  reserved_quantity: string;
  cost_basis: MaybeMoney;
  price: QuoteStatus;
  market_value: MaybeMoney;
  unrealized_pnl: MaybeMoney;
}

export interface Weight {
  key: string;
  state: 'READY' | 'UNKNOWN';
  actual: string | null;
  projected?: string | null;
  target: string | null;
  deviation: string | null;
}

export interface Sleeve {
  currency: Currency;
  total_assets: MaybeMoney;
  policy_version_id?: string | null;
  weights: Weight[];
}

export interface Assets {
  account_id: string;
  cash: CashBalance[];
  positions: Position[];
  sleeves: Sleeve[];
  combined_net_worth: MaybeMoney;
  reconciliation: { state: ReconState; recon_id?: string | null; run_at?: string | null };
  blocking_reasons: Reason[];
  ledger_seq: number;
}

// ---- UI-03 후보·승인 이력 (계약 v0.3.0 Candidate · CandidateDetail · RebalanceDecision) ----

export type CandidateStatus = 'ACTIVE' | 'EXPIRED' | 'INVALIDATED' | 'DENIED' | 'CONSUMED';
export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'REVOKED' | 'EXPIRED' | 'INVALIDATED' | 'CONSUMED';

export interface Candidate {
  candidate_id: string;
  decision_id?: string;
  account_id: string;
  environment: 'SYNTHETIC';
  instrument_id: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  limit_price: string;
  fee_cap: string;
  reservation_amount?: string;
  currency: Currency;
  policy_version_id: string;
  policy_hash: string;
  market_snapshot_hash: string;
  ledger_seq: number;
  rationale?: Record<string, unknown>;
  content_hash: string;
  slot_start?: string;
  created_at: string;
  expires_at: string;
  status: CandidateStatus;
  status_reason?: string | null;
  approval_status: ApprovalStatus;
}

export interface ApprovalRecord {
  approval_id: string;
  decision: 'APPROVE' | 'DENY';
  status: ApprovalStatus;
  status_reason?: string | null;
  principal_id?: string;
  authority_generation?: number;
  valid_until?: string | null;
  decided_at?: string;
  status_at?: string;
}

export interface AuditEvent {
  seq: number;
  audit_id: string;
  occurred_at: string;
  actor_type: 'PRINCIPAL' | 'SYSTEM' | 'ANONYMOUS';
  actor_id?: string | null;
  action: string;
  target_type: string;
  target_id?: string | null;
  outcome: 'ALLOWED' | 'REJECTED' | 'INFO';
  reason_code?: string | null;
  details?: Record<string, unknown>;
}

export interface CandidateDetail extends Candidate {
  approvals: ApprovalRecord[];
  rejected_attempts?: AuditEvent[];
  intent_id: string | null;
  cli_hint: string;
  web_controls: 'DISABLED';
}

export interface RebalanceLeg {
  instrument_id: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  status: 'CANDIDATE' | 'BLOCKED';
  required_cash?: string | null;
  reason?: Reason | null;
}

export interface RebalanceDecision {
  decision_id: string;
  account_id: string;
  policy_version_id: string;
  slot_start: string;
  trigger_type: 'BAND' | 'MANUAL';
  result: 'NONE' | 'CANDIDATE' | 'BLOCKED';
  reasons: Reason[];
  snapshot: {
    total_assets: MaybeMoney;
    weights: Weight[];
    max_abs_deviation: string | null;
    turnover: string | null;
    legs?: RebalanceLeg[];
    ledger_seq: number;
    market_snapshot_hash: string;
  };
  candidate_ids: string[];
  created_at: string;
}

// ---- UI-04 주문·체결·대사 (계약 v0.3.0 OrderSummary · OrderDetail · Reconciliation) ----

export type OrderStatus =
  | 'RESERVED'
  | 'SUBMITTING'
  | 'UNKNOWN'
  | 'ACCEPTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCEL_PENDING'
  | 'CANCELED'
  | 'REJECTED'
  | 'NOT_RECEIVED';

export interface OrderSummary {
  intent_id: string;
  candidate_id: string;
  approval_id: string;
  instrument_id: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  filled_qty: string;
  leaves_qty: string;
  status: OrderStatus;
  status_reason?: string | null;
  reservation_remaining: string;
  currency: Currency;
  updated_at: string;
}

export interface OrderFill {
  fill_id: string;
  quantity: string;
  price: string;
  fee: string;
  filled_at: string;
  settle_at?: string | null;
}

export interface CancelRequest {
  cancel_id: string;
  status: 'REQUESTED' | 'CONFIRMED' | 'REJECTED' | 'UNKNOWN';
  requested_at: string;
  resolved_at?: string | null;
}

export interface ReservationEvent {
  event_kind: 'RESERVE' | 'CONSUME_FILL' | 'RELEASE';
  amount_delta: string | null;
  ref_id: string;
  at: string;
}

export interface OrderDetail extends OrderSummary {
  attempt: {
    attempt_id: string;
    status: 'PREPARED' | 'SUBMITTING' | 'ACCEPTED' | 'REJECTED' | 'UNKNOWN' | 'NOT_RECEIVED';
    error_code?: string | null;
    prepared_at: string;
    sent_at?: string | null;
    resolved_at?: string | null;
  };
  broker_order: {
    broker_order_id: string;
    broker_status: string;
    cum_filled_qty: string;
    leaves_qty: string;
    observed_at: string;
  } | null;
  fills: OrderFill[];
  cancel_requests: CancelRequest[];
  reservation_events: ReservationEvent[];
  ledger_event_ids: string[];
}

export interface ReconItem {
  item_key: string;
  ledger_value: string | null;
  broker_value: string | null;
  status: 'MATCH' | 'MISMATCH' | 'UNKNOWN';
}

export interface Reconciliation {
  recon_id: string;
  account_id: string;
  status: 'READY' | 'PROVISIONAL' | 'BLOCKED';
  final?: boolean;
  broker_query_status: 'COMPLETE' | 'PARTIAL' | 'FAILED';
  ledger_seq: number;
  reasons: Reason[];
  items: ReconItem[];
  run_at: string;
}
