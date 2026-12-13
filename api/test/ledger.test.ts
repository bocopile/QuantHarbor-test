// AC-6·AC-7·AC-8: 원장 멱등·충돌·UNKNOWN 원가, F01 재생, 외부 입출금 관측. 읽기는 HTTP, 쓰기는 유스케이스로 한다.
// 기대값은 기획서 9.1(F01)·12.4(PF-F05)의 숫자와 센트 정수 oracle에서 나온다(구현 코드를 돌려 얻은 값이 아니다).
import { describe, expect, it } from 'vitest';
import { sha256OfToken } from '../src/adapters/memory/store.ts';
import { Decimal, FxRate } from '../src/domain/decimal.ts';
import { buyFill, cashOf, find, ingestAll, makeHarness, numberLeaves, pick, positionOf, VIEWER_TOKEN } from './helpers/app.ts';

const ACCT = 'SYN-ACCT-1';
const assetsUrl = (id = ACCT) => `/api/v1/accounts/${id}/assets`;
const ledgerUrl = (id = ACCT) => `/api/v1/accounts/${id}/ledger`;
const dec = (s: string) => Decimal.parse(s);
const IMPORT_TOKEN = 'fake-qh-test-import-token-000000000003'; // agentcrew:allow-secret

const deposit = (eventId: string, amount: string) => ({
  event_id: eventId,
  kind: 'DEPOSIT',
  currency: 'USD',
  amount,
  economic_at: '2027-03-10T14:40:00Z',
  source_ref: 'synbank:observed',
  complete: true,
});

