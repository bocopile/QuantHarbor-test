// AC-13~16 후보 생성: 수동 의도(PF-F03), 밴드(PF-F04), slot 멱등·불변·만료, 결제 전 매도대금·외화 부족, 최소 거래 금액. 모두 GET 응답과 유스케이스로 본다.
import { describe, expect, it } from 'vitest';
import { generateBandCandidates, proposeManualCandidate } from '../src/app/generate-candidates.ts';
import { candidateIdOf } from '../src/domain/candidate.ts';
import { cashOf, OTHER_TOKEN, pick } from './helpers/app.ts';
import { applyOk, f05Policy, makeHarness, openUsdAccount, pf4Policy, putPrice, setIn, settle, sell } from './helpers/m3.ts';

const ACCT = 'SYN-ACCT-1';

/** F05 정책에서 1회 주문 한도만 1,000으로 올린 정책(PF-F03의 9주 = 900이 한도에 걸리지 않게). */
const wideOrder = (h: Awaited<ReturnType<typeof makeHarness>>) => f05Policy(h, (p) => setIn(p, 'max_order_amount', '1000.00'));

async function pf4(a: string, b: string, cap: string, action: 'BLOCK' | 'NO_TRADE') {
  const h = await makeHarness();
  const acct = 'PF4';
  await openUsdAccount(h, acct, { positions: { 'SYN-US-A': a, 'SYN-US-E': b } });
  putPrice(h, 'SYN-US-A', '100.00');
  putPrice(h, 'SYN-US-E', '100.00');
  await applyOk(h, acct, pf4Policy(acct, cap, action));
  const gen = await generateBandCandidates(h.deps, acct);
  const rebalances = await h.get(`/api/v1/accounts/${acct}/rebalances`);
  return { h, acct, gen, decision: pick(rebalances.body, 'data.0') };
}

