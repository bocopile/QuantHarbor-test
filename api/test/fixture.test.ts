// M0 fixture core-v1이 기획서 9.1 · 12.4(PF-F03~F06) · 기획 답과 같은 값을 동결했는지 본다.
// 기대값은 기획서 문장에서 옮긴 상수이거나, 구현과 따로 센트 정수로 계산한 값이다.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatInstant, parseInstant } from '../src/domain/clock.ts';
import { Decimal } from '../src/domain/decimal.ts';
import { loadCoreV1 } from '../src/fixtures/core-v1.ts';

const core = loadCoreV1();
const sc = core.raw.scenarios;
/** "99.00" → 9900n (센트 정수). Decimal을 쓰지 않는 독립 oracle. */
const cents = (s: string): bigint => BigInt(s.replace('.', ''));
const fmt = (c: bigint): string => `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`;

describe('fixture 구조', () => {
  it('환경은 SYNTHETIC, 통화 표시 자릿수는 USD 2·KRW 0, FX는 없음으로 시작한다', () => {
    expect(core.raw.environment).toBe('SYNTHETIC');
    expect(core.raw.currencies).toEqual({ USD: { exponent: 2 }, KRW: { exponent: 0 } });
    expect(core.raw.fx).toEqual([]);
  });

  it('초기 가상 시계는 2027-03-10T14:30:00Z(US 개장 정각)다', () => {
    expect(formatInstant(core.initialClock)).toBe('2027-03-10T14:30:00Z');
    expect(core.calendar.check('US', core.initialClock).open).toBe(true);
  });

  it('초기 계좌는 USD 1,000.00 · KRW 1,000,000 · USD 하한 100.00 · 예약 0 · SYN-US-A 0주 · 가격 100.00이고 F02~F04는 계좌를 따로 쓴다', () => {
    const accounts = core.raw.accounts;
    expect(accounts.map((a) => a.account_id)).toEqual(['SYN-ACCT-1', 'SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04', 'SYN-ACCT-2']);
    for (const a of accounts) {
      expect(a.cash).toEqual({ USD: '1000.00', KRW: '1000000' });
      expect(a.cash_floor).toEqual({ USD: '100.00' });
      expect(a.reserved).toEqual({ USD: '0.00' });
      expect(a.positions).toEqual({ 'SYN-US-A': '0' });
      expect(a.marks['SYN-US-A']).toEqual({ amount: '100.00', currency: 'USD' });
    }
    expect(new Set(accounts.map((a) => a.account_id)).size).toBe(accounts.length);
    expect(sc.F01.account_id).toBe('SYN-ACCT-1');
    expect([sc.F02.account_id, sc.F03.account_id, sc.F04.account_id]).toEqual(['SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04']);
  });

  it('설정 값: 신선도 60초 · 분석 slot 15분 · 후보 TTL 15분이 서로 다른 키로 있다', () => {
    expect(core.raw.settings).toEqual({ quote_freshness_seconds: 60, analysis_slot_minutes: 15, candidate_ttl_minutes: 15 });
  });
});

