// 미리보기·QA용 상태별 데모 계좌(seed-data-for-states). memory 저장소에서만 켜지고 core-v1 fixture 자체는 바꾸지 않는다.
// 읽기 전용 서버에서도 F01 단계값과 시세·원가·대사 상태가 바로 보이게 한다. 시각은 가상 시계 기준 상대값이다.
import { generateBandCandidates, proposeManualCandidate } from '../../app/generate-candidates.ts';
import { applyPolicy, previewPolicyChange } from '../../app/policy-service.ts';
import { ingestLedgerEvent, runReconciliation, type AppDeps } from '../../app/services.ts';
import { formatInstant } from '../../domain/clock.ts';
import { Decimal, type CurrencyCode } from '../../domain/decimal.ts';
import type { BrokerObservation } from '../../domain/reconciliation.ts';
import type { CoreV1 } from '../../fixtures/core-v1.ts';
import type { MemoryStore } from './store.ts';

export interface DemoAccount {
  readonly accountId: string;
  readonly state: string;
}

/** 상태 → 계좌 표(docs/contracts/api.md가 같은 표를 싣는다). */
export const DEMO_ACCOUNTS: readonly DemoAccount[] = [
  { accountId: 'DEMO-F01-S0', state: 'F01 단계 0: 예약 303 · 현금 1000 · 가용 597 · 보유 0' },
  { accountId: 'DEMO-F01-S1', state: 'F01 단계 1: 현금 900 · 예약 202 · 가용 598 · 보유 1' },
  { accountId: 'DEMO-F01-S2', state: 'F01 단계 2: 현금 702 · 예약 0 · 가용 602 · 보유 3 · 원가 298 · 평가 300 · 손익 2' },
  { accountId: 'DEMO-QUOTE-STATES', state: '시세 STALE(SYN-US-E) · MISSING(SYN-KR-A) · PARTIAL(SYN-KR-E): 평가·손익 UNKNOWN' },
  { accountId: 'DEMO-COST-UNKNOWN', state: '원가 없는 import: 원가·손익 UNKNOWN, 평가는 READY' },
  { accountId: 'DEMO-RECON-READY', state: '대사 READY(확정)' },
  { accountId: 'DEMO-RECON-BLOCKED', state: '대사 BLOCKED(현금 불일치)' },
  { accountId: 'DEMO-RECON-PROVISIONAL', state: '대사 PROVISIONAL(브로커 조회 불완전)' },
  { accountId: 'DEMO-SETTLEMENT-PENDING', state: '매도대금 미결제: 미결제 101.00 · 가용에 불포함' },
  { accountId: 'DEMO-PF-F04', state: '정책 적용 · A 66% 대 목표 60% · 편차 6%p · turnover 0.06 · 상한 0.10 → 후보(A 6주 매도)' },
  { accountId: 'DEMO-PF-F03', state: '정책 적용 · 목표 9주(909 > 가용 900) BLOCKED · 수동 8주 후보(808) · 수동 환전 안내' },
];

const SOURCE = 'demo:memory';
const dec = (s: string) => Decimal.parse(s);