describe('AC-13 수동 의도 후보: 9주는 BLOCKED, 8주는 후보 (PF-F03)', () => {
  it('9주 매수 요청은 INSUFFICIENT_AVAILABLE_CASH로 BLOCKED이고 수량을 줄이지 않으며 최대 8주만 안내하고 환전 호출·원장 변화가 없다', async () => {
    const h = await makeHarness();
    await applyOk(h, ACCT, wideOrder(h));
    const before = (await h.get(`/api/v1/accounts/${ACCT}/assets`)).body;

    const r = await proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '9', intent: 'pf-f03' });
    expect(r.outcome.result).toBe('BLOCKED');
    expect(r.candidates).toHaveLength(0);
    const first = r.outcome.reasons[0];
    expect(first?.code).toBe('INSUFFICIENT_AVAILABLE_CASH');
    expect(first?.detail['required_amount']).toBe('909.00');
    expect(first?.detail['available_amount']).toBe('900.00');
    expect(first?.detail['max_affordable_qty']).toBe('8');
    expect(r.outcome.legs[0]?.quantity).toBe(9n); // 수량이 8로 바뀌지 않았다

    // 환전은 호출되지 않는다: 원장·현금·예약이 그대로이고, 필요한 금액만 안내한다.
    const fx = r.outcome.reasons.find((x) => x.code === 'FX_MANUAL_CONVERSION_REQUIRED');
    expect(fx?.detail['required_amount']).toBe('9.00');
    expect(fx?.detail['currency']).toBe('USD');
    const after = (await h.get(`/api/v1/accounts/${ACCT}/assets`)).body;
    expect(pick(after, 'data.cash')).toEqual(pick(before, 'data.cash'));
    expect(pick(after, 'data.ledger_seq')).toBe(pick(before, 'data.ledger_seq'));

    const list = await h.get(`/api/v1/accounts/${ACCT}/candidates`);
    expect(pick(list.body, 'data')).toEqual([]);
    const decision = pick((await h.get(`/api/v1/accounts/${ACCT}/rebalances`)).body, 'data.0');
    expect(pick(decision, 'trigger_type')).toBe('MANUAL');
    expect(pick(decision, 'result')).toBe('BLOCKED');
    expect(pick(decision, 'reasons.0.code')).toBe('INSUFFICIENT_AVAILABLE_CASH');
    expect(pick(decision, 'reasons.0.detail.max_affordable_qty')).toBe('8');
  });

  it('8주는 후보가 되고 예약 금액 808 · 수수료 상한 8 · 상한 가격 100이 응답에 있다', async () => {
    const h = await makeHarness();
    await applyOk(h, ACCT, wideOrder(h));
    const r = await proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '8', intent: 'pf-f03-8' });
    expect(r.outcome.result).toBe('CANDIDATE');
    const id = r.candidates[0]?.record.candidate.candidateId ?? '';
    const c = pick((await h.get(`/api/v1/accounts/${ACCT}/candidates/${id}`)).body, 'data');
    expect([pick(c, 'quantity'), pick(c, 'limit_price'), pick(c, 'fee_cap'), pick(c, 'reservation_amount'), pick(c, 'currency')]).toEqual(['8', '100.00', '8.00', '808.00', 'USD']);
    expect(pick(c, 'status')).toBe('ACTIVE');
    expect(pick(c, 'approval_status')).toBe('PENDING');
    expect(pick(c, 'web_controls')).toBe('DISABLED');
    expect(pick(c, 'cli_hint')).toContain(`--hash ${String(pick(c, 'content_hash'))}`);
  });

  it('활성 정책이 없거나 잘못된 입력이면 후보를 만들지 않는다', async () => {
    const h = await makeHarness();
    const none = await proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '1', intent: 'x' });
    expect(none.outcome.reasons.map((x) => x.code)).toEqual(['POLICY_NOT_ACTIVE']);
    await applyOk(h, ACCT, wideOrder(h));
    await expect(proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '1.5', intent: 'x' })).rejects.toMatchObject({ code: 'QUANTITY_NOT_INTEGER' });
    await expect(proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'HOLD', quantity: '1', intent: 'x' })).rejects.toMatchObject({ code: 'SCHEMA_REQUIRED_FIELD_MISSING' });
    const x = await proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-X', side: 'BUY', quantity: '1', intent: 'x' });
    expect(x.outcome.reasons[0]?.code).toBe('INSTRUMENT_EXCLUDED_LEVERAGED');
    const out = await proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-KR-A', side: 'BUY', quantity: '1', intent: 'x' });
    expect(out.outcome.reasons[0]?.code).toBe('INSTRUMENT_NOT_IN_POLICY');
  });
});