describe('AC-6 원장 멱등·충돌·미지원·UNKNOWN 원가', () => {
  it('같은 event_id·같은 payload 재처리 시 현금·보유 변화가 1회뿐이다', async () => {
    const h = await makeHarness();
    const [fill, fee] = buyFill('DUP-FILL-1', '1', '99.00', '1.00');
    const first = await h.ingest(ACCT, fill);
    const again = await h.ingest(ACCT, fill);
    await h.ingest(ACCT, fee);
    await h.ingest(ACCT, fee);

    expect(first.outcome).toBe('APPENDED');
    expect(again.outcome).toBe('DUPLICATE');
    const r = await h.get(assetsUrl());
    expect(pick(cashOf(r.body, 'USD'), 'settled_cash')).toBe('900.00'); // 1000 − 99 − 1, 두 번 빼지 않는다
    expect(pick(positionOf(r.body, 'SYN-US-A'), 'quantity')).toBe('1');
    const ledger = await h.get(ledgerUrl());
    const ids = (pick(ledger.body, 'data') as { event_id: string }[]).map((e) => e.event_id);
    expect(ids.filter((id) => id === 'DUP-FILL-1')).toHaveLength(1);
  });

  it('같은 event_id·다른 payload는 CONFLICT로 거부된다', async () => {
    const h = await makeHarness();
    const [fill] = buyFill('CONF-FILL-1', '1', '99.00', '1.00');
    await h.ingest(ACCT, fill);
    const changed = buyFill('CONF-FILL-1', '1', '98.00', '1.00')[0];
    await expect(h.ingest(ACCT, changed)).rejects.toMatchObject({ code: 'LEDGER_EVENT_CONFLICT' });

    const r = await h.get(assetsUrl());
    expect(pick(cashOf(r.body, 'USD'), 'settled_cash')).toBe('901.00'); // 첫 사건(−99)만 반영, 충돌 사건은 효과 0
  });

  it('원가 누락 import는 원가 UNKNOWN으로 남고 0이 되지 않는다', async () => {
    const h = await makeHarness();
    h.store.addAccount({ accountId: 'IMPORT-NOCOST', displayName: 'import without cost', currencies: ['USD'], cashFloor: { USD: dec('100.00') } });
    h.store.addPrincipal(sha256OfToken(IMPORT_TOKEN), { principalId: 'PRN-IMPORT', role: 'VIEWER', accountIds: new Set(['IMPORT-NOCOST']) });
    await h.ingest('IMPORT-NOCOST', { event_id: 'IMP-CASH', event_type: 'BASELINE_CASH', currency: 'USD', settled_cash_delta: '500.00', economic_at: '2027-03-10T14:30:00Z', source_ref: 'import:test' });
    await h.ingest('IMPORT-NOCOST', { event_id: 'IMP-POS', event_type: 'BASELINE_POSITION', currency: 'USD', instrument_id: 'SYN-US-A', quantity_delta: '5', economic_at: '2027-03-10T14:30:00Z', source_ref: 'import:test' });

    const r = await h.get(assetsUrl('IMPORT-NOCOST'), IMPORT_TOKEN);
    const p = positionOf(r.body, 'SYN-US-A');
    expect(pick(p, 'quantity')).toBe('5');
    expect(pick(p, 'cost_basis.state')).toBe('UNKNOWN');
    expect(pick(p, 'cost_basis.amount')).toBeNull();
    expect(pick(p, 'cost_basis.reason.code')).toBe('COST_UNKNOWN');
    expect(pick(p, 'unrealized_pnl.state')).toBe('UNKNOWN'); // 평가가 READY여도 원가를 모르면 손익을 만들지 않는다
    expect(pick(p, 'market_value.amount')).toBe('500.00'); // 평가는 원가와 무관하게 5 × 100.00
    const ledger = await h.get(ledgerUrl('IMPORT-NOCOST'), IMPORT_TOKEN);
    expect(pick(find(ledger.body, 'data', 'event_id', 'IMP-POS'), 'cost_status')).toBe('UNKNOWN');
    expect(pick(find(ledger.body, 'data', 'event_id', 'IMP-POS'), 'cost_delta')).toBeNull();
  });

  it('계좌 import(baseline)를 같은 내용으로 다시 넣으면 효과 1회, 같은 통화에 다른 baseline은 IMPORT_CONFLICT다', async () => {
    const h = await makeHarness();
    const before = await h.get(ledgerUrl());
    const baseline = {
      event_id: `BASE-${ACCT}-CASH-USD`,
      event_type: 'BASELINE_CASH',
      currency: 'USD',
      settled_cash_delta: '1000.00',
      economic_at: '2027-03-10T14:30:00Z',
      source_ref: 'fixture:core-v1',
    };
    expect((await h.ingest(ACCT, baseline)).outcome).toBe('DUPLICATE');
    await expect(h.ingest(ACCT, { ...baseline, event_id: 'BASE-OTHER-ID' })).rejects.toMatchObject({ code: 'IMPORT_CONFLICT' });
    const after = await h.get(ledgerUrl());
    expect(pick(after.body, 'data')).toEqual(pick(before.body, 'data'));
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1000.00');
  });

  it('미지원 유형(dividend·split·fx·tax·정정)은 LEDGER_EVENT_TYPE_UNSUPPORTED로 거부되고 원장은 그대로다', async () => {
    const h = await makeHarness();
    const before = pick((await h.get(ledgerUrl())).body, 'data_version');
    for (const type of ['DIVIDEND', 'SPLIT', 'FX', 'TAX', 'CORRECTION']) {
      await expect(
        h.ingest(ACCT, { event_id: `UNSUP-${type}`, event_type: type, currency: 'USD', settled_cash_delta: '10.00', economic_at: '2027-03-10T14:40:00Z', source_ref: 'test:unsupported' }),
      ).rejects.toMatchObject({ code: 'LEDGER_EVENT_TYPE_UNSUPPORTED' });
    }
    expect(pick((await h.get(ledgerUrl())).body, 'data_version')).toBe(before);
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1000.00');
  });

  it('원장 사건은 HTTP로 수정·삭제할 수 없고(405) 응답에서 꺼낸 사건을 바꿔도 저장소는 그대로다', async () => {
    const h = await makeHarness();
    const before = pick((await h.get(ledgerUrl())).body, 'data');
    for (const method of ['PUT', 'PATCH', 'DELETE', 'POST'] as const) {
      const r = await h.send(method, `${ledgerUrl()}/BASE-${ACCT}-CASH-USD`);
      expect(r.status, method).toBe(405);
      const r2 = await h.send(method, ledgerUrl());
      expect(r2.status, method).toBe(405);
    }
    // 저장소가 돌려준 사건 객체는 얼려 있다.
    const stored = await h.store.ledgerAll(ACCT);
    expect(() => {
      (stored[0] as { seq: number }).seq = 99;
    }).toThrow(TypeError);
    expect(pick((await h.get(ledgerUrl())).body, 'data')).toEqual(before);
  });
});

