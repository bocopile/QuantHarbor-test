// 정책·후보·판단 응답 본문. 금액·수량·비중은 전부 decimal 문자열이고 계산은 하지 않는다(모양만 바꾼다).
import type { CandidateView } from '../app/candidate-queries.ts';
import type { ApprovalRecord, DecisionRecord } from '../app/ports.ts';
import { formatInstant } from '../domain/clock.ts';
import { CURRENCY_EXPONENT, type CurrencyCode, type Decimal } from '../domain/decimal.ts';
import { policyToJson, type PolicyImpact, type PolicyVersion } from '../domain/policy.ts';
import type { DecisionReason, DecisionReasonCode, Leg } from '../domain/rebalance.ts';
import { formatAmount, formatWeight } from '../domain/valuation.ts';

type Json = null | boolean | string | number | Json[] | { [k: string]: Json };

const TEXT: Readonly<Record<DecisionReasonCode, { message: string; next: string | null }>> = {
  POLICY_NOT_ACTIVE: { message: '적용된 정책이 없어 후보를 만들지 않습니다.', next: '정책을 적용하세요.' },
  POLICY_EXPIRED: { message: '정책 유효 기간 밖이라 후보를 만들지 않습니다.', next: '유효 기간을 갱신한 새 정책 버전을 적용하세요.' },
  POLICY_CASH_FLOOR_EXCEEDS_CASH: { message: '현금 하한이 총 현금보다 커서 후보를 만들지 않습니다.', next: '현금 하한을 낮춘 새 정책 버전을 적용하거나 현금을 확인하세요.' },
  REBALANCE_VALUATION_UNKNOWN: { message: '평가를 알 수 없어 비중을 계산하지 않습니다.', next: '시세가 READY가 될 때까지 기다리세요.' },
  REBALANCE_WITHIN_BAND: { message: '모든 비중이 허용 폭 이내라 거래하지 않습니다.', next: null },
  REBALANCE_TURNOVER_CAP_EXCEEDED: { message: '편도 turnover가 정책 상한을 넘었습니다.', next: '상한을 바꾸려면 새 정책 버전을 적용하세요.' },
  REBALANCE_BELOW_MIN_TRADE: { message: '주문 금액이 최소 거래 금액보다 작아 거래하지 않습니다.', next: null },
  RISK_MAX_ORDER_AMOUNT_EXCEEDED: { message: '주문 금액이 1회 주문 한도를 넘었습니다.', next: '한도를 바꾸려면 새 정책 버전을 적용하세요.' },
  INSUFFICIENT_AVAILABLE_CASH: { message: '결제된 가용 현금이 모자라 이 수량을 사지 않습니다. 수량을 자동으로 줄이지 않습니다.', next: 'max_affordable_qty 이하의 수량으로 다시 요청하세요.' },
  SETTLEMENT_PROCEEDS_PENDING: { message: '매도대금이 결제되기 전이라 이 매수를 하지 않습니다.', next: '결제 사건(다음 합성 거래일 개장) 뒤에 다시 판단하세요.' },
  FX_MANUAL_CONVERSION_REQUIRED: { message: '이 통화의 현금이 모자랍니다. 환전은 직접 해야 하며 시스템은 환전을 호출하지 않습니다.', next: 'required_amount만큼을 직접 환전한 뒤 입금 관측으로 반영하세요.' },
  INSUFFICIENT_POSITION: { message: '매도 가능한 보유 수량이 모자랍니다.', next: 'sellable_qty 이하로 다시 요청하세요.' },
  INSTRUMENT_EXCLUDED_LEVERAGED: { message: '레버리지 상품은 지원하지 않습니다.', next: null },
  INSTRUMENT_UNKNOWN: { message: '목록에 없는 종목이라 후보 대상이 아닙니다.', next: null },
  INSTRUMENT_NOT_IN_POLICY: { message: '정책의 허용 종목이 아닙니다.', next: '허용 종목을 바꾸려면 새 정책 버전을 적용하세요.' },
  MARKET_CLOSED_OUTSIDE_SESSION: { message: '정규장 밖이라 후보를 만들지 않습니다.', next: '정규장 시간에 다시 판단하세요.' },
  MARKET_HOLIDAY: { message: '합성 휴장일이라 후보를 만들지 않습니다.', next: null },
  MARKET_CLOSED_EARLY_CLOSE: { message: '조기 종료 뒤라 후보를 만들지 않습니다.', next: null },
  CALENDAR_DATE_UNSUPPORTED: { message: '합성 달력 범위 밖입니다.', next: null },
  QUOTE_STALE: { message: '시세가 오래되어 이 종목 후보를 만들지 않습니다.', next: '새 시세가 들어올 때까지 기다리세요.' },
  QUOTE_MISSING: { message: '시세 관측이 없어 이 종목 후보를 만들지 않습니다.', next: '시세 원천을 확인하세요.' },
  QUOTE_PARTIAL: { message: '시세 조회가 불완전해 이 종목 후보를 만들지 않습니다.', next: '완전한 시세가 들어올 때까지 기다리세요.' },
  QUOTE_FAILED: { message: '시세 조회가 실패해 이 종목 후보를 만들지 않습니다.', next: '시세 원천을 확인하세요.' },
  QUOTE_EMPTY: { message: '시세 조회 결과가 비어 이 종목 후보를 만들지 않습니다.', next: '시세 원천을 확인하세요.' },
  QUOTE_ZERO: { message: '시세가 0이라 이 종목 후보를 만들지 않습니다.', next: '시세 원천을 확인하세요.' },
};

