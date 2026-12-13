// 덮을 조건 96가지: 사건 재처리 4 × 시세 상태 6 × FX 2 × 원가 2. 기대값은 아래 표(기획서 9.1·AC-6~9에서 손으로 끌어낸 값)에서 온다.
// 계좌: USD 1,000.00 · KRW 1,000,000, SYN-US-A 3주(원가 298.00 또는 원가 모름), 평가 100.00 → 평가액 300.00.
import { describe, expect, it } from 'vitest';
import { sha256OfToken } from '../src/adapters/memory/store.ts';
import { Decimal, FxRate } from '../src/domain/decimal.ts';
import type { QuoteObservation } from '../src/domain/market-data.ts';
import { cashOf, makeHarness, pick, positionOf, type Harness } from './helpers/app.ts';

const MX = 'MX-ACCT';
const MX_TOKEN = 'fake-qh-test-matrix-token-000000000005'; // agentcrew:allow-secret
const dec = (s: string) => Decimal.parse(s);

type Reprocess = 'NEW_ID' | 'SAME_ID_SAME_PAYLOAD' | 'SAME_ID_DIFFERENT_PAYLOAD' | 'UNSUPPORTED_TYPE';
type QuoteKind = 'READY' | 'STALE' | 'MISSING' | 'PARTIAL' | 'FAILED' | 'NO_ROWS';
type Fx = 'NONE' | 'VERIFIED';
type Cost = 'KNOWN' | 'MISSING';

const REPROCESS: Reprocess[] = ['NEW_ID', 'SAME_ID_SAME_PAYLOAD', 'SAME_ID_DIFFERENT_PAYLOAD', 'UNSUPPORTED_TYPE'];
const QUOTES: QuoteKind[] = ['READY', 'STALE', 'MISSING', 'PARTIAL', 'FAILED', 'NO_ROWS'];
const FXS: Fx[] = ['NONE', 'VERIFIED'];
const COSTS: Cost[] = ['KNOWN', 'MISSING'];

// 사건 재처리 → (거부 코드, 입금 후 USD 현금)
const REPROCESS_EXPECT: Record<Reprocess, { rejected: string | null; usdCash: string }> = {
  NEW_ID: { rejected: null, usdCash: '1100.00' },
  SAME_ID_SAME_PAYLOAD: { rejected: null, usdCash: '1100.00' }, // 두 번째는 효과 없이 무시
  SAME_ID_DIFFERENT_PAYLOAD: { rejected: 'LEDGER_EVENT_CONFLICT', usdCash: '1100.00' },
  UNSUPPORTED_TYPE: { rejected: 'LEDGER_EVENT_TYPE_UNSUPPORTED', usdCash: '1000.00' },
};
// 시세 → (상태, 이유 코드, 평가액)
const QUOTE_EXPECT: Record<QuoteKind, { state: string; code: string | null; marketValue: string | null }> = {
  READY: { state: 'READY', code: null, marketValue: '300.00' },
  STALE: { state: 'STALE', code: 'QUOTE_STALE', marketValue: null },
  MISSING: { state: 'MISSING', code: 'QUOTE_MISSING', marketValue: null },
  PARTIAL: { state: 'PARTIAL', code: 'QUOTE_PARTIAL', marketValue: null },
  FAILED: { state: 'FAILED', code: 'QUOTE_FAILED', marketValue: null },
  NO_ROWS: { state: 'EMPTY', code: 'QUOTE_EMPTY', marketValue: null },
};

function setQuote(h: Harness, kind: QuoteKind): void {
  const base: QuoteObservation = {
    instrumentId: 'SYN-US-A',
    sourceId: 'synquote:matrix',
    fetch: 'OK',
    rows: 1,
    complete: true,
    price: dec('100.00'),
    asOf: h.clock.now(),
    receivedAt: h.clock.now(),
  };
  switch (kind) {
    case 'READY':
      return h.store.putQuote(base);
    case 'STALE':
      return h.store.putQuote({ ...base, asOf: h.clock.now() - 120_000 });
    case 'MISSING':
      return h.store.removeQuote('SYN-US-A');
    case 'PARTIAL':
      return h.store.putQuote({ ...base, complete: false });
    case 'FAILED':
      return h.store.putQuote({ ...base, fetch: 'FAILED', rows: 0, price: null, asOf: null });
    case 'NO_ROWS':
      return h.store.putQuote({ ...base, rows: 0, price: null, asOf: null });
  }
}

const deposit = (id: string, amount: string) => ({ event_id: id, event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: amount, economic_at: '2027-03-10T14:40:00Z', source_ref: 'synbank:observed' });