export async function seedDemoStates(store: MemoryStore, deps: AppDeps, core: CoreV1): Promise<string[]> {
  const at = formatInstant(core.initialClock);
  const tradeAt = formatInstant(core.initialClock + 60_000);
  const ids: string[] = [];

  const open = (accountId: string, currencies: CurrencyCode[]): void => {
    store.addAccount({ accountId, displayName: accountId, currencies, cashFloor: currencies.includes('USD') ? { USD: dec('100.00') } : {} });
    ids.push(accountId);
  };
  const cash = (accountId: string, currency: CurrencyCode, amount: string) =>
    ingestLedgerEvent(deps, accountId, { event_id: `BASE-${accountId}-CASH-${currency}`, event_type: 'BASELINE_CASH', currency, settled_cash_delta: amount, economic_at: at, source_ref: SOURCE });
  const position = (accountId: string, instrumentId: string, currency: CurrencyCode, qty: string, cost?: string) =>
    ingestLedgerEvent(deps, accountId, {
      event_id: `BASE-${accountId}-POS-${instrumentId}`,
      event_type: 'BASELINE_POSITION',
      currency,
      instrument_id: instrumentId,
      quantity_delta: qty,
      ...(cost === undefined ? {} : { cost_delta: cost }),
      economic_at: at,
      source_ref: SOURCE,
    });
  const fill = async (accountId: string, fillId: string, qty: string, total: string, fee: string) => {
    await ingestLedgerEvent(deps, accountId, { event_id: fillId, event_type: 'TRADE', currency: 'USD', instrument_id: 'SYN-US-A', quantity_delta: qty, settled_cash_delta: `-${total}`, economic_at: tradeAt, source_ref: SOURCE });
    await ingestLedgerEvent(deps, accountId, { event_id: `${fillId}-FEE`, event_type: 'FEE', currency: 'USD', instrument_id: 'SYN-US-A', settled_cash_delta: `-${fee}`, economic_at: tradeAt, source_ref: SOURCE, parent_ref: fillId });
  };
  const f01Base = async (accountId: string) => {
    open(accountId, ['USD', 'KRW']);
    await cash(accountId, 'USD', '1000.00');
    await cash(accountId, 'KRW', '1000000');
    await position(accountId, 'SYN-US-A', 'USD', '0');
  };

  // F01 단계 0·1·2 (9.1): 예약 303 → 1주 @99+1 → 2주 @98+2
  await f01Base('DEMO-F01-S0');
  store.setCashReservation('DEMO-F01-S0', 'USD', dec('303.00'));

  await f01Base('DEMO-F01-S1');
  await fill('DEMO-F01-S1', 'DEMO-S1-FILL-1', '1', '99.00', '1.00');
  store.setCashReservation('DEMO-F01-S1', 'USD', dec('202.00'));

  await f01Base('DEMO-F01-S2');
  await fill('DEMO-F01-S2', 'DEMO-S2-FILL-1', '1', '99.00', '1.00');
  await fill('DEMO-F01-S2', 'DEMO-S2-FILL-2', '2', '196.00', '2.00');
  store.setCashReservation('DEMO-F01-S2', 'USD', dec('0.00'));

  // 시세 상태: 종목마다 시세가 하나라 서로 다른 종목으로 세 상태를 보인다(SYN-US-A는 F01 때문에 READY로 둔다).
  open('DEMO-QUOTE-STATES', ['USD', 'KRW']);
  await cash('DEMO-QUOTE-STATES', 'USD', '1000.00');
  await cash('DEMO-QUOTE-STATES', 'KRW', '1000000');
  await position('DEMO-QUOTE-STATES', 'SYN-US-E', 'USD', '2', '200.00');
  await position('DEMO-QUOTE-STATES', 'SYN-KR-A', 'KRW', '10', '700000');
  await position('DEMO-QUOTE-STATES', 'SYN-KR-E', 'KRW', '5', '250000');
  const base = { sourceId: 'demo:synquote', fetch: 'OK' as const, rows: 1, receivedAt: core.initialClock };
  store.putQuote({ ...base, instrumentId: 'SYN-US-E', complete: true, price: dec('100.00'), asOf: core.initialClock - 120_000 }); // 2분 전 = STALE
  store.removeQuote('SYN-KR-A'); // 관측 없음 = MISSING
  store.putQuote({ ...base, instrumentId: 'SYN-KR-E', complete: false, price: dec('50000'), asOf: core.initialClock }); // PARTIAL

  open('DEMO-COST-UNKNOWN', ['USD']);
  await cash('DEMO-COST-UNKNOWN', 'USD', '500.00');
  await position('DEMO-COST-UNKNOWN', 'SYN-US-A', 'USD', '5');

  // 대사 세 가지(브로커 관측은 합성 값)
  const brokerCash = (usd: string) => new Map([['USD' as const, { settled: dec(usd), unsettled: dec('0.00') }]]);
  const observed = (usd: string, queryStatus: BrokerObservation['queryStatus']): BrokerObservation => ({
    queryStatus,
    observedAt: core.initialClock,
    cash: brokerCash(usd),
    positions: new Map(),
  });
  for (const [id, obs] of [
    ['DEMO-RECON-READY', observed('1000.00', 'COMPLETE')],
    ['DEMO-RECON-BLOCKED', observed('990.00', 'COMPLETE')],
    ['DEMO-RECON-PROVISIONAL', observed('1000.00', 'PARTIAL')],
  ] as const) {
    open(id, ['USD']);
    await cash(id, 'USD', '1000.00');
    store.setBrokerObservation(id, obs);
    await runReconciliation(deps, id);
  }

  // 매도대금 미결제: 보유 2주에서 1주를 101.00에 매도(결제는 다음 합성 거래일 개장)
  open('DEMO-SETTLEMENT-PENDING', ['USD']);
  await cash('DEMO-SETTLEMENT-PENDING', 'USD', '1000.00');
  await position('DEMO-SETTLEMENT-PENDING', 'SYN-US-A', 'USD', '2', '200.00');
  await ingestLedgerEvent(deps, 'DEMO-SETTLEMENT-PENDING', {
    event_id: 'DEMO-SELL-1',
    event_type: 'TRADE',
    currency: 'USD',
    instrument_id: 'SYN-US-A',
    quantity_delta: '-1',
    unsettled_cash_delta: '101.00',
    settle_at: '2027-03-11T14:30:00Z',
    economic_at: tradeAt,
    source_ref: SOURCE,
  });

  // M3: 정책이 적용된 계좌, 밴드 판단과 후보. 정책 JSON은 계약 PolicyContent이고, 적용·후보 생성은 실제 유스케이스를 지난다.
  // 가상 시계가 멈춰 있어 후보는 계속 ACTIVE다(만료 14:45Z).
  const policyOf = (accountId: string, patch: Record<string, unknown>): Record<string, unknown> => ({
    schema_version: 1,
    account_id: accountId,
    sleeve_currency: 'USD',
    objective: 'synthetic-demo',
    universe: ['SYN-US-A'],
    targets: [{ instrument_id: 'SYN-US-A', weight: '0.60', min_weight: '0', max_weight: '1' }],
    cash_target_weight: '0.40',
    cash_floor: '100.00',
    rebalance: { mode: 'BAND', band: '0.05', turnover_cap: '0.10', turnover_cap_action: 'NO_TRADE', min_trade_amount: '1.00' },
    cost: { model: 'PER_SHARE', per_share: '0.00' },
    quantity_reduction: 'FORBID',
    max_order_amount: '10000.00',
    valid_from: '2027-03-08T00:00:00Z',
    valid_until: '2027-03-19T23:59:59Z',
    ...patch,
  });
  const apply = async (accountId: string, p: Record<string, unknown>) => applyPolicy(deps, accountId, p, (await previewPolicyChange(deps, accountId, p)).impactHash);

  // PF-F04: 총자산 10,000 = A 66주(6,600) + 현금 3,400. 목표 A 60% / 현금 40% → 편차 6%p, 편도 turnover 0.06.
  open('DEMO-PF-F04', ['USD']);
  await cash('DEMO-PF-F04', 'USD', '3400.00');
  await position('DEMO-PF-F04', 'SYN-US-A', 'USD', '66');
  await apply('DEMO-PF-F04', policyOf('DEMO-PF-F04', {}));
  await generateBandCandidates(deps, 'DEMO-PF-F04');

  // PF-F03: 목표 90%(9주)는 비용 909 > 가용 900이라 BLOCKED, 수량을 줄이지 않는다. 사용자가 고른 8주(808)는 후보다.
  await f01Base('DEMO-PF-F03');
  await apply(
    'DEMO-PF-F03',
    policyOf('DEMO-PF-F03', {
      targets: [{ instrument_id: 'SYN-US-A', weight: '0.90', min_weight: '0', max_weight: '1' }],
      cash_target_weight: '0.10',
      cash_min_weight: '0.10',
      rebalance: { mode: 'BAND', band: '0.05', turnover_cap: '1.00', turnover_cap_action: 'NO_TRADE', min_trade_amount: '1.00' },
      cost: { model: 'PER_SHARE', per_share: '1.00' },
      max_order_amount: '1000.00',
    }),
  );
  await generateBandCandidates(deps, 'DEMO-PF-F03');
  await proposeManualCandidate(deps, 'DEMO-PF-F03', { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '8', intent: 'demo-8' });
  return ids;
}
