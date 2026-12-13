// 저장소 포트 계약 시험(memory와 PostgreSQL이 둘 다 통과해야 한다). 호출자가 보는 것만 단언한다: HTTP 응답 · 포트 반환값 · 다시 읽은 상태.
// 기대값은 요구·수용 기준에서 가져왔다(F01 기준 상태 · PF-F03 · PF-F04 · FR-02 · FR-04/AC-9 · AC-27).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyQuote, type QuoteObservation } from '../../src/domain/market-data.ts';
import { Decimal } from '../../src/domain/decimal.ts';
import { cashOf, find, pick } from './app.ts';
import type { Env } from './store-env.ts';
import { runJourney, type JourneyResult } from './store-journey.ts';

export function defineStoreContract(label: string, makeEnv: () => Promise<Env>): void {
  describe(`저장소 포트 계약: ${label}`, () => {
    let env: Env;
    let j: JourneyResult;
    const body = (step: string): unknown => pick(j.observed[step], 'body');
    const status = (step: string): unknown => pick(j.observed[step], 'status');

    beforeAll(async () => {
      env = await makeEnv();
      j = await runJourney(env);
    });
    afterAll(async () => {
      await env.close();
    });

    it('F01 기준 상태: USD 1,000.00 · 하한 100.00 · 가용 900.00, KRW 1,000,000, SYN-US-A 0주이고 계좌 5개를 넣은 순서로 보인다', () => {
      expect(Array.isArray(pick(body('accounts'), 'data'))).toBe(true);
      expect((pick(body('accounts'), 'data') as { account_id: string }[]).slice(0, 5).map((a) => a.account_id)).toEqual(['SYN-ACCT-1', 'SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04', 'SYN-ACCT-2']);
      const usd = cashOf(body('assets.initial'), 'USD');
      expect([pick(usd, 'settled_cash'), pick(usd, 'cash_floor'), pick(usd, 'available')]).toEqual(['1000.00', '100.00', '900.00']);
      expect(pick(cashOf(body('assets.initial'), 'KRW'), 'settled_cash')).toBe('1000000');
      expect(pick(find(body('assets.initial'), 'data.positions', 'instrument_id', 'SYN-US-A'), 'quantity')).toBe('0');
      expect(pick(body('assets.initial'), 'state')).toBe('UNKNOWN'); // 대사 전
    });

    it('합성 브로커 관측이 원장과 같으면 대사는 READY이고 평가 상태도 READY가 된다(다시 읽어도 남아 있다)', () => {
      expect(j.facts.reconStatus).toBe('READY');
      expect(pick(body('assets.reconciled'), 'state')).toBe('READY');
      expect(String(pick(body('assets.reconciled'), 'data_version'))).toMatch(/^ledger_seq:3\/recon:RC-/);
    });

    it('원장(FR-02): 같은 사건은 효과 없이 DUPLICATE, 같은 ID에 다른 내용은 LEDGER_EVENT_CONFLICT, 새 사건은 다음 seq이고 페이지가 이어진다', () => {
      expect(j.facts.duplicateOutcome).toBe('DUPLICATE');
      expect(j.facts.conflictCode).toBe('LEDGER_EVENT_CONFLICT');
      const all = pick(body('ledger.all'), 'data') as { seq: number; event_id: string }[];
      expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(all.filter((e) => e.event_id === 'FILL-J1')).toHaveLength(1);
      expect((pick(body('ledger.page1'), 'data') as { seq: number }[]).map((e) => e.seq)).toEqual([1, 2]);
      expect(pick(body('ledger.page1'), 'page.complete')).toBe(false);
      expect((pick(body('ledger.page2'), 'data') as { seq: number }[]).map((e) => e.seq)).toEqual([3, 4]);
    });

    it('PF-F03: 수동 9주는 BLOCKED(최대 8주 안내, 후보 0건), 8주는 후보이고 예약 808.00이며 같은 slot·의도를 다시 내도 같은 후보다', () => {
      expect(j.facts.nineShare).toEqual({ result: 'BLOCKED', max: '8', candidates: 0 });
      expect(j.facts.eightShare).toEqual({ result: 'CANDIDATE', reservation: '808.00', again: true });
      expect(pick(body('candidates.list'), 'data')).toHaveLength(1);
      // 한 slot에 판단이 둘(9주 BLOCKED · 8주 후보) 남는다(ADR-11)
      expect((pick(body('rebalances.manual'), 'data') as { result: string }[]).map((d) => d.result).sort()).toEqual(['BLOCKED', 'CANDIDATE']);
    });

    it('PF-F04: A 66% / B 34% 대 목표 60/40, 상한 0.10이면 밴드 판단이 후보를 내고 turnover 0.060000을 남긴다', () => {
      const d = pick(body('pf4.rebalances'), 'data.0');
      expect([pick(d, 'trigger_type'), pick(d, 'result'), pick(d, 'snapshot.turnover')]).toEqual(['BAND', 'CANDIDATE', '0.060000']);
      expect((pick(body('pf4.candidates'), 'data') as unknown[]).length).toBeGreaterThan(0);
    });

    it('정책 새 버전을 적용하면 활성 후보는 INVALIDATED가 되고 이전 버전은 지워지지 않는다', () => {
      const versions = pick(body('policies.v2'), 'data') as { version: number; active: boolean }[];
      expect(versions.map((v) => [v.version, v.active])).toEqual([[2, true], [1, false]]); // 최신 버전이 먼저
      const after = pick(body('candidates.after-policy-change'), 'data') as { status: string }[];
      expect(after.map((c) => c.status)).toEqual(['INVALIDATED']);
      expect(pick(body('policies.v1'), 'data')).toHaveLength(1);
    });

    it('권한(AC-27): 자기 계좌는 200, 다른 계좌는 403, 회수된 토큰은 401 AUTH_INVALID', () => {
      expect(status('auth.other.own')).toBe(200);
      expect(status('auth.other.forbidden')).toBe(403);
      expect(status('auth.revoked')).toBe(401);
      expect(pick(body('auth.revoked'), 'error.code')).toBe('AUTH_INVALID');
    });

    it('시세(FR-04·AC-9): 마지막으로 넣은 관측이 최신이고 상태가 조회 실패·결과 없음·불완전·0·오래됨·정상으로 갈린다', async () => {
      const now = env.clock.now();
      const base = { instrumentId: 'SYN-US-E', sourceId: 'test:contract', receivedAt: now } as const;
      const steps: [Omit<QuoteObservation, 'instrumentId' | 'sourceId' | 'receivedAt'>, string][] = [
        [{ fetch: 'FAILED', rows: 0, complete: false, price: null, asOf: null }, 'FAILED'],
        [{ fetch: 'OK', rows: 0, complete: true, price: null, asOf: null }, 'EMPTY'],
        [{ fetch: 'OK', rows: 1, complete: false, price: Decimal.parse('101.50'), asOf: now }, 'PARTIAL'],
        [{ fetch: 'OK', rows: 1, complete: true, price: Decimal.parse('0'), asOf: now }, 'ZERO'],
        [{ fetch: 'OK', rows: 1, complete: true, price: Decimal.parse('101.50'), asOf: now - 3_600_000 }, 'STALE'],
        [{ fetch: 'OK', rows: 1, complete: true, price: Decimal.parse('101.50'), asOf: now }, 'READY'],
      ];
      for (const [obs, want] of steps) {
        await env.writer.putQuote({ ...base, ...obs });
        const got = await env.store.quote('SYN-US-E');
        expect(got).toBeDefined();
        const view = classifyQuote('SYN-US-E', got, now, env.core.settings);
        expect(view.state).toBe(want);
        expect(view.price?.normalized() ?? null).toBe(want === 'READY' ? '101.5' : null); // 경제적으로 같은 값(뒤 0 자릿수는 계약 밖)
      }
      expect(await env.store.quote('SYN-NO-SUCH')).toBeUndefined();
    });

    it('검증된 환율만 돌려주고, 예약·접수 주문·활성 예약이 없는 계좌는 비어 있다', async () => {
      expect(await env.store.verifiedFx()).toEqual([]);
      const r = await env.store.reservations('SYN-ACCT-F02');
      // "예약 없음"은 통화가 없거나 0이다(memory 시드는 0.00을 명시하고 PostgreSQL은 예약 행이 없다).
      expect([...r.cash.values()].every((v) => v.isZero())).toBe(true);
      expect([...r.quantity.values()].every((q) => q === 0n)).toBe(true);
      expect(await env.store.acceptedOrderIds('SYN-ACCT-F02')).toEqual([]);
      expect(await env.store.activeReservationIds('SYN-ACCT-F02')).toEqual([]);
      expect(await env.store.approvals('SYN-ACCT-F02')).toEqual([]);
    });
  });
}