describe('AC-14 밴드 판단 (PF-F04)', () => {
  it('A 66% / B 34% 대 목표 60/40, 상한 0.10이면 후보이고 편차·turnover가 응답에 있다', async () => {
    const { gen, decision } = await pf4('66', '34', '0.10', 'NO_TRADE');
    expect(gen.outcome.result).toBe('CANDIDATE');
    expect(pick(decision, 'result')).toBe('CANDIDATE');
    expect(pick(decision, 'snapshot.max_abs_deviation')).toBe('0.060000');
    expect(pick(decision, 'snapshot.turnover')).toBe('0.060000');
    expect(pick(decision, 'snapshot.total_assets.amount')).toBe('10000.00');
    const a = (pick(decision, 'snapshot.weights') as { key: string }[]).find((w) => w.key === 'SYN-US-A');
    expect([pick(a, 'actual'), pick(a, 'target'), pick(a, 'deviation')]).toEqual(['0.660000', '0.600000', '0.060000']);
    // 매도 6주(A)는 후보, E 매수는 매도대금이 결제되기 전이라 BLOCKED다.
    expect(gen.candidates.map((c) => [c.record.candidate.instrumentId, c.record.candidate.side, c.record.candidate.quantity])).toEqual([['SYN-US-A', 'SELL', 6n]]);
    const legs = pick(decision, 'snapshot.legs') as { instrument_id: string; status: string; reason: { code: string } | null }[];
    expect(legs.map((l) => [l.instrument_id, l.status, l.reason?.code ?? null])).toEqual([
      ['SYN-US-A', 'CANDIDATE', null],
      ['SYN-US-E', 'BLOCKED', 'SETTLEMENT_PROCEEDS_PENDING'],
    ]);
  });

  it('상한 0.05이면 정책이 NO_TRADE일 때 거래 없음, BLOCK일 때 BLOCKED이고 둘 다 turnover 초과 이유가 붙고 후보는 0건이다', async () => {
    const noTrade = await pf4('66', '34', '0.05', 'NO_TRADE');
    expect(pick(noTrade.decision, 'result')).toBe('NONE');
    expect(pick(noTrade.decision, 'reasons.0.code')).toBe('REBALANCE_TURNOVER_CAP_EXCEEDED');
    expect(pick(noTrade.decision, 'reasons.0.detail.turnover_cap')).toBe('0.05');
    expect(noTrade.gen.candidates).toHaveLength(0);

    const block = await pf4('66', '34', '0.05', 'BLOCK');
    expect(pick(block.decision, 'result')).toBe('BLOCKED');
    expect(pick(block.decision, 'reasons.0.code')).toBe('REBALANCE_TURNOVER_CAP_EXCEEDED');
    expect(pick((await block.h.get(`/api/v1/accounts/${block.acct}/candidates`)).body, 'data')).toEqual([]);
  });

  it('turnover가 상한과 정확히 같으면(0.06) 초과가 아니라 후보다', async () => {
    const { gen } = await pf4('66', '34', '0.06', 'BLOCK');
    expect(gen.outcome.result).toBe('CANDIDATE');
    expect(gen.candidates).toHaveLength(1);
  });

  it('편차가 정확히 5%p(65/35)이면 거래 없음이고, 목표와 같으면(60/40) 편차 0이다', async () => {
    const edge = await pf4('65', '35', '0.10', 'NO_TRADE');
    expect(pick(edge.decision, 'result')).toBe('NONE');
    expect(pick(edge.decision, 'reasons.0.code')).toBe('REBALANCE_WITHIN_BAND');
    expect(pick(edge.decision, 'snapshot.max_abs_deviation')).toBe('0.050000');
    expect(edge.gen.candidates).toHaveLength(0);

    const same = await pf4('60', '40', '0.10', 'NO_TRADE');
    expect(pick(same.decision, 'result')).toBe('NONE');
    expect(pick(same.decision, 'snapshot.max_abs_deviation')).toBe('0.000000');
    expect((pick(same.decision, 'snapshot.weights') as { deviation: string }[]).map((w) => w.deviation)).toEqual(['0.000000', '0.000000', '0.000000']);
  });

  it('최소 거래 금액보다 작은 주문은 거래 없음이다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    await applyOk(h, ACCT, f05Policy(h, (p) => setIn(p, 'rebalance.min_trade_amount', '500.00')));
    const r = await generateBandCandidates(h.deps, ACCT); // 두 다리 모두 400 < 500
    expect(r.outcome.result).toBe('NONE');
    expect(r.outcome.reasons.map((x) => x.code)).toEqual(['REBALANCE_BELOW_MIN_TRADE']);
    expect(r.candidates).toHaveLength(0);
  });

  it('F05 fixture 그대로이면 시세가 있는 종목만 후보가 되고 시세 없는 종목은 이유와 함께 BLOCKED 다리다', async () => {
    const h = await makeHarness();
    await applyOk(h, ACCT, f05Policy(h)); // SYN-US-E 시세 없음
    const r = await generateBandCandidates(h.deps, ACCT);
    expect(r.outcome.result).toBe('CANDIDATE');
    expect(r.candidates.map((c) => c.record.candidate.instrumentId)).toEqual(['SYN-US-A']);
    expect(r.outcome.legs.find((l) => l.instrumentId === 'SYN-US-E')?.reasons[0]?.code).toBe('QUOTE_MISSING');
    const list = await h.get(`/api/v1/accounts/${ACCT}/candidates`);
    expect(pick(list.body, 'data.0.quantity')).toBe('4');
    expect(pick(list.body, 'data.0.reservation_amount')).toBe('404.00');
    expect(pick(list.body, 'data.0.ledger_seq')).toBe(pick((await h.get(`/api/v1/accounts/${ACCT}/assets`)).body, 'data.ledger_seq'));
    expect(pick(list.body, 'data.0.rationale.trigger')).toBe('BAND');
  });
});

