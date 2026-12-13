// 합성(SYNTHETIC) 응답 조각. 개발 전용 가짜 API(dev/fakeApi.ts)와 시험이 같이 쓴다.
// 값은 기획서 9.1 F01(체결 2건 뒤)과 계약 api-contract.yaml v0.3.0의 모양을 따른다. 운영 번들에는 들어가지 않는다.
import type { AccountSummary, Assets, Candidate, CandidateDetail, Envelope, Meta, OrderDetail, OrderSummary, RebalanceDecision, Reason, Reconciliation } from '../src/api/types';

export function envelope<T>(data: T, over: Partial<Envelope<T>> = {}): Envelope<T> {
  return {
    schema_version: 1,
    request_id: 'req-fixture-1',
    as_of: '2027-03-10T14:30:00Z',
    state: 'READY',
    data_version: 'ledger_seq:7/recon:RC-0001',
    source_ref: 'qh.ledger_event',
    data,
    ...over,
  };
}

export const META: Meta = {
  environment: 'SYNTHETIC',
  clock_now: '2027-03-10T14:30:00Z',
  session: { status: 'ACTIVE', reason_code: null, changed_at: '2027-03-10T14:00:00Z' },
  principal: { principal_id: 'PR-VIEWER-1', role: 'VIEWER' },
  accounts: ['SYN-ACCT-1', 'SYN-ACCT-2'],
  settings: { quote_freshness_seconds: 60, analysis_slot_minutes: 15, candidate_ttl_minutes: 15 },
};

export const ACCOUNTS: AccountSummary[] = [
  { account_id: 'SYN-ACCT-1', environment: 'SYNTHETIC', display_name: '합성 계좌 1', currencies: ['USD', 'KRW'], reconciliation_state: 'READY' },
  { account_id: 'SYN-ACCT-2', environment: 'SYNTHETIC', display_name: '합성 계좌 2', currencies: ['USD', 'KRW'], reconciliation_state: 'READY' },
];

export const FX_UNVERIFIED: Reason = {
  code: 'FX_UNVERIFIED',
  message: '검증된 환율 관측이 없어 USD와 KRW를 합산하지 않습니다.',
  next_action: 'OWNER가 검증된 FX 관측을 입력(qh fx ingest)하면 표시됩니다.',
  retry_after: null,
};

/** F01 체결 2건 뒤: USD 현금 702.00, 예약 0.00, 하한 100.00, 가용 602.00, SYN-US-A 3주 원가 298.00 평가 300.00. */
export function assetsF01(over: Partial<Assets> = {}): Assets {
  return {
    account_id: 'SYN-ACCT-1',
    cash: [
      { currency: 'USD', settled_cash: '702.00', reserved: '0.00', cash_floor: '100.00', available: '602.00', unsettled_proceeds: '0.00', next_settlement_at: null },
      { currency: 'KRW', settled_cash: '1000000', reserved: '0', cash_floor: null, available: null, unsettled_proceeds: '0', next_settlement_at: null },
    ],
    positions: [
      {
        instrument_id: 'SYN-US-A',
        currency: 'USD',
        quantity: '3',
        reserved_quantity: '0',
        cost_basis: { state: 'READY', amount: '298.00', currency: 'USD' },
        price: { state: 'READY', price: '100.00', as_of: '2027-03-10T14:30:00Z', received_at: '2027-03-10T14:30:00Z', source_id: 'SYN-QUOTE-1' },
        market_value: { state: 'READY', amount: '300.00', currency: 'USD' },
        unrealized_pnl: { state: 'READY', amount: '2.00', currency: 'USD' },
      },
    ],
    sleeves: [
      {
        currency: 'USD',
        total_assets: { state: 'READY', amount: '1002.00', currency: 'USD' },
        policy_version_id: null,
        weights: [],
      },
    ],
    combined_net_worth: { state: 'UNKNOWN', amount: null, currency: 'KRW', reason: FX_UNVERIFIED },
    reconciliation: { state: 'READY', recon_id: 'RC-0001', run_at: '2027-03-10T14:20:00Z' },
    blocking_reasons: [],
    ledger_seq: 7,
    ...over,
  };
}

/** 처음 상태의 두 번째 계좌: 보유 없음, 현금만. 계좌 전환 때 값이 바뀌는 것을 눈으로 구분하게 한다. */
export function assetsAcct2(over: Partial<Assets> = {}): Assets {
  return assetsF01({
    account_id: 'SYN-ACCT-2',
    cash: [
      { currency: 'USD', settled_cash: '1000.00', reserved: '0.00', cash_floor: '100.00', available: '900.00', unsettled_proceeds: '0.00', next_settlement_at: null },
      { currency: 'KRW', settled_cash: '1000000', reserved: '0', cash_floor: null, available: null, unsettled_proceeds: '0', next_settlement_at: null },
    ],
    positions: [],
    sleeves: [],
    ledger_seq: 3,
    ...over,
  });
}