describe('AC-7 F01 사건열 재생과 FX 없는 통합값', () => {
  // 센트 정수 oracle: 구현과 따로, 9.1의 숫자로 단계별 기대값을 계산한다.
  const cents = (c: bigint): string => `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`;

  it('F01 사건열 재생 값이 단계마다 (1000,303,597)→(900,202,598,보유1)→(702,0,602,보유3,원가298), 평가 300·손익 2와 일치한다', async () => {
    const h = await makeHarness();
    const usd = async () => (await h.get(assetsUrl())).body;

    // 단계 0: 예약 303 (주문 BUY 3 @ 100 + 비용 3)
    h.store.setCashReservation(ACCT, 'USD', dec('303.00'));
    let b = await usd();
    expect(pick(cashOf(b, 'USD'), 'settled_cash')).toBe(cents(100000n));
    expect(pick(cashOf(b, 'USD'), 'reserved')).toBe(cents(30300n));
    expect(pick(cashOf(b, 'USD'), 'cash_floor')).toBe('100.00');
    expect(pick(cashOf(b, 'USD'), 'available')).toBe(cents(100000n - 30300n - 10000n)); // 597.00
    expect(pick(cashOf(b, 'USD'), 'available')).toBe('597.00');
    expect(pick(positionOf(b, 'SYN-US-A'), 'quantity')).toBe('0');

    // 단계 1: 1주 @99 + 수수료 1, 남은 예약 202
    await ingestAll(h, ACCT, buyFill('F01-FILL-1', '1', '99.00', '1.00'));
    h.store.setCashReservation(ACCT, 'USD', dec('202.00'));
    b = await usd();
    expect(pick(cashOf(b, 'USD'), 'settled_cash')).toBe(cents(100000n - 9900n - 100n)); // 900.00
    expect(pick(cashOf(b, 'USD'), 'reserved')).toBe('202.00');
    expect(pick(cashOf(b, 'USD'), 'available')).toBe('598.00');
    expect(pick(positionOf(b, 'SYN-US-A'), 'quantity')).toBe('1');

    // 같은 fill을 다시 받아도 변화가 없다.
    await ingestAll(h, ACCT, buyFill('F01-FILL-1', '1', '99.00', '1.00'));
    expect(pick(cashOf(await usd(), 'USD'), 'settled_cash')).toBe('900.00');

    // 단계 2: 2주 @98 + 수수료 2, 예약 0
    await ingestAll(h, ACCT, buyFill('F01-FILL-2', '2', '98.00', '2.00'));
    h.store.setCashReservation(ACCT, 'USD', dec('0.00'));
    b = await usd();
    expect(pick(cashOf(b, 'USD'), 'settled_cash')).toBe(cents(100000n - 9900n - 100n - 2n * 9800n - 200n)); // 702.00
    expect(pick(cashOf(b, 'USD'), 'reserved')).toBe('0.00');
    expect(pick(cashOf(b, 'USD'), 'available')).toBe('602.00');
    const p = positionOf(b, 'SYN-US-A');
    expect(pick(p, 'quantity')).toBe('3');
    expect(pick(p, 'cost_basis.amount')).toBe(cents(9900n + 100n + 2n * 9800n + 200n)); // 298.00
    expect(pick(p, 'cost_basis.amount')).toBe('298.00');

    // 평가 100 → 평가액 300, 수수료 포함 원가 기준 미실현 손익 2
    expect(pick(p, 'price.state')).toBe('READY');
    expect(pick(p, 'price.price')).toBe('100.00');
    expect(pick(p, 'market_value.amount')).toBe(cents(3n * 10000n));
    expect(pick(p, 'unrealized_pnl.amount')).toBe(cents(3n * 10000n - 29800n)); // 2.00
    expect(pick(p, 'unrealized_pnl.amount')).toBe('2.00');
    // KRW 쪽은 건드리지 않았다.
    expect(pick(cashOf(b, 'KRW'), 'settled_cash')).toBe('1000000');
  });

  it('검증된 FX가 없으면 /assets의 통합 순자산 state가 UNKNOWN이고 이유는 FX_UNVERIFIED다', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, [...buyFill('F01-FILL-1', '1', '99.00', '1.00'), ...buyFill('F01-FILL-2', '2', '98.00', '2.00')]);
    const r = await h.get(assetsUrl());
    expect(pick(r.body, 'data.combined_net_worth.state')).toBe('UNKNOWN');
    expect(pick(r.body, 'data.combined_net_worth.amount')).toBeNull();
    expect(pick(r.body, 'data.combined_net_worth.reason.code')).toBe('FX_UNVERIFIED');
    // 통화별 값은 그대로 보인다: USD 702.00 + 300.00, KRW 1,000,000
    expect(pick(find(r.body, 'data.sleeves', 'currency', 'USD'), 'total_assets.amount')).toBe('1002.00');
    expect(pick(find(r.body, 'data.sleeves', 'currency', 'KRW'), 'total_assets.amount')).toBe('1000000');
  });

  it('검증된 FX가 있으면 통합 순자산은 KRW로 합산된다(1002.00 USD × 1300 + 1,000,000)', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, [...buyFill('F01-FILL-1', '1', '99.00', '1.00'), ...buyFill('F01-FILL-2', '2', '98.00', '2.00')]);
    h.store.addVerifiedFx(FxRate.parse({ base: 'USD', quote: 'KRW', rate: '1300' }));
    const r = await h.get(assetsUrl());
    expect(pick(r.body, 'data.combined_net_worth.state')).toBe('READY');
    expect(pick(r.body, 'data.combined_net_worth.currency')).toBe('KRW');
    expect(pick(r.body, 'data.combined_net_worth.amount')).toBe(String(1002n * 1300n + 1000000n)); // 2302600
  });

  it('매도대금은 결제 전까지 미결제로 따로 보이고 가용금에 들어가지 않으며, 결제 사건 뒤에 현금이 된다', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, [...buyFill('F01-FILL-1', '1', '99.00', '1.00'), ...buyFill('F01-FILL-2', '2', '98.00', '2.00')]);
    await h.ingest(ACCT, {
      event_id: 'SELL-1',
      event_type: 'TRADE',
      currency: 'USD',
      instrument_id: 'SYN-US-A',
      quantity_delta: '-1',
      unsettled_cash_delta: '101.00',
      settle_at: '2027-03-15T13:30:00Z',
      economic_at: '2027-03-11T15:00:00Z',
      source_ref: 'synbroker:SELL-1',
    });
    let r = await h.get(assetsUrl());
    expect(pick(cashOf(r.body, 'USD'), 'settled_cash')).toBe('702.00');
    expect(pick(cashOf(r.body, 'USD'), 'unsettled_proceeds')).toBe('101.00');
    expect(pick(cashOf(r.body, 'USD'), 'available')).toBe('602.00'); // 미결제 대금을 미리 쓰지 않는다
    expect(pick(cashOf(r.body, 'USD'), 'next_settlement_at')).toBe('2027-03-15T13:30:00Z');
    const p = positionOf(r.body, 'SYN-US-A');
    expect(pick(p, 'quantity')).toBe('2');
    expect(pick(p, 'cost_basis.amount')).toBe('198.67'); // 298 × 2/3
    expect(pick(p, 'unrealized_pnl.amount')).toBe('1.33'); // 200 − 198.666…

    await h.ingest(ACCT, {
      event_id: 'SETTLE-SELL-1',
      event_type: 'SETTLEMENT',
      currency: 'USD',
      settled_cash_delta: '101.00',
      unsettled_cash_delta: '-101.00',
      parent_ref: 'SELL-1',
      economic_at: '2027-03-15T13:30:00Z',
      source_ref: 'synbroker:SETTLE-SELL-1',
    });
    r = await h.get(assetsUrl());
    expect(pick(cashOf(r.body, 'USD'), 'settled_cash')).toBe('803.00');
    expect(pick(cashOf(r.body, 'USD'), 'unsettled_proceeds')).toBe('0.00');
    expect(pick(cashOf(r.body, 'USD'), 'available')).toBe('703.00');
    expect(pick(cashOf(r.body, 'USD'), 'next_settlement_at')).toBeNull();
  });
});

