// AC-9 시세 품질 상태와 AC-10 대사. 시세·브로커 관측은 저장소 입구로 넣고, 결과는 HTTP(/assets)와 유스케이스 반환값으로 본다.
import { describe, expect, it } from 'vitest';
import { runReconciliation } from '../src/app/services.ts';
import { Decimal } from '../src/domain/decimal.ts';
import { classifyQuote, isTradable, type QuoteObservation } from '../src/domain/market-data.ts';
import type { BrokerObservation } from '../src/domain/reconciliation.ts';
import { buyFill, find, ingestAll, makeHarness, pick, positionOf, type Harness } from './helpers/app.ts';

const ACCT = 'SYN-ACCT-1';
const assetsUrl = `/api/v1/accounts/${ACCT}/assets`;
const dec = (s: string) => Decimal.parse(s);

/** F01 마지막 단계(보유 3, 원가 298)까지 만든다. */
async function f01Done(h: Harness): Promise<void> {
  await ingestAll(h, ACCT, [...buyFill('F01-FILL-1', '1', '99.00', '1.00'), ...buyFill('F01-FILL-2', '2', '98.00', '2.00')]);
}

const quote = (h: Harness, over: Partial<QuoteObservation>): QuoteObservation => ({
  instrumentId: 'SYN-US-A',
  sourceId: 'synquote:test',
  fetch: 'OK',
  rows: 1,
  complete: true,
  price: dec('100.00'),
  asOf: h.clock.now(),
  receivedAt: h.clock.now(),
  ...over,
});

describe('AC-9 시세 품질 상태', () => {
  it('STALE·MISSING·PARTIAL·FAILED·조회 결과 없음은 서로 다른 상태와 이유로 나오고 값은 0이나 이전 값으로 바뀌지 않는다', async () => {
    const h = await makeHarness();
    await f01Done(h);
    const cases: { name: string; setup: () => void; state: string; code: string }[] = [
      { name: 'STALE', setup: () => h.store.putQuote(quote(h, { asOf: h.clock.now() - 61_000 })), state: 'STALE', code: 'QUOTE_STALE' },
      { name: 'MISSING', setup: () => h.store.removeQuote('SYN-US-A'), state: 'MISSING', code: 'QUOTE_MISSING' },
      { name: 'PARTIAL', setup: () => h.store.putQuote(quote(h, { complete: false })), state: 'PARTIAL', code: 'QUOTE_PARTIAL' },
      { name: 'FAILED', setup: () => h.store.putQuote(quote(h, { fetch: 'FAILED', rows: 0, price: null, asOf: null })), state: 'FAILED', code: 'QUOTE_FAILED' },
      { name: 'EMPTY', setup: () => h.store.putQuote(quote(h, { rows: 0, price: null, asOf: null })), state: 'EMPTY', code: 'QUOTE_EMPTY' },
      { name: 'ZERO', setup: () => h.store.putQuote(quote(h, { price: dec('0.00') })), state: 'ZERO', code: 'QUOTE_ZERO' },
    ];
    const seen = new Set<string>();
    for (const c of cases) {
      c.setup();
      const r = await h.get(assetsUrl);
      const p = positionOf(r.body, 'SYN-US-A');
      expect(pick(p, 'price.state'), c.name).toBe(c.state);
      expect(pick(p, 'price.reason.code'), c.name).toBe(c.code);
      expect(pick(p, 'price.price'), c.name).toBeNull(); // 0도, 이전 값 100.00도 아니다
      expect(pick(p, 'market_value.state'), c.name).toBe('UNKNOWN');
      expect(pick(p, 'market_value.amount'), c.name).toBeNull();
      expect(pick(p, 'market_value.reason.code'), c.name).toBe(c.code);
      expect(pick(p, 'unrealized_pnl.state'), c.name).toBe('UNKNOWN');
      // 이 종목의 후보·제출을 막는 이유가 신규 제출 차단 목록에 오른다.
      const blocker = find(r.body, 'data.blocking_reasons', 'code', c.code);
      expect(pick(blocker, 'detail.instrument_id'), c.name).toBe('SYN-US-A');
      seen.add(c.code);
    }
    expect(seen.size).toBe(6); // 여섯 상태가 모두 다른 이유다
  });

  it('시세가 신선하면 READY이고, 시계가 신선도 한도(60초)를 넘기면 STALE로 바뀐다', async () => {
    const h = await makeHarness();
    await f01Done(h);
    h.store.putQuote(quote(h, {}));
    expect(pick(positionOf((await h.get(assetsUrl)).body, 'SYN-US-A'), 'price.state')).toBe('READY');
    h.clock.advance(60_000); // 경과 60초 = 한도 이내
    expect(pick(positionOf((await h.get(assetsUrl)).body, 'SYN-US-A'), 'price.state')).toBe('READY');
    h.clock.advance(1_000); // 61초
    const p = positionOf((await h.get(assetsUrl)).body, 'SYN-US-A');
    expect(pick(p, 'price.state')).toBe('STALE');
    expect(pick(p, 'price.price')).toBeNull();
    expect(pick(p, 'market_value.state')).toBe('UNKNOWN');
  });

  it('READY가 아닌 시세는 후보·제출에 쓸 수 없다(isTradable)', async () => {
    const h = await makeHarness();
    const now = h.clock.now();
    const make = (o: Partial<QuoteObservation>) => classifyQuote('SYN-US-A', quote(h, o), now, h.core.settings);
    expect(isTradable(make({}))).toBe(true);
    expect(isTradable(make({ complete: false }))).toBe(false);
    expect(isTradable(make({ asOf: now - 61_000 }))).toBe(false);
    expect(isTradable(classifyQuote('SYN-US-A', undefined, now, h.core.settings))).toBe(false);
  });
});

