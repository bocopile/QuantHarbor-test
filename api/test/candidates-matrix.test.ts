// 조합 시험(120가지): 정책 5 × 밴드 편차 3 × turnover 상한 2 × 매도대금 결제 2 × 생성 시각 2.
// 기대값은 표(요구·수용 기준에서 끌어낸 값)로 적고 domain 코드로 계산하지 않는다. 모든 관찰은 GET 응답이다.
import { describe, expect, it } from 'vitest';
import { generateBandCandidates } from '../src/app/generate-candidates.ts';
import { applyPolicy, previewPolicyChange } from '../src/app/policy-service.ts';
import { DomainError } from '../src/domain/errors.ts';
import { pick } from './helpers/app.ts';
import { applyOk, makeHarness, openUsdAccount, pf4Policy, putPrice, sell, setIn, settle } from './helpers/m3.ts';

const POLICIES = ['유효(F05형)', '합 110%', '필수 누락', '하한>현금', '최소 비중 합>1'] as const;
// 편차(%p) → [|편차| 표기, 현금 C(USD), A 추가 보유(매도) 주수, E 보유 주수]. 총자산 100,000 · 가격 10 · 목표 A 60% / E 40% · 현금 목표 0.
const DEVIATIONS = { '4.99': ['0.049900', '4990.00', '499', '3501'], '5': ['0.050000', '5000.00', '500', '3500'], '6': ['0.060000', '6000.00', '600', '3400'] } as const;
const CAPS = ['0.05', '0.10'] as const;
const SETTLEMENT = ['결제 전', '결제 후'] as const;
const TIMES = { '장중(15분 먼저)': ['2027-03-10T14:30:00Z', '2027-03-10T14:45:00Z'], '종료 10분 전(종료 먼저)': ['2027-03-10T20:50:00Z', '2027-03-10T21:00:00Z'] } as const;

const INVALID_CODE: Record<string, string> = {
  '합 110%': 'POLICY_WEIGHT_SUM_INVALID',
  '필수 누락': 'POLICY_REQUIRED_FIELD_MISSING',
  '하한>현금': 'POLICY_CASH_FLOOR_EXCEEDS_CASH',
  '최소 비중 합>1': 'POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE',
};

function policyFor(kind: (typeof POLICIES)[number], acct: string, cap: string) {
  return pf4Policy(acct, cap, 'NO_TRADE', (p) => {
    if (kind === '합 110%') setIn(p, 'targets.0.weight', '0.70');
    if (kind === '필수 누락') delete p['objective'];
    if (kind === '하한>현금') setIn(p, 'cash_floor', '1000000.00');
    if (kind === '최소 비중 합>1') {
      setIn(p, 'targets.0.min_weight', '0.7');
      setIn(p, 'targets.1.min_weight', '0.7');
      setIn(p, 'cash_min_weight', '0.1');
    }
  });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'NO_ERROR';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
}

describe('후보 조합 120가지 (AC-11·14·15·16)', () => {
  let n = 0;
  for (const kind of POLICIES) {
    for (const dev of Object.keys(DEVIATIONS) as (keyof typeof DEVIATIONS)[]) {
      for (const cap of CAPS) {
        for (const pay of SETTLEMENT) {
          for (const when of Object.keys(TIMES) as (keyof typeof TIMES)[]) {
            n += 1;
            it(`#${n} 정책 ${kind} · 편차 ${dev}%p · 상한 ${cap} · 매도대금 ${pay} · ${when}`, async () => {
              const [absDev, cash, extraA, shareE] = DEVIATIONS[dev];
              const [now, expiresAt] = TIMES[when];
              const h = await makeHarness();
              h.clock.set(now);
              const acct = 'MX';
              await openUsdAccount(h, acct, { positions: { 'SYN-US-A': String(6000 + parseInt(extraA, 10)), 'SYN-US-E': shareE } });
              await sell(h, acct, 'SELL-1', 'SYN-US-A', extraA, cash);
              if (pay === '결제 후') await settle(h, acct, 'SELL-1', cash);
              putPrice(h, 'SYN-US-A', '10.00');
              putPrice(h, 'SYN-US-E', '10.00');

              const policy = policyFor(kind, acct, cap);
              if (kind !== '유효(F05형)') {
                // 거부: 이유 코드가 붙고 이전(없음) 상태 그대로, 그 뒤 판단은 정책 없음 BLOCKED이며 후보 0건.
                const code = INVALID_CODE[kind] ?? '';
                expect(await codeOf(previewPolicyChange(h.deps, acct, policy))).toBe(code);
                expect(await codeOf(applyPolicy(h.deps, acct, policy, 'x'))).toBe(code);
                expect(pick((await h.get(`/api/v1/accounts/${acct}/policies`)).body, 'data')).toEqual([]);
                const gen = await generateBandCandidates(h.deps, acct);
                expect(gen.outcome.result).toBe('BLOCKED');
                expect(gen.outcome.reasons.map((r) => r.code)).toEqual(['POLICY_NOT_ACTIVE']);
                expect(pick((await h.get(`/api/v1/accounts/${acct}/candidates`)).body, 'data')).toEqual([]);
                return;
              }

              await applyOk(h, acct, policy);
              await generateBandCandidates(h.deps, acct);
              const decision = pick((await h.get(`/api/v1/accounts/${acct}/rebalances`)).body, 'data.0');
              const candidates = pick((await h.get(`/api/v1/accounts/${acct}/candidates`)).body, 'data') as unknown[];
              expect(pick(decision, 'snapshot.max_abs_deviation')).toBe(absDev);

              if (dev !== '6') {
                // 4.99%p와 정확히 5%p는 허용 폭 이탈이 아니다(상한·결제와 무관).
                expect(pick(decision, 'result')).toBe('NONE');
                expect(pick(decision, 'reasons.0.code')).toBe('REBALANCE_WITHIN_BAND');
                expect(candidates).toHaveLength(0);
              } else if (cap === '0.05') {
                // 편도 turnover 0.06 > 0.05, 정책은 NO_TRADE.
                expect(pick(decision, 'snapshot.turnover')).toBe('0.060000');
                expect(pick(decision, 'result')).toBe('NONE');
                expect(pick(decision, 'reasons.0.code')).toBe('REBALANCE_TURNOVER_CAP_EXCEEDED');
                expect(candidates).toHaveLength(0);
              } else if (pay === '결제 전') {
                expect(pick(decision, 'result')).toBe('BLOCKED');
                expect(pick(decision, 'reasons.0.code')).toBe('SETTLEMENT_PROCEEDS_PENDING');
                expect(candidates).toHaveLength(0);
              } else {
                expect(pick(decision, 'result')).toBe('CANDIDATE');
                expect(candidates).toHaveLength(1);
                const c = candidates[0];
                expect([pick(c, 'instrument_id'), pick(c, 'side'), pick(c, 'quantity'), pick(c, 'limit_price'), pick(c, 'reservation_amount')]).toEqual(['SYN-US-E', 'BUY', '600', '10.00', '6000.00']);
                expect(pick(c, 'created_at')).toBe(now);
                expect(pick(c, 'expires_at')).toBe(expiresAt);
              }
            });
          }
        }
      }
    }
  }

  it('조합 수는 정확히 120가지다', () => {
    expect(n).toBe(POLICIES.length * Object.keys(DEVIATIONS).length * CAPS.length * SETTLEMENT.length * Object.keys(TIMES).length);
    expect(n).toBe(120);
  });
});