describe('AC-15 후보 멱등·불변·만료', () => {
  it('같은 slot에서 생성을 두 번 하면 후보 ID가 하나이고 시세·원장이 바뀌어도 후보 값은 그대로다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    await applyOk(h, ACCT, f05Policy(h));
    const one = await generateBandCandidates(h.deps, ACCT);
    const ids = one.candidates.map((c) => c.record.candidate.candidateId).sort();
    expect(ids).toHaveLength(2);
    expect(one.candidates.every((c) => c.created)).toBe(true);
    const hashes = one.candidates.map((c) => c.record.candidate.contentHash).sort();

    h.clock.advance(2 * 60_000); // 같은 15분 slot 안
    putPrice(h, 'SYN-US-A', '105.00');
    putPrice(h, 'SYN-US-E', '100.00'); // 시세는 60초 안에 새로 들어와야 신선하다
    await h.ingest(ACCT, { event_id: 'DEP-LATE', event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: '50.00', economic_at: '2027-03-10T14:31:00Z', source_ref: 'test:m3' });
    const two = await generateBandCandidates(h.deps, ACCT);
    expect(two.candidates.map((c) => c.record.candidate.candidateId).sort()).toEqual(ids);
    expect(two.candidates.every((c) => !c.created)).toBe(true);

    const list = await h.get(`/api/v1/accounts/${ACCT}/candidates`);
    const rows = pick(list.body, 'data') as { candidate_id: string; content_hash: string; limit_price: string; instrument_id: string }[];
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.content_hash).sort()).toEqual(hashes);
    expect(rows.find((r) => r.instrument_id === 'SYN-US-A')?.limit_price).toBe('100.00'); // 105로 바뀌지 않았다
    expect(Object.isFrozen(one.candidates[0]?.record.candidate)).toBe(true);
  });

  it('동시에 여러 번 생성해도 후보는 의도마다 하나이고 ID는 계좌·정책 버전·slot·의도로만 정해진다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    await applyOk(h, ACCT, f05Policy(h));
    const runs = await Promise.all([1, 2, 3, 4, 5].map(() => generateBandCandidates(h.deps, ACCT)));
    const listed = pick((await h.get(`/api/v1/accounts/${ACCT}/candidates`)).body, 'data') as { candidate_id: string; policy_version_id: string; slot_start: string; instrument_id: string; side: string }[];
    expect(listed).toHaveLength(2);
    for (const r of runs) expect(r.candidates.map((c) => c.record.candidate.candidateId).sort()).toEqual(listed.map((x) => x.candidate_id).sort());
    for (const c of listed) {
      expect(c.candidate_id).toMatch(/^CND-[0-9a-f]{24}$/);
      const same = { accountId: ACCT, policyVersionId: c.policy_version_id, slotStart: Date.parse(c.slot_start), intentKey: `BAND:${c.instrument_id}:${c.side}` };
      expect(candidateIdOf(same)).toBe(c.candidate_id);
      expect(candidateIdOf({ ...same, slotStart: same.slotStart + 15 * 60_000 })).not.toBe(c.candidate_id);
      expect(candidateIdOf({ ...same, intentKey: 'BAND:SYN-US-E:SELL' })).not.toBe(c.candidate_id);
      expect(candidateIdOf({ ...same, policyVersionId: 'POL-X-v2' })).not.toBe(c.candidate_id);
    }
  });

  it('같은 의도의 활성 후보가 있으면 다음 slot에서도 겹쳐 만들지 않고, 만료 뒤 새 slot에서는 새 ID다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    await applyOk(h, ACCT, f05Policy(h));
    h.clock.set('2027-03-10T14:40:00Z'); // slot 14:30, 만료 14:55
    putPrice(h, 'SYN-US-A', '100.00');
    putPrice(h, 'SYN-US-E', '100.00');
    const first = await generateBandCandidates(h.deps, ACCT);
    const id = first.candidates[0]?.record.candidate.candidateId;
    expect(first.candidates[0]?.record.candidate.expiresAt).toBe(Date.parse('2027-03-10T14:55:00Z'));

    h.clock.set('2027-03-10T14:46:00Z'); // 다음 slot(14:45)이지만 같은 의도의 활성 후보가 있다
    putPrice(h, 'SYN-US-A', '100.00');
    putPrice(h, 'SYN-US-E', '100.00');
    const second = await generateBandCandidates(h.deps, ACCT);
    expect(second.candidates.map((c) => [c.record.candidate.candidateId, c.created])).toEqual(first.candidates.map((c) => [c.record.candidate.candidateId, false]));

    h.clock.set('2027-03-10T15:00:00Z'); // 만료(14:55) 뒤, 새 slot
    putPrice(h, 'SYN-US-A', '100.00');
    putPrice(h, 'SYN-US-E', '100.00');
    const third = await generateBandCandidates(h.deps, ACCT);
    expect(third.candidates.every((c) => c.created)).toBe(true);
    expect(third.candidates.map((c) => c.record.candidate.candidateId)).not.toContain(id);
    const expired = await h.get(`/api/v1/accounts/${ACCT}/candidates?status=EXPIRED`);
    expect(pick(expired.body, 'data')).toHaveLength(2);
    expect(pick(expired.body, 'data.0.status_reason')).toBe('CANDIDATE_EXPIRED');
    expect(pick((await h.get(`/api/v1/accounts/${ACCT}/candidates?status=ACTIVE`)).body, 'data')).toHaveLength(2);
  });

  it('만료는 생성+15분과 정규장 종료 중 이른 시각이다: 장중은 +15분, 종료 10분 전은 종료 시각, 조기 종료일은 13:00 ET', async () => {
    const expiresAfter = async (iso: string): Promise<{ created: string; expires: string }> => {
      const h = await makeHarness();
      h.clock.set(iso);
      putPrice(h, 'SYN-US-A', '100.00');
      putPrice(h, 'SYN-US-E', '100.00');
      await applyOk(h, ACCT, f05Policy(h));
      await generateBandCandidates(h.deps, ACCT);
      const row = pick((await h.get(`/api/v1/accounts/${ACCT}/candidates`)).body, 'data.0');
      return { created: String(pick(row, 'created_at')), expires: String(pick(row, 'expires_at')) };
    };
    expect(await expiresAfter('2027-03-10T14:30:00Z')).toEqual({ created: '2027-03-10T14:30:00Z', expires: '2027-03-10T14:45:00Z' }); // 15분이 먼저
    expect(await expiresAfter('2027-03-10T20:50:00Z')).toEqual({ created: '2027-03-10T20:50:00Z', expires: '2027-03-10T21:00:00Z' }); // 16:00 ET 종료가 먼저
    expect(await expiresAfter('2027-03-11T17:50:00Z')).toEqual({ created: '2027-03-11T17:50:00Z', expires: '2027-03-11T18:00:00Z' }); // 조기 종료 13:00 ET
  });

  it('정규장 밖에서는 후보를 만들지 않고 시장 닫힘 이유가 붙는다', async () => {
    const h = await makeHarness();
    await applyOk(h, ACCT, f05Policy(h));
    h.clock.set('2027-03-10T21:00:00Z'); // 16:00 ET 종료 정각은 불허
    putPrice(h, 'SYN-US-A', '100.00');
    putPrice(h, 'SYN-US-E', '100.00');
    const r = await generateBandCandidates(h.deps, ACCT);
    expect(r.outcome.result).toBe('BLOCKED');
    expect(r.outcome.reasons[0]?.code).toBe('MARKET_CLOSED_OUTSIDE_SESSION');
    expect(r.candidates).toHaveLength(0);
  });
});

