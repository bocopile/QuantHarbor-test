// M3 시험 보조: 정책 JSON 변형, 시세·계좌 심기, 정책 적용. 기대값은 여기서 계산하지 않는다(시험이 요구·수용 기준에서 직접 적는다).
import { sha256OfToken } from '../../src/adapters/memory/store.ts';
import { applyPolicy, previewPolicyChange } from '../../src/app/policy-service.ts';
import { formatInstant } from '../../src/domain/clock.ts';
import { Decimal } from '../../src/domain/decimal.ts';
import { makeHarness, VIEWER_TOKEN, type Harness } from './app.ts';

export type Json = Record<string, unknown>;

/** fixture core-v1의 F05 유효 정책(SYN-ACCT-1, USD, 0.45/0.45/현금 0.10, 밴드 0.05). */
export function f05Policy(h: Harness, patch: (p: Json) => void = () => undefined): Json {
  const p = structuredClone(h.core.raw.scenarios.F05.valid_policy) as unknown as Json;
  patch(p);
  return p;
}

export const setIn = (obj: Json, path: string, value: unknown): void => {
  const keys = path.split('.');
  let cur: Record<string, unknown> | unknown[] = obj;
  for (const k of keys.slice(0, -1)) cur = (cur as Record<string, unknown>)[k] as Record<string, unknown>;
  (cur as Record<string, unknown>)[keys[keys.length - 1] ?? ''] = value;
};

export function putPrice(h: Harness, instrumentId: string, price: string): void {
  h.store.putQuote({
    instrumentId,
    sourceId: 'test:synquote',
    fetch: 'OK',
    rows: 1,
    complete: true,
    price: Decimal.parse(price),
    asOf: h.clock.now(),
    receivedAt: h.clock.now(),
  });
}

/** 정책을 미리 보고(impact_hash) 그 hash로 적용한다. */
export async function applyOk(h: Harness, accountId: string, policy: Json) {
  const preview = await previewPolicyChange(h.deps, accountId, policy);
  return applyPolicy(h.deps, accountId, policy, preview.impactHash);
}

/** 새 USD 계좌(검증 시험용): 통화 USD만, 현금 하한은 정책이 정한다. */
export async function openUsdAccount(
  h: Harness,
  accountId: string,
  setup: { cash?: string; positions?: Record<string, string> },
): Promise<void> {
  h.store.addAccount({ accountId, displayName: accountId, currencies: ['USD'], cashFloor: {} });
  h.store.grantAccounts(sha256OfToken(VIEWER_TOKEN), [accountId]);
  const at = formatInstant(h.clock.now());
  if (setup.cash !== undefined) {
    await h.ingest(accountId, { event_id: `BASE-${accountId}-CASH`, event_type: 'BASELINE_CASH', currency: 'USD', settled_cash_delta: setup.cash, economic_at: at, source_ref: 'test:m3' });
  }
  for (const [instrumentId, qty] of Object.entries(setup.positions ?? {})) {
    await h.ingest(accountId, { event_id: `BASE-${accountId}-POS-${instrumentId}`, event_type: 'BASELINE_POSITION', currency: 'USD', instrument_id: instrumentId, quantity_delta: qty, economic_at: at, source_ref: 'test:m3' });
  }
}

/** 매도 체결(결제 전 매도대금) 사건. settle_at은 다음 합성 거래일 개장(03-11 14:30Z). */
export async function sell(h: Harness, accountId: string, eventId: string, instrumentId: string, qty: string, proceeds: string): Promise<void> {
  await h.ingest(accountId, {
    event_id: eventId,
    event_type: 'TRADE',
    currency: 'USD',
    instrument_id: instrumentId,
    quantity_delta: `-${qty}`,
    unsettled_cash_delta: proceeds,
    settle_at: '2027-03-11T14:30:00Z',
    economic_at: '2027-03-10T14:29:00Z',
    source_ref: 'test:m3',
  });
}

/** 결제 사건: 매도 체결(parent)의 미결제 대금이 결제된 현금이 된다. */
export async function settle(h: Harness, accountId: string, sellEventId: string, amount: string): Promise<void> {
  await h.ingest(accountId, {
    event_id: `settle:${sellEventId}`,
    event_type: 'SETTLEMENT',
    currency: 'USD',
    settled_cash_delta: amount,
    unsettled_cash_delta: `-${amount}`,
    parent_ref: sellEventId,
    economic_at: '2027-03-11T14:30:00Z',
    source_ref: 'test:m3',
  });
}

/** 한 통화 USD 계좌 + 목표 60/40 정책(현금 0, 하한 0, 비용 0). */
export function pf4Policy(account: string, cap: string, action: 'BLOCK' | 'NO_TRADE', extra: (p: Json) => void = () => undefined): Json {
  const p: Json = {
    schema_version: 1,
    account_id: account,
    sleeve_currency: 'USD',
    objective: 'pf-f04',
    universe: ['SYN-US-A', 'SYN-US-E'],
    targets: [
      { instrument_id: 'SYN-US-A', weight: '0.60', min_weight: '0', max_weight: '1' },
      { instrument_id: 'SYN-US-E', weight: '0.40', min_weight: '0', max_weight: '1' },
    ],
    cash_target_weight: '0',
    cash_floor: '0',
    rebalance: { mode: 'BAND', band: '0.05', turnover_cap: cap, turnover_cap_action: action, min_trade_amount: '1.00' },
    cost: { model: 'PER_SHARE', per_share: '0.00' },
    quantity_reduction: 'FORBID',
    max_order_amount: '10000.00',
    valid_from: '2027-03-08T00:00:00Z',
    valid_until: '2027-03-19T23:59:59Z',
  };
  extra(p);
  return p;
}


export { makeHarness };