describe('9.1 F01 유효 주문', () => {
  it('기획서 값: 예약 303, 현금 1000, 하한 100, 가용 597', () => {
    expect(sc.F01.initial).toEqual({ reserved: '303.00', cash: '1000.00', floor: '100.00', available: '597.00' });
    expect(sc.F01.order).toMatchObject({ instrument_id: 'SYN-US-A', side: 'BUY', qty: '3', limit_price: '100.00', fee_per_share: '1.00' });
  });

  it('체결 1주 @99 + fee 1 → 현금 900·보유 1·예약 202·가용 598, 2주 @98 + fee 2 → 현금 702·보유 3·예약 0·가용 602·원가 298', () => {
    const [f1, f2] = sc.F01.fills;
    expect(f1?.after).toEqual({ cash: '900.00', position: '1', reserved: '202.00', available: '598.00' });
    expect(f2?.after).toEqual({ cash: '702.00', position: '3', reserved: '0.00', available: '602.00', book_cost: '298.00' });
    expect(sc.F01.duplicate_fill_effect).toBe('NONE');
  });

  it('센트 정수 oracle이 fixture의 입력에서 같은 값을 만든다', () => {
    const o = sc.F01.order;
    const qty = BigInt(o.qty);
    const reserved0 = qty * (cents(o.limit_price) + cents(o.fee_per_share));
    expect(fmt(reserved0)).toBe(sc.F01.initial.reserved);
    expect(fmt(cents(sc.F01.initial.cash) - reserved0 - cents(sc.F01.initial.floor))).toBe('597.00');
    let cash = cents(sc.F01.initial.cash);
    let reserved = reserved0;
    let position = 0n;
    let book = 0n;
    for (const f of sc.F01.fills) {
      const q = BigInt(f.qty);
      cash -= q * cents(f.price) + cents(f.fee);
      book += q * cents(f.price) + cents(f.fee);
      reserved -= q * (cents(o.limit_price) + cents(o.fee_per_share));
      position += q;
      expect(fmt(cash)).toBe(f.after.cash);
      expect(fmt(reserved)).toBe(f.after.reserved);
      expect(position.toString()).toBe(f.after.position);
      expect(fmt(cash - reserved - cents(sc.F01.initial.floor))).toBe(f.after.available);
    }
    expect(fmt(book)).toBe('298.00');
    const marketValue = position * cents(sc.F01.valuation.mark_price);
    expect(fmt(marketValue)).toBe(sc.F01.valuation.market_value);
    expect(fmt(marketValue - book)).toBe(sc.F01.valuation.unrealized_pnl);
    expect(sc.F01.valuation).toEqual({ mark_price: '100.00', market_value: '300.00', unrealized_pnl: '2.00' });
  });
});

describe('9.1 F02~F04', () => {
  it('F02 취소: 취소 요청 중에도 예약 202 유지 → 확인 후 예약 0·현금 900·보유 1·가용 800', () => {
    expect(sc.F02.cancel_pending.reserved).toBe('202.00');
    expect(sc.F02.cancel_confirmed).toEqual({ reserved: '0.00', cash: '900.00', position: '1', available: '800.00' });
    expect(fmt(cents('900.00') - cents('0.00') - cents('100.00'))).toBe('800.00');
  });

  it('F03 UNKNOWN: 예약 303·가용 597 유지, 외부 제출 횟수 1, 접수 확인 전 해제 금지', () => {
    expect(sc.F03).toMatchObject({ initial_reserved: '303.00', available_while_unknown: '597.00', broker_submit_count: 1, release_before_ack_confirmed: false });
  });

  it('F04 경쟁: 후보 둘 각각 505 예약, 합 1010 > 가용 900이라 한 건만 허용하고 총 예약은 900 이하', () => {
    const [a, b] = sc.F04.candidates;
    const each = 5n * (cents('100.00') + cents('1.00'));
    expect([a?.reserved, b?.reserved]).toEqual([fmt(each), fmt(each)]);
    expect(fmt(each)).toBe('505.00');
    expect(sc.F04.combined_reserved).toBe(fmt(each * 2n));
    expect(each * 2n > cents(sc.F04.available)).toBe(true);
    expect(sc.F04.winners_allowed).toBe(1);
    expect(each <= cents(sc.F04.max_total_reserved)).toBe(true);
  });
});