export const QUOTE_STALE_REASON: Reason = {
  code: 'QUOTE_STALE',
  message: 'SYN-US-A 시세가 신선도 한도(60초)보다 오래되었습니다.',
  next_action: '새 시세를 입력(qh quote ingest)한 뒤 화면을 새로고침하세요.',
  retry_after: null,
};

export const SETTLEMENT_PENDING_REASON: Reason = {
  code: 'SETTLEMENT_PROCEEDS_PENDING',
  message: '매도대금이 아직 결제되지 않아 이 대금에 기대는 매수는 제출할 수 없습니다.',
  next_action: '다음 합성 거래일 개장 뒤 qh settle로 결제 사건을 만든 다음 다시 확인하세요.',
  retry_after: '2027-03-15T13:30:00Z',
};

// ---- UI-03 후보·판단 (계약 v0.3.0). 시각은 합성 시계 2027-03-10T14:30:00Z 기준이다. ----

export function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: 'CAND-0001',
    decision_id: 'DEC-0001',
    account_id: 'SYN-ACCT-1',
    environment: 'SYNTHETIC',
    instrument_id: 'SYN-US-A',
    side: 'BUY',
    quantity: '1',
    limit_price: '100.50',
    fee_cap: '0.20',
    reservation_amount: '100.70',
    currency: 'USD',
    policy_version_id: 'POL-0001',
    policy_hash: 'sha256:aaaa1111policyhash',
    market_snapshot_hash: 'sha256:bbbb2222snapshothash',
    ledger_seq: 7,
    rationale: { trigger: 'BAND', max_abs_deviation: '0.062000', band: '0.050000' },
    content_hash: 'sha256:cccc3333contenthash',
    slot_start: '2027-03-10T14:30:00Z',
    created_at: '2027-03-10T14:30:00Z',
    expires_at: '2027-03-10T14:45:00Z',
    status: 'ACTIVE',
    status_reason: null,
    approval_status: 'PENDING',
    ...over,
  };
}

export const CANDIDATE_EXPIRED: Candidate = candidate({
  candidate_id: 'CAND-0002',
  decision_id: 'DEC-0002',
  created_at: '2027-03-10T13:30:00Z',
  expires_at: '2027-03-10T13:45:00Z',
  status: 'EXPIRED',
  status_reason: '유효 시간이 지났습니다',
  approval_status: 'EXPIRED',
});

export const CANDIDATE_CONSUMED: Candidate = candidate({
  candidate_id: 'CAND-0003',
  decision_id: 'DEC-0003',
  side: 'SELL',
  quantity: '2',
  limit_price: '101.00',
  reservation_amount: undefined,
  created_at: '2027-03-10T12:30:00Z',
  expires_at: '2027-03-10T12:45:00Z',
  status: 'CONSUMED',
  status_reason: null,
  approval_status: 'CONSUMED',
});

export const BLOCK_REASON: Reason = {
  code: 'INSUFFICIENT_AVAILABLE_CASH',
  message: '가용 현금이 부족해 이 매수를 만들 수 없습니다(필요 100.70 USD, 가용 50.00 USD).',
  next_action: '현금을 늘리거나 매도대금 결제를 기다린 뒤 qh rebalance를 다시 실행하세요.',
  retry_after: '2027-03-15T13:30:00Z',
};

export function decisionNoTrade(over: Partial<RebalanceDecision> = {}): RebalanceDecision {
  return {
    decision_id: 'DEC-0004',
    account_id: 'SYN-ACCT-1',
    policy_version_id: 'POL-0001',
    slot_start: '2027-03-10T14:15:00Z',
    trigger_type: 'BAND',
    result: 'NONE',
    reasons: [
      { code: 'REBALANCE_WITHIN_BAND', message: '최대 편차 0.050000이 허용 폭 0.050000을 넘지 않아 거래하지 않습니다(정확히 같으면 초과 아님).', next_action: '조치가 필요 없습니다. 다음 분석 슬롯에 다시 판단합니다.', retry_after: null },
    ],
    snapshot: { total_assets: { state: 'READY', amount: '1002.00', currency: 'USD' }, weights: [], max_abs_deviation: '0.050000', turnover: '0.025000', ledger_seq: 7, market_snapshot_hash: 'sha256:dddd4444' },
    candidate_ids: [],
    created_at: '2027-03-10T14:15:00Z',
    ...over,
  };
}