export function decisionReasonJson(r: DecisionReason): Json {
  const t = TEXT[r.code];
  return { code: r.code, message: t.message, next_action: t.next, retry_after: null, detail: { ...r.detail } };
}

function impactJson(i: PolicyImpact): Json {
  return {
    active_candidates: [...i.activeCandidates],
    live_approvals: [...i.liveApprovals],
    accepted_orders: [...i.acceptedOrders],
    active_reservations: [...i.activeReservations],
  };
}

export function policyVersionJson(v: PolicyVersion, activeVersionId: string | null): Json {
  return {
    policy_version_id: v.policyVersionId,
    policy_id: v.policyId,
    version: v.version,
    content_hash: v.contentHash,
    content: policyToJson(v.content) as Json,
    active: v.policyVersionId === activeVersionId,
    supersedes_version_id: v.supersedesVersionId,
    created_at: formatInstant(v.createdAt),
    change:
      v.change === null
        ? null
        : {
            impact: impactJson(v.change.impact),
            impact_hash: v.change.impactHash,
            applied_at: formatInstant(v.change.appliedAt),
            diff: v.change.diff.map((d) => ({ path: d.path, before: d.before, after: d.after })),
          },
  };
}

/** 가격은 통화 표시 자릿수 이상으로 쓰되 더 가는 값은 자르지 않는다. */
function formatPrice(d: Decimal, currency: CurrencyCode): string {
  return d.scale < CURRENCY_EXPONENT[currency] ? d.rescale(CURRENCY_EXPONENT[currency], 'DOWN').toString() : d.toString();
}

export function candidateJson(v: CandidateView): Json {
  const c = v.record.candidate;
  return {
    candidate_id: c.candidateId,
    decision_id: c.decisionId,
    account_id: c.accountId,
    environment: c.environment,
    instrument_id: c.instrumentId,
    side: c.side,
    quantity: c.quantity.toString(),
    limit_price: formatPrice(c.limitPrice, c.currency),
    fee_cap: formatAmount(c.feeCap, c.currency),
    ...(c.reservationAmount === null ? {} : { reservation_amount: formatAmount(c.reservationAmount, c.currency) }),
    currency: c.currency,
    policy_version_id: c.policyVersionId,
    policy_hash: c.policyHash,
    market_snapshot_hash: c.marketSnapshotHash,
    ledger_seq: c.ledgerSeq,
    rationale: c.rationale as Json,
    content_hash: c.contentHash,
    slot_start: formatInstant(c.slotStart),
    created_at: formatInstant(c.createdAt),
    expires_at: formatInstant(c.expiresAt),
    status: v.status,
    status_reason: v.statusReason,
    approval_status: v.approvalStatus,
  };
}

function approvalJson(a: ApprovalRecord): Json {
  return {
    approval_id: a.approvalId,
    decision: a.decision,
    status: a.status,
    status_reason: a.statusReason,
    principal_id: a.principalId,
    authority_generation: a.authorityGeneration,
    valid_until: a.validUntil === null ? null : formatInstant(a.validUntil),
    decided_at: formatInstant(a.decidedAt),
    status_at: formatInstant(a.statusAt),
  };
}

export function candidateDetailJson(v: CandidateView): Json {
  const c = v.record.candidate;
  const base = candidateJson(v) as { [k: string]: Json };
  return {
    ...base,
    approvals: v.approvals.map(approvalJson),
    rejected_attempts: [],
    intent_id: null,
    // 승인은 보호 CLI로만 한다. 웹에는 금융 제어가 없다.
    cli_hint: `qh approve --candidate ${c.candidateId} --account ${c.accountId} --env SYNTHETIC --hash ${c.contentHash} --policy-version ${c.policyVersionId} --action ${c.side} --qty ${c.quantity.toString()}`,
    web_controls: 'DISABLED',
  };
}

function legJson(l: Leg, currency: CurrencyCode): Json {
  const first = l.reasons[0];
  return {
    instrument_id: l.instrumentId,
    side: l.side,
    quantity: l.quantity.toString(),
    status: l.status,
    required_cash: l.requiredCash === null ? null : formatAmount(l.requiredCash, currency),
    reason: first === undefined ? null : decisionReasonJson(first),
    reasons: l.reasons.map(decisionReasonJson),
  };
}

export function decisionJson(d: DecisionRecord, currency: CurrencyCode): Json {
  const o = d.outcome;
  const firstReason = o.reasons[0];
  const total: Json =
    o.totalAssets === null
      ? { state: 'UNKNOWN', amount: null, currency, reason: firstReason === undefined ? null : decisionReasonJson(firstReason) }
      : { state: 'READY', amount: formatAmount(o.totalAssets, currency), currency };
  return {
    decision_id: d.decisionId,
    account_id: d.accountId,
    policy_version_id: d.policyVersionId,
    slot_start: formatInstant(d.slotStart),
    trigger_type: d.trigger,
    result: o.result,
    reasons: o.reasons.map(decisionReasonJson),
    snapshot: {
      total_assets: total,
      weights: o.weights.map((w) => ({
        key: w.key,
        state: 'READY',
        actual: formatWeight(w.actual),
        target: w.target === null ? null : formatWeight(w.target),
        deviation: w.deviation === null ? null : formatWeight(w.deviation),
      })),
      max_abs_deviation: o.maxAbsDeviation === null ? null : formatWeight(o.maxAbsDeviation),
      turnover: o.turnover === null ? null : formatWeight(o.turnover),
      legs: o.legs.map((l) => legJson(l, currency)),
      ledger_seq: d.ledgerSeq,
      market_snapshot_hash: d.marketSnapshotHash,
    },
    candidate_ids: [...d.candidateIds],
    created_at: formatInstant(d.createdAt),
  };
}