describe('AC-8 합성 외부 입출금 관측', () => {
  it('PF-F05 입금 100 → 1,100, 출금 50 → 1,050이고 같은 event_id는 효과 1회, 같은 ID 다른 payload는 거부된다', async () => {
    const h = await makeHarness();
    const dep = deposit('PF-F05-DEP-1', '100.00');
    expect((await h.cashflow(ACCT, dep)).outcome).toBe('APPENDED');
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1100.00');
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'reserved')).toBe('0.00');

    expect((await h.cashflow(ACCT, dep)).outcome).toBe('DUPLICATE'); // 반복
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1100.00');
    await expect(h.cashflow(ACCT, deposit('PF-F05-DEP-1', '999.00'))).rejects.toMatchObject({ code: 'LEDGER_EVENT_CONFLICT' });

    const wd = { ...deposit('PF-F05-WD-1', '50.00'), kind: 'WITHDRAWAL' };
    await h.cashflow(ACCT, wd);
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1050.00');
    await h.cashflow(ACCT, wd);
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1050.00');
  });

  it('불완전한 입금 관측으로는 잔액을 늘리지 않는다(OBSERVATION_INCOMPLETE)', async () => {
    const h = await makeHarness();
    await expect(h.cashflow(ACCT, { ...deposit('PF-F05-DEP-X', '100.00'), complete: false })).rejects.toMatchObject({ code: 'OBSERVATION_INCOMPLETE' });
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1000.00');
    expect(pick((await h.get(ledgerUrl())).body, 'data')).not.toContainEqual(expect.objectContaining({ event_id: 'PF-F05-DEP-X' }));
  });

  it('입출금은 수익이 아니다: 원장에는 현금흐름으로 표시되고 보유 원가·미실현 손익은 변하지 않는다', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, buyFill('F01-FILL-1', '1', '99.00', '1.00'));
    const before = positionOf((await h.get(assetsUrl())).body, 'SYN-US-A');
    await h.cashflow(ACCT, deposit('PF-F05-DEP-1', '100.00'));
    await h.cashflow(ACCT, { ...deposit('PF-F05-WD-1', '50.00'), kind: 'WITHDRAWAL' });
    const after = positionOf((await h.get(assetsUrl())).body, 'SYN-US-A');
    expect(pick(after, 'cost_basis.amount')).toBe(pick(before, 'cost_basis.amount'));
    expect(pick(after, 'unrealized_pnl.amount')).toBe(pick(before, 'unrealized_pnl.amount'));
    const ledger = (await h.get(ledgerUrl())).body;
    expect(pick(find(ledger, 'data', 'event_id', 'PF-F05-DEP-1'), 'is_cashflow')).toBe(true);
    expect(pick(find(ledger, 'data', 'event_id', 'PF-F05-WD-1'), 'is_cashflow')).toBe(true);
    expect(pick(find(ledger, 'data', 'event_id', 'F01-FILL-1'), 'is_cashflow')).toBe(false);
    expect(pick(find(ledger, 'data', 'event_id', 'PF-F05-WD-1'), 'settled_cash_delta')).toBe('-50.00');
  });

  it('출금은 가용금(결제 현금 − 예약 − 하한)을 넘으면 WITHDRAWAL_EXCEEDS_CASH로 거부된다', async () => {
    const h = await makeHarness();
    h.store.setCashReservation(ACCT, 'USD', dec('303.00')); // 가용 597.00
    await expect(h.cashflow(ACCT, { ...deposit('WD-TOO-MUCH', '597.01'), kind: 'WITHDRAWAL' })).rejects.toMatchObject({ code: 'WITHDRAWAL_EXCEEDS_CASH' });
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'settled_cash')).toBe('1000.00');
    await h.cashflow(ACCT, { ...deposit('WD-EXACT', '597.00'), kind: 'WITHDRAWAL' });
    expect(pick(cashOf((await h.get(assetsUrl())).body, 'USD'), 'available')).toBe('0.00');
  });
});

describe('값 표기', () => {
  it('금액·수량·비중은 전부 decimal 문자열이고 JSON number는 seq·ledger_seq 정수뿐이다', async () => {
    const h = await makeHarness();
    await ingestAll(h, ACCT, buyFill('F01-FILL-1', '1', '99.00', '1.00'));
    const a = await h.get(assetsUrl(), VIEWER_TOKEN);
    expect(numberLeaves(pick(a.body, 'data'))).toEqual(['ledger_seq']);
    const l = await h.get(ledgerUrl());
    const leaves = new Set(numberLeaves(pick(l.body, 'data')).map((p) => p.replace(/^\d+\./, '')));
    expect([...leaves]).toEqual(['seq']);
  });
});