export function decisionBlocked(over: Partial<RebalanceDecision> = {}): RebalanceDecision {
  return {
    decision_id: 'DEC-0005',
    account_id: 'SYN-ACCT-1',
    policy_version_id: 'POL-0001',
    slot_start: '2027-03-10T14:00:00Z',
    trigger_type: 'BAND',
    result: 'BLOCKED',
    reasons: [BLOCK_REASON],
    snapshot: {
      total_assets: { state: 'READY', amount: '1002.00', currency: 'USD' },
      weights: [],
      max_abs_deviation: '0.062000',
      turnover: '0.031000',
      legs: [{ instrument_id: 'SYN-US-A', side: 'BUY', quantity: '1', status: 'BLOCKED', required_cash: '100.70', reason: BLOCK_REASON }],
      ledger_seq: 7,
      market_snapshot_hash: 'sha256:eeee5555',
    },
    candidate_ids: [],
    created_at: '2027-03-10T14:00:00Z',
    ...over,
  };
}

export function candidateDetail(c: Candidate, over: Partial<CandidateDetail> = {}): CandidateDetail {
  const approvals: CandidateDetail['approvals'] =
    c.approval_status === 'PENDING'
      ? []
      : [
          {
            approval_id: `APR-${c.candidate_id.slice(-4)}`,
            decision: c.approval_status === 'DENIED' ? 'DENY' : 'APPROVE',
            status: c.approval_status,
            status_reason: c.status_reason ?? null,
            principal_id: 'PR-OWNER-1',
            authority_generation: 1,
            valid_until: c.expires_at,
            decided_at: c.created_at,
            status_at: c.expires_at,
          },
        ];
  return {
    ...c,
    approvals,
    rejected_attempts: [],
    intent_id: c.status === 'CONSUMED' ? 'INT-0003' : null,
    cli_hint: `qh approve --candidate ${c.candidate_id} --account ${c.account_id} --env SYNTHETIC --hash ${c.content_hash} --policy-version ${c.policy_version_id} --action ${c.side} --qty ${c.quantity}`,
    web_controls: 'DISABLED',
    ...over,
  };
}

// ---- UI-04 주문·체결·대사 (계약 v0.3.0) ----

export function order(over: Partial<OrderSummary> = {}): OrderSummary {
  return {
    intent_id: 'INT-0001',
    candidate_id: 'CAND-0001',
    approval_id: 'APR-0001',
    instrument_id: 'SYN-US-A',
    side: 'BUY',
    quantity: '3',
    filled_qty: '0',
    leaves_qty: '3',
    status: 'RESERVED',
    status_reason: null,
    reservation_remaining: '301.20',
    currency: 'USD',
    updated_at: '2027-03-10T14:31:00Z',
    ...over,
  };
}

/** 부분체결: 3주 중 2주 체결, 1주 남음. 금액·수량은 소수 자릿수가 서로 다른 문자열이다(웹이 다시 쓰지 않는지 보려는 값). */
export const ORDER_PARTIAL: OrderSummary = order({
  intent_id: 'INT-0002',
  candidate_id: 'CAND-0002',
  approval_id: 'APR-0002',
  status: 'PARTIALLY_FILLED',
  filled_qty: '2',
  leaves_qty: '1',
  reservation_remaining: '100.40',
  updated_at: '2027-03-10T14:33:00Z',
});

export const ORDER_UNKNOWN: OrderSummary = order({
  intent_id: 'INT-0003',
  candidate_id: 'CAND-0003',
  approval_id: 'APR-0003',
  status: 'UNKNOWN',
  status_reason: '브로커 응답 시간 초과(timeout)',
  updated_at: '2027-03-10T14:32:00Z',
});

export const ORDER_CANCEL_PENDING: OrderSummary = order({
  intent_id: 'INT-0004',
  candidate_id: 'CAND-0004',
  approval_id: 'APR-0004',
  status: 'CANCEL_PENDING',
  filled_qty: '1',
  leaves_qty: '2',
  reservation_remaining: '200.80',
  updated_at: '2027-03-10T14:34:00Z',
});

export const ORDER_CANCELED: OrderSummary = order({
  intent_id: 'INT-0005',
  candidate_id: 'CAND-0005',
  approval_id: 'APR-0005',
  status: 'CANCELED',
  filled_qty: '1',
  leaves_qty: '0',
  reservation_remaining: '0.00',
  updated_at: '2027-03-10T14:35:00Z',
});