describe('AC-16 결제 전 매도대금과 외화 부족', () => {
  /** 보유 A 6,100주 · E 3,400주(가격 10) + 매도 600주 대금 6,000(미결제). 목표 A 60% / E 40%, 현금 0. */
  async function proceedsScenario(settled: boolean) {
    const h = await makeHarness();
    const acct = 'PROC';
    await openUsdAccount(h, acct, { positions: { 'SYN-US-A': '6600', 'SYN-US-E': '3400' } });
    await sell(h, acct, 'SELL-1', 'SYN-US-A', '600', '6000.00');
    if (settled) await settle(h, acct, 'SELL-1', '6000.00');
    putPrice(h, 'SYN-US-A', '10.00');
    putPrice(h, 'SYN-US-E', '10.00');
    await applyOk(h, acct, pf4Policy(acct, '0.10', 'NO_TRADE'));
    const r = await generateBandCandidates(h.deps, acct);
    return { h, acct, r };
  }

  it('결제 사건 전에는 매도대금에 기대는 매수를 SETTLEMENT_PROCEEDS_PENDING으로 막고 결제 예정 시각을 알린다', async () => {
    const { h, acct, r } = await proceedsScenario(false);
    expect(r.outcome.result).toBe('BLOCKED');
    expect(r.candidates).toHaveLength(0);
    const e = r.outcome.legs.find((l) => l.instrumentId === 'SYN-US-E');
    expect(e?.status).toBe('BLOCKED');
    expect(e?.reasons[0]?.code).toBe('SETTLEMENT_PROCEEDS_PENDING');
    expect(e?.reasons[0]?.detail['pending_amount']).toBe('6000.00');
    expect(e?.reasons[0]?.detail['available_amount']).toBe('0.00');
    expect(e?.reasons[0]?.detail['next_settlement_at']).toBe('2027-03-11T14:30:00Z');
    // 자산 조회의 가용금은 결제된 현금만이다(미결제 6,000은 들어가지 않는다).
    const usd = pick((await h.get(`/api/v1/accounts/${acct}/assets`)).body, 'data.cash.0');
    expect([pick(usd, 'settled_cash'), pick(usd, 'unsettled_proceeds')]).toEqual(['0.00', '6000.00']);
    expect(pick(usd, 'available')).toBe('0.00');
  });

  it('결제 사건 뒤에는 같은 매수가 후보가 된다', async () => {
    const { h, acct, r } = await proceedsScenario(true);
    expect(r.outcome.result).toBe('CANDIDATE');
    expect(r.candidates.map((c) => [c.record.candidate.instrumentId, c.record.candidate.side, c.record.candidate.quantity])).toEqual([['SYN-US-E', 'BUY', 600n]]);
    const c = pick((await h.get(`/api/v1/accounts/${acct}/candidates`)).body, 'data.0');
    expect([pick(c, 'limit_price'), pick(c, 'reservation_amount')]).toEqual(['10.00', '6000.00']);
  });

  it('다른 통화에 현금이 있으면 모자란 금액을 수동 환전 필요 금액으로 안내하고 환전은 하지 않는다', async () => {
    const h = await makeHarness();
    await applyOk(h, ACCT, wideOrder(h));
    const r = await proposeManualCandidate(h.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '10', intent: 'fx' });
    expect(r.outcome.reasons.map((x) => x.code)).toEqual(['INSUFFICIENT_AVAILABLE_CASH', 'FX_MANUAL_CONVERSION_REQUIRED']);
    expect(r.outcome.reasons[1]?.detail['required_amount']).toBe('110.00'); // 1,010 − 900
    const krw = cashOf((await h.get(`/api/v1/accounts/${ACCT}/assets`)).body, 'KRW');
    expect(pick(krw, 'settled_cash')).toBe('1000000');
    expect(await h.deps.store.verifiedFx()).toEqual([]);
  });

  it('다른 통화 현금이 없으면 환전 안내 없이 가용금 부족만 알린다', async () => {
    const h = await makeHarness();
    await openUsdAccount(h, 'USD-ONLY', { cash: '1000.00' });
    putPrice(h, 'SYN-US-A', '100.00');
    await applyOk(h, 'USD-ONLY', f05Policy(h, (p) => {
      setIn(p, 'account_id', 'USD-ONLY');
      setIn(p, 'max_order_amount', '1000.00');
    }));
    const r = await proposeManualCandidate(h.deps, 'USD-ONLY', { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '10', intent: 'fx' });
    expect(r.outcome.reasons.map((x) => x.code)).toEqual(['INSUFFICIENT_AVAILABLE_CASH']);
  });
});