function broker(over: Partial<BrokerObservation> = {}): BrokerObservation {
  return {
    queryStatus: 'COMPLETE',
    observedAt: 0,
    cash: new Map([
      ['USD', { settled: dec('1000.00'), unsettled: dec('0.00') }],
      ['KRW', { settled: dec('1000000'), unsettled: dec('0') }],
    ]),
    positions: new Map([['SYN-US-A', 0n]]),
    ...over,
  };
}

describe('AC-10 대사', () => {
  it('원장 재생과 브로커 관측이 모두 같고 조회가 완전하면 READY(확정)이다', async () => {
    const h = await makeHarness();
    h.store.setBrokerObservation(ACCT, broker({ observedAt: h.clock.now() }));
    const result = await runReconciliation(h.deps, ACCT);
    expect(result.status).toBe('READY');
    expect(result.final).toBe(true);
    expect(result.items.every((i) => i.status === 'MATCH')).toBe(true);

    const r = await h.get(assetsUrl);
    expect(pick(r.body, 'state')).toBe('READY');
    expect(pick(r.body, 'data.reconciliation.state')).toBe('READY');
    expect(pick(r.body, 'data.reconciliation.recon_id')).toBe(result.reconId);
    expect(find(r.body, 'data.blocking_reasons', 'code', 'RECONCILIATION_BLOCKED')).toBeUndefined();
    expect(find(r.body, 'data.blocking_reasons', 'code', 'RECONCILIATION_NOT_READY')).toBeUndefined();
  });

  it('대사 불일치는 BLOCKED이고 신규 제출을 막는 이유가 나온다', async () => {
    const h = await makeHarness();
    await f01Done(h); // 원장 USD 702.00, 보유 3
    h.store.setBrokerObservation(
      ACCT,
      broker({
        cash: new Map([
          ['USD', { settled: dec('703.00'), unsettled: dec('0.00') }], // 1.00 차이
          ['KRW', { settled: dec('1000000'), unsettled: dec('0') }],
        ]),
        positions: new Map([['SYN-US-A', 3n]]),
      }),
    );
    const result = await runReconciliation(h.deps, ACCT);
    expect(result.status).toBe('BLOCKED');
    expect(result.final).toBe(false);
    expect(result.reasons.map((x) => x.code)).toContain('RECON_CASH_MISMATCH');
    expect(result.items.find((i) => i.itemKey === 'cash.USD.settled')).toMatchObject({ ledgerValue: '702.00', brokerValue: '703.00', status: 'MISMATCH' });

    const r = await h.get(assetsUrl);
    expect(pick(r.body, 'state')).toBe('BLOCKED');
    expect(pick(r.body, 'data.reconciliation.state')).toBe('BLOCKED');
    expect(find(r.body, 'data.blocking_reasons', 'code', 'RECONCILIATION_BLOCKED')).toBeDefined();
  });

  it('보유 수량이 다르면 RECON_POSITION_MISMATCH로 BLOCKED다', async () => {
    const h = await makeHarness();
    await f01Done(h);
    h.store.setBrokerObservation(
      ACCT,
      broker({
        cash: new Map([
          ['USD', { settled: dec('702.00'), unsettled: dec('0.00') }],
          ['KRW', { settled: dec('1000000'), unsettled: dec('0') }],
        ]),
        positions: new Map([['SYN-US-A', 2n]]),
      }),
    );
    const result = await runReconciliation(h.deps, ACCT);
    expect(result.status).toBe('BLOCKED');
    expect(result.reasons.map((x) => x.code)).toEqual(['RECON_POSITION_MISMATCH']);
  });

  it('조회가 불완전(PARTIAL·FAILED·관측 없음)하면 PROVISIONAL이고 확정으로 표시하지 않는다', async () => {
    const h = await makeHarness();
    const states: [string, BrokerObservation | undefined][] = [
      ['PARTIAL', broker({ queryStatus: 'PARTIAL', cash: new Map([['USD', { settled: dec('1000.00'), unsettled: dec('0.00') }]]), positions: new Map() })],
      ['FAILED', broker({ queryStatus: 'FAILED' })],
      ['NONE', undefined],
    ];
    for (const [name, obs] of states) {
      h.store.setBrokerObservation(ACCT, obs);
      const result = await runReconciliation(h.deps, ACCT);
      expect(result.status, name).toBe('PROVISIONAL');
      expect(result.final, name).toBe(false);
      expect(result.reasons.map((x) => x.code), name).toContain('RECON_QUERY_INCOMPLETE');
      const r = await h.get(assetsUrl);
      expect(pick(r.body, 'data.reconciliation.state'), name).toBe('PROVISIONAL');
      expect(pick(r.body, 'state'), name).toBe('PROVISIONAL');
      expect(find(r.body, 'data.blocking_reasons', 'code', 'RECONCILIATION_NOT_READY'), name).toBeDefined();
    }
    // 보지 못한 항목은 일치로도 0으로도 치지 않는다.
    h.store.setBrokerObservation(ACCT, broker({ queryStatus: 'PARTIAL', cash: new Map([['USD', { settled: dec('1000.00'), unsettled: dec('0.00') }]]), positions: new Map() }));
    const partial = await runReconciliation(h.deps, ACCT);
    expect(partial.items.find((i) => i.itemKey === 'cash.USD.settled')?.status).toBe('MATCH');
    expect(partial.items.find((i) => i.itemKey === 'cash.KRW.settled')).toMatchObject({ status: 'UNKNOWN', brokerValue: null });
    expect(partial.items.find((i) => i.itemKey === 'position.SYN-US-A.quantity')?.status).toBe('UNKNOWN');
  });

  it('불완전한 조회에서도 이미 보인 불일치는 BLOCKED다', async () => {
    const h = await makeHarness();
    h.store.setBrokerObservation(ACCT, broker({ queryStatus: 'PARTIAL', cash: new Map([['USD', { settled: dec('999.00'), unsettled: dec('0.00') }]]), positions: new Map() }));
    const result = await runReconciliation(h.deps, ACCT);
    expect(result.status).toBe('BLOCKED');
    expect(result.reasons.map((x) => x.code)).toEqual(expect.arrayContaining(['RECON_CASH_MISMATCH', 'RECON_QUERY_INCOMPLETE']));
  });

  it('대사를 한 번도 하지 않았으면 UNKNOWN이고, READY 대사 뒤에 원장이 바뀌면 PROVISIONAL로 내려간다', async () => {
    const h = await makeHarness();
    const first = await h.get(assetsUrl);
    expect(pick(first.body, 'data.reconciliation.state')).toBe('UNKNOWN');
    expect(pick(first.body, 'data.reconciliation.recon_id')).toBeNull();
    expect(pick(first.body, 'state')).toBe('UNKNOWN');

    h.store.setBrokerObservation(ACCT, broker());
    await runReconciliation(h.deps, ACCT);
    expect(pick((await h.get(assetsUrl)).body, 'data.reconciliation.state')).toBe('READY');

    await h.cashflow(ACCT, { event_id: 'LATE-DEP', kind: 'DEPOSIT', currency: 'USD', amount: '10.00', economic_at: '2027-03-10T14:40:00Z', source_ref: 'synbank:observed', complete: true });
    const after = await h.get(assetsUrl);
    expect(pick(after.body, 'data.reconciliation.state')).toBe('PROVISIONAL'); // 지금 원장을 확정한 대사가 아니다
    expect(pick(after.body, 'state')).toBe('PROVISIONAL');
    const listed = await h.get('/api/v1/accounts');
    expect(pick(find(listed.body, 'data', 'account_id', ACCT), 'reconciliation_state')).toBe('PROVISIONAL');
  });
});