describe('12.4 PF-F03~F06', () => {
  it('PF-F03: 9주 비용 909 > 가용 900이라 BLOCKED, 최대 8주 = 808·잔여 192·가용 92, 자동 축소 없음', () => {
    const p = sc['PF-F03'];
    const per = cents(p.price) + cents(p.fee_per_share);
    expect(fmt(9n * per)).toBe(p.required);
    expect(p).toMatchObject({ required: '909.00', available: '900.00', result: 'BLOCKED', code: 'INSUFFICIENT_AVAILABLE_CASH', auto_reduce: false });
    expect(9n * per > cents(p.available)).toBe(true);
    expect(fmt(8n * per)).toBe(p.cost_at_max);
    expect(fmt(cents(p.cash) - 8n * per)).toBe(p.remaining_cash_at_max);
    expect(fmt(cents(p.cash) - 8n * per - cents(p.floor))).toBe(p.available_after_max);
    expect([p.max_affordable_qty, p.cost_at_max, p.remaining_cash_at_max, p.available_after_max]).toEqual(['8', '808.00', '192.00', '92.00']);
  });

  it('PF-F04: A 60/40 목표, 실제 66/34, 밴드 5%p 초과, 편도 turnover 0.06, 상한 0.10이면 후보·0.05면 정책 action', () => {
    const p = sc['PF-F04'];
    const dev = Decimal.parse(p.actual.A).sub(Decimal.parse(p.targets.A));
    expect(dev.toString()).toBe('0.06');
    expect(dev.cmp(Decimal.parse(p.band))).toBe(1);
    const abs = (d: Decimal) => (d.sign() < 0 ? d.neg() : d);
    const sumAbs = abs(Decimal.parse(p.targets.A).sub(Decimal.parse(p.actual.A))).add(abs(Decimal.parse(p.targets.B).sub(Decimal.parse(p.actual.B))));
    expect(sumAbs.mul(Decimal.parse('0.5')).normalized()).toBe(p.one_way_turnover.replace(/0+$/, ''));
    expect(p.cap_cases.map((c) => [c.turnover_cap, c.action, c.expected])).toEqual([
      ['0.10', 'NO_TRADE', 'CANDIDATE'],
      ['0.05', 'NO_TRADE', 'NONE'],
      ['0.05', 'BLOCK', 'BLOCKED'],
    ]);
  });

  it('PF-F04 경계: 실제 65/35는 정확히 5%p라 초과가 아니어서 거래 없음(REBALANCE_WITHIN_BAND)', () => {
    const p = sc['PF-F04'];
    const dev = Decimal.parse(p.boundary.actual.A).sub(Decimal.parse(p.targets.A));
    expect(dev.cmp(Decimal.parse(p.band))).toBe(0);
    expect(p.boundary).toMatchObject({ expected: 'NONE', code: 'REBALANCE_WITHIN_BAND' });
  });

  it('PF-F04 정기·혼합 모드 2×2 truth table은 M6으로 미뤘다고 적혀 있고 정책은 BAND만 쓴다', () => {
    expect(sc['PF-F04'].deferred_to_M6).toMatch(/M6|정기·혼합/);
    expect(sc.F05.valid_policy.rebalance.mode).toBe('BAND');
  });

  it('PF-F05: 입금 100 → 1,100, 출금 50 → 1,050, 같은 event_id 반복은 효과 없음, 다른 payload는 거부, 수익으로 보지 않음', () => {
    const p = sc['PF-F05'];
    expect(fmt(cents(p.start_cash) + cents(p.events[0]?.amount ?? '0'))).toBe(p.events[0]?.cash_after);
    expect(fmt(cents('1100.00') - cents(p.events[1]?.amount ?? '0'))).toBe(p.events[1]?.cash_after);
    expect([p.events[0]?.cash_after, p.events[1]?.cash_after]).toEqual(['1100.00', '1050.00']);
    expect(p).toMatchObject({ repeat_same_event_effect: 'NONE', same_id_different_payload: 'REJECT', counted_as_investment_return: false });
  });

  it('PF-F06: A·B 최소 0.7 + 현금 최소 0.1 = 1.5 > 1이라 POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE, 후보 0', () => {
    const p = sc['PF-F06'];
    const sum = p.targets.reduce((acc, t) => acc.add(Decimal.parse(t.min_weight)), Decimal.parse(p.cash_min_weight));
    expect(sum.normalized()).toBe('1.5');
    expect(sum.cmp(Decimal.parse('1'))).toBe(1);
    expect(p).toMatchObject({ expected_code: 'POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE', candidates: 0 });
  });
});