describe('후보 조회 API', () => {
  it('후보 목록은 status 필터와 페이지를 지키고 모르는 쿼리·값은 400, 다른 계좌 토큰은 403, 없는 후보는 404, 쓰기는 405다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    await applyOk(h, ACCT, f05Policy(h));
    await generateBandCandidates(h.deps, ACCT);
    const base = `/api/v1/accounts/${ACCT}/candidates`;
    const page1 = await h.get(`${base}?limit=1`);
    expect(pick(page1.body, 'data')).toHaveLength(1);
    expect(pick(page1.body, 'page.complete')).toBe(false);
    const page2 = await h.get(`${base}?limit=1&cursor=${String(pick(page1.body, 'page.next_cursor'))}`);
    expect(pick(page2.body, 'data')).toHaveLength(1);
    expect(pick(page2.body, 'page.complete')).toBe(true);
    expect(pick(page2.body, 'data.0.candidate_id')).not.toBe(pick(page1.body, 'data.0.candidate_id'));

    expect((await h.get(`${base}?status=CONSUMED`)).body).toMatchObject({ state: 'EMPTY', data: [] });
    expect((await h.get(`${base}?status=NOPE`)).status).toBe(400);
    expect((await h.get(`${base}?foo=1`)).status).toBe(400);
    expect((await h.get(`${base}?limit=0`)).status).toBe(400);
    expect((await h.get(base, OTHER_TOKEN)).status).toBe(403);
    expect((await h.get(`${base}/CND-nope`)).status).toBe(404);
    expect((await h.get(`${base}/CND-nope`, null)).status).toBe(401);
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) expect((await h.send(m, base)).status).toBe(405);
  });

  it('금액·수량·비중은 모두 decimal 문자열이고 JSON number는 seq·version·ledger_seq 같은 정수뿐이다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    await applyOk(h, ACCT, f05Policy(h));
    await generateBandCandidates(h.deps, ACCT);
    const numbers = (v: unknown, path = ''): string[] =>
      typeof v === 'number' ? [path] : Array.isArray(v) ? v.flatMap((x, i) => numbers(x, `${path}.${i}`)) : typeof v === 'object' && v !== null ? Object.entries(v).flatMap(([k, x]) => numbers(x, `${path}.${k}`)) : [];
    for (const url of ['policies', 'candidates', 'rebalances']) {
      const body = (await h.get(`/api/v1/accounts/${ACCT}/${url}`)).body;
      const leaves = numbers(pick(body, 'data')).map((p) => p.replace(/\.\d+/g, ''));
      for (const leaf of leaves) expect(['.version', '.ledger_seq', '.snapshot.ledger_seq', '.content.schema_version'], `${url}${leaf}`).toContain(leaf);
    }
  });
});