async function runCase(reprocess: Reprocess, quote: QuoteKind, fx: Fx, cost: Cost): Promise<string[]> {
  const h = await makeHarness();
  const problems: string[] = [];
  const fail = (what: string, got: unknown, want: unknown) => problems.push(`${what}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

  h.store.addAccount({ accountId: MX, displayName: 'matrix', currencies: ['USD', 'KRW'], cashFloor: { USD: dec('100.00') } });
  h.store.addPrincipal(sha256OfToken(MX_TOKEN), { principalId: 'PRN-MX', role: 'VIEWER', accountIds: new Set([MX]) });
  const at = '2027-03-10T14:30:00Z';
  await h.ingest(MX, { event_id: 'MX-USD', event_type: 'BASELINE_CASH', currency: 'USD', settled_cash_delta: '1000.00', economic_at: at, source_ref: 'import:matrix' });
  await h.ingest(MX, { event_id: 'MX-KRW', event_type: 'BASELINE_CASH', currency: 'KRW', settled_cash_delta: '1000000', economic_at: at, source_ref: 'import:matrix' });
  await h.ingest(MX, {
    event_id: 'MX-POS',
    event_type: 'BASELINE_POSITION',
    currency: 'USD',
    instrument_id: 'SYN-US-A',
    quantity_delta: '3',
    ...(cost === 'KNOWN' ? { cost_delta: '298.00' } : {}),
    economic_at: at,
    source_ref: 'import:matrix',
  });
  setQuote(h, quote);
  if (fx === 'VERIFIED') h.store.addVerifiedFx(FxRate.parse({ base: 'USD', quote: 'KRW', rate: '1300' }));

  // 사건 재처리
  let rejected: string | null = null;
  const attempt = async (raw: unknown) => {
    try {
      await h.ingest(MX, raw);
    } catch (e) {
      rejected = (e as { code?: string }).code ?? 'OTHER';
    }
  };
  switch (reprocess) {
    case 'NEW_ID':
      await attempt(deposit('MX-DEP-1', '100.00'));
      break;
    case 'SAME_ID_SAME_PAYLOAD':
      await attempt(deposit('MX-DEP-1', '100.00'));
      await attempt(deposit('MX-DEP-1', '100.00'));
      break;
    case 'SAME_ID_DIFFERENT_PAYLOAD':
      await attempt(deposit('MX-DEP-1', '100.00'));
      await attempt(deposit('MX-DEP-1', '250.00'));
      break;
    case 'UNSUPPORTED_TYPE':
      await attempt({ event_id: 'MX-DIV-1', event_type: 'DIVIDEND', currency: 'USD', settled_cash_delta: '10.00', economic_at: '2027-03-10T14:40:00Z', source_ref: 'test:unsupported' });
      break;
  }

  const r = await h.get(`/api/v1/accounts/${MX}/assets`, MX_TOKEN);
  if (r.status !== 200) return [`status ${r.status}`];
  const re = REPROCESS_EXPECT[reprocess];
  if (rejected !== re.rejected) fail('reprocess rejection', rejected, re.rejected);
  const usdCash = pick(cashOf(r.body, 'USD'), 'settled_cash');
  if (usdCash !== re.usdCash) fail('USD cash', usdCash, re.usdCash);

  const qe = QUOTE_EXPECT[quote];
  const p = positionOf(r.body, 'SYN-US-A');
  if (pick(p, 'price.state') !== qe.state) fail('quote state', pick(p, 'price.state'), qe.state);
  if ((pick(p, 'price.reason.code') ?? null) !== qe.code) fail('quote reason', pick(p, 'price.reason.code') ?? null, qe.code);
  if ((pick(p, 'price.price') ?? null) !== (qe.state === 'READY' ? '100.00' : null)) fail('quote price', pick(p, 'price.price'), qe.state === 'READY' ? '100.00' : null);
  if ((pick(p, 'market_value.amount') ?? null) !== qe.marketValue) fail('market value', pick(p, 'market_value.amount'), qe.marketValue);

  // 원가: 모르면 UNKNOWN(0 아님), 알면 298.00
  const wantCost = cost === 'KNOWN' ? '298.00' : null;
  if ((pick(p, 'cost_basis.amount') ?? null) !== wantCost) fail('cost', pick(p, 'cost_basis.amount'), wantCost);
  if (pick(p, 'cost_basis.state') !== (cost === 'KNOWN' ? 'READY' : 'UNKNOWN')) fail('cost state', pick(p, 'cost_basis.state'), cost);
  // 손익: 원가와 평가가 둘 다 있을 때만 300 − 298 = 2.00
  const wantPnl = cost === 'KNOWN' && quote === 'READY' ? '2.00' : null;
  if ((pick(p, 'unrealized_pnl.amount') ?? null) !== wantPnl) fail('pnl', pick(p, 'unrealized_pnl.amount'), wantPnl);

  // 통합 순자산: FX 없으면 UNKNOWN. FX가 있어도 USD 평가가 UNKNOWN이면 UNKNOWN. 모두 READY면 (현금 + 300) × 1300 + 1,000,000.
  const combined = pick(r.body, 'data.combined_net_worth');
  const wantCombined =
    fx === 'NONE' || quote !== 'READY' ? null : String((BigInt(re.usdCash.replace('.', '')) / 100n + 300n) * 1300n + 1000000n);
  if ((pick(combined, 'amount') ?? null) !== wantCombined) fail('combined amount', pick(combined, 'amount'), wantCombined);
  if (pick(combined, 'state') !== (wantCombined === null ? 'UNKNOWN' : 'READY')) fail('combined state', pick(combined, 'state'), wantCombined === null ? 'UNKNOWN' : 'READY');
  if (fx === 'NONE' && pick(combined, 'reason.code') !== 'FX_UNVERIFIED') fail('combined reason', pick(combined, 'reason.code'), 'FX_UNVERIFIED');
  return problems;
}

describe('덮을 조건 96가지', () => {
  it('사건 재처리 4 × 시세 상태 6 × FX 2 × 원가 2 = 96가지 조합이 모두 기대 표와 일치한다', async () => {
    let count = 0;
    const failures: string[] = [];
    for (const reprocess of REPROCESS) {
      for (const quote of QUOTES) {
        for (const fx of FXS) {
          for (const cost of COSTS) {
            count++;
            const problems = await runCase(reprocess, quote, fx, cost);
            for (const p of problems) failures.push(`[${reprocess} · ${quote} · FX ${fx} · 원가 ${cost}] ${p}`);
          }
        }
      }
    }
    expect(count).toBe(96);
    expect(failures).toEqual([]);
  });
});