describe('F05 정책 fixture', () => {
  it('유효 정책의 비중 합은 정확히 1이고 무효 변형 세 가지는 후보 0과 이유 코드를 가진다', () => {
    const v = sc.F05.valid_policy;
    const total = v.targets.reduce((acc, t) => acc.add(Decimal.parse(t.weight)), Decimal.parse(v.cash_target_weight));
    expect(total.normalized()).toBe('1');
    expect(sc.F05.invalid_variants.map((x) => [x.expected_code, x.candidates])).toEqual([
      ['POLICY_WEIGHT_SUM_INVALID', 0],
      ['POLICY_REQUIRED_FIELD_MISSING', 0],
      ['POLICY_CASH_FLOOR_EXCEEDS_CASH', 0],
    ]);
    // 합 1.10 변형: 0.55 + 0.45 + 0.10
    const bad = Decimal.parse('0.55').add(Decimal.parse(v.targets[1]?.weight ?? '0')).add(Decimal.parse(v.cash_target_weight));
    expect(bad.normalized()).toBe('1.1');
    expect(Decimal.parse(v.rebalance.band).normalized()).toBe('0.05');
    expect(v.rebalance.min_trade_amount).toBe('1.00');
  });
});

describe('기획 답 반영과 출처 표기', () => {
  it('결제는 체결 다음 합성 거래일 개장 시각이다: US 03-11 매도 → 03-15T13:30:00Z', () => {
    expect(core.raw.settlement.rule).toBe('NEXT_SYNTHETIC_TRADING_DAY_OPEN');
    expect(formatInstant(core.calendar.nextSessionOpen('US', parseInstant('2027-03-11T17:00:00Z')))).toBe('2027-03-15T13:30:00Z');
  });

  it('후보 TTL 15분과 승인 유효범위(후보 만료 이내)가 설정과 계산에 같이 반영된다', () => {
    expect(core.raw.approval.valid_until_cap).toBe('CANDIDATE_EXPIRES_AT');
    const created = parseInstant('2027-03-10T14:30:00Z');
    expect(formatInstant(core.calendar.candidateExpiresAt('US', created, core.settings.candidateTtlMinutes))).toBe('2027-03-10T14:45:00Z');
  });

  it('사람이 정하지 않은 값(기획 답 자동 채택)은 출처에 PLANNING_ANSWER_SUGGESTED로 표시돼 있다', () => {
    const s = core.raw.sources;
    expect(s['settings.candidate_ttl_minutes'].basis).toBe('PLANNING_ANSWER_SUGGESTED');
    expect(s['approval.valid_until'].basis).toBe('PLANNING_ANSWER_SUGGESTED');
    expect(s.settlement.basis).toBe('PLANNING_ANSWER_SUGGESTED');
  });

  it('데이터 블록마다 출처가 있다: 시나리오 전부, 달력, 종목, 계좌, 설정', () => {
    const s = core.raw.sources as Record<string, unknown>;
    for (const key of Object.keys(sc)) expect(s[`scenarios.${key}`], `scenarios.${key}`).toBeDefined();
    for (const key of ['currencies', 'initial_clock', 'instruments', 'calendar', 'accounts', 'settlement', 'settings.quote_freshness_seconds', 'settings.analysis_slot_minutes']) {
      expect(s[key], key).toBeDefined();
    }
  });

  it('기준 장비가 없는 NFR-07·SIM-13·NFR-09는 BLOCKED 목록에 이유와 함께 있다', () => {
    expect(core.raw.blocked.map((b) => b.id)).toEqual(['NFR-07', 'SIM-13', 'NFR-09']);
    for (const b of core.raw.blocked) expect(b.reason.length).toBeGreaterThan(5);
  });
});

describe('미리보기 공용 VIEWER 토큰 파일(계약 x-preview)', () => {
  it('값은 fake로 시작하는 합성 값 한 줄이고 토큰 형식 ^[A-Za-z0-9._-]{32,128}$을 지킨다', () => {
    const text = readFileSync(new URL('../fixtures/core-v1/preview-viewer.token', import.meta.url), 'utf8');
    expect(text).toBe('fake-qh-preview-viewer-core-v1-synthetic-only\n');
    expect(text.trim()).toMatch(/^[A-Za-z0-9._-]{32,128}$/);
  });
});