export const ORDER_FILLED: OrderSummary = order({
  intent_id: 'INT-0006',
  candidate_id: 'CAND-0006',
  approval_id: 'APR-0006',
  status: 'FILLED',
  filled_qty: '3',
  leaves_qty: '0',
  reservation_remaining: '0.00',
  updated_at: '2027-03-10T14:36:00Z',
});

export const ORDER_RESERVED: OrderSummary = order();

export const ALL_ORDERS: OrderSummary[] = [ORDER_RESERVED, ORDER_UNKNOWN, ORDER_PARTIAL, ORDER_CANCEL_PENDING, ORDER_CANCELED, ORDER_FILLED];

export function orderDetail(o: OrderSummary, over: Partial<OrderDetail> = {}): OrderDetail {
  const hasBroker = o.status !== 'RESERVED' && o.status !== 'UNKNOWN';
  const fillCount = o.filled_qty === '0' ? 0 : 1;
  return {
    ...o,
    attempt: {
      attempt_id: `ATT-${o.intent_id.slice(-4)}`,
      status: o.status === 'UNKNOWN' ? 'UNKNOWN' : o.status === 'RESERVED' ? 'PREPARED' : 'ACCEPTED',
      error_code: o.status === 'UNKNOWN' ? 'BROKER_TIMEOUT' : null,
      prepared_at: '2027-03-10T14:30:30Z',
      sent_at: o.status === 'RESERVED' ? null : '2027-03-10T14:30:40Z',
      resolved_at: o.status === 'RESERVED' || o.status === 'UNKNOWN' ? null : '2027-03-10T14:30:41Z',
    },
    broker_order: hasBroker
      ? { broker_order_id: `BRK-${o.intent_id.slice(-4)}`, broker_status: o.status, cum_filled_qty: o.filled_qty, leaves_qty: o.leaves_qty, observed_at: '2027-03-10T14:33:00Z' }
      : null,
    fills:
      fillCount === 0
        ? []
        : [{ fill_id: `FIL-${o.intent_id.slice(-4)}-1`, quantity: o.filled_qty, price: '100.250', fee: '0.10', filled_at: '2027-03-10T14:32:00Z', settle_at: '2027-03-11T14:30:00Z' }],
    cancel_requests:
      o.status === 'CANCEL_PENDING'
        ? [{ cancel_id: 'CXL-0004', status: 'REQUESTED', requested_at: '2027-03-10T14:34:00Z', resolved_at: null }]
        : o.status === 'CANCELED'
          ? [{ cancel_id: 'CXL-0005', status: 'CONFIRMED', requested_at: '2027-03-10T14:34:00Z', resolved_at: '2027-03-10T14:35:00Z' }]
          : [],
    reservation_events: [{ event_kind: 'RESERVE', amount_delta: '301.20', ref_id: o.intent_id, at: '2027-03-10T14:30:20Z' }],
    ledger_event_ids: fillCount === 0 ? [] : [`LED-${o.intent_id.slice(-4)}-1`, `LED-${o.intent_id.slice(-4)}-2`],
    ...over,
  };
}

export const RECON_READY: Reconciliation = {
  recon_id: 'RC-0001',
  account_id: 'SYN-ACCT-1',
  status: 'READY',
  final: true,
  broker_query_status: 'COMPLETE',
  ledger_seq: 7,
  reasons: [],
  items: [
    { item_key: 'cash:USD', ledger_value: '702.00', broker_value: '702.00', status: 'MATCH' },
    { item_key: 'position:SYN-US-A', ledger_value: '3', broker_value: '3', status: 'MATCH' },
  ],
  run_at: '2027-03-10T14:20:00Z',
};

export const RECON_BLOCKED: Reconciliation = {
  recon_id: 'RC-0002',
  account_id: 'SYN-ACCT-1',
  status: 'BLOCKED',
  final: false,
  broker_query_status: 'PARTIAL',
  ledger_seq: 9,
  reasons: [{ code: 'RECON_ORDER_UNKNOWN', message: 'INT-0003의 브로커 상태를 조회하지 못해 대사를 끝낼 수 없습니다.', next_action: '브로커 조회가 가능해진 뒤 qh reconcile을 다시 실행하세요.', retry_after: null }],
  items: [
    { item_key: 'cash:USD', ledger_value: '702.00', broker_value: '703.00', status: 'MISMATCH' },
    { item_key: 'order:INT-0003', ledger_value: 'UNKNOWN', broker_value: null, status: 'UNKNOWN' },
  ],
  run_at: '2027-03-10T14:36:00Z',
};
