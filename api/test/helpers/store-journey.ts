// 저장소 포트 계약 시험의 공용 시나리오. memory와 PostgreSQL이 같은 입력으로 같은 결과를 내야 한다.
// 기대값은 요구·수용 기준(F01 기준 상태, PF-F03 수동 9주 BLOCKED·8주 808.00, PF-F04 66/34 후보, FR-02 멱등)에서 가져왔다.
import { applyPolicy, previewPolicyChange } from '../../src/app/policy-service.ts';
import { generateBandCandidates, proposeManualCandidate } from '../../src/app/generate-candidates.ts';
import { runReconciliation } from '../../src/app/services.ts';
import { Decimal } from '../../src/domain/decimal.ts';
import type { Env } from './store-env.ts';
import { pf4Policy } from './m3.ts';
import { buyFill, pick } from './app.ts';

type Json = Record<string, unknown>;

/** 요청마다 달라지는 값(요청 ID)과 저장소 이름은 비교에서 뺀다. */
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize);
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !['request_id', 'correlation_id', 'source_ref'].includes(k))
        .map(([k, x]) => [k, normalize(x)]),
    );
  }
  return v;
}

export interface JourneyResult {
  /** 단계 이름 → 정규화한 HTTP 응답. memory와 pg가 같아야 한다. */
  readonly observed: Record<string, unknown>;
  /** 호출자가 분기하는 값(포트의 반환값). */
  readonly facts: {
    readonly duplicateOutcome: string;
    readonly conflictCode: string;
    readonly nineShare: { result: string; max: string; candidates: number };
    readonly eightShare: { result: string; reservation: string; again: boolean };
    readonly reconStatus: string;
  };
}

const ACCT = 'SYN-ACCT-1';
const PF4 = 'PF4';

export async function runJourney(env: Env): Promise<JourneyResult> {
  const observed: Record<string, unknown> = {};
  const get = async (label: string, url: string, token?: string | null): Promise<unknown> => {
    const r = await env.get(url, token);
    observed[label] = { status: r.status, body: normalize(r.body) };
    return r.body;
  };

  // 1) F01 기준 상태: 계좌 목록·평가·원장
  await get('accounts', '/api/v1/accounts');
  await get('assets.initial', `/api/v1/accounts/${ACCT}/assets`);

  // 2) 대사: 합성 브로커 관측이 원장과 같으면 READY
  await env.writer.setBrokerObservation(ACCT, {
    queryStatus: 'COMPLETE',
    observedAt: env.clock.now(),
    cash: new Map([
      ['USD', { settled: Decimal.parse('1000.00'), unsettled: Decimal.parse('0.00') }],
      ['KRW', { settled: Decimal.parse('1000000'), unsettled: Decimal.parse('0') }],
    ]),
    positions: new Map([['SYN-US-A', 0n]]),
  });
  const recon = await runReconciliation(env.deps, ACCT);
  await get('assets.reconciled', `/api/v1/accounts/${ACCT}/assets`);

  // 4) 정책(PF-F03·F05): 적용 → 수동 후보 9주 BLOCKED / 8주 후보 / 같은 slot·의도는 같은 후보
  const base = structuredClone(env.core.raw.scenarios.F05.valid_policy) as unknown as Json;
  const policy: Json = { ...base, max_order_amount: '1000.00' };
  const preview = await previewPolicyChange(env.deps, ACCT, policy);
  await applyPolicy(env.deps, ACCT, policy, preview.impactHash);
  await get('policies.v1', `/api/v1/accounts/${ACCT}/policies`);

  const nine = await proposeManualCandidate(env.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '9', intent: 'pf-f03' });
  const eight = await proposeManualCandidate(env.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '8', intent: 'pf-f03-8' });
  const eightAgain = await proposeManualCandidate(env.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '8', intent: 'pf-f03-8' });
  const cid = eight.candidates[0]?.record.candidate.candidateId ?? '';
  await get('candidates.list', `/api/v1/accounts/${ACCT}/candidates`);
  await get('candidates.detail', `/api/v1/accounts/${ACCT}/candidates/${cid}`);
  await get('rebalances.manual', `/api/v1/accounts/${ACCT}/rebalances`);

  // 3) 원장(후보 뒤에 넣는다: F01 기준 현금 1,000에서 PF-F03을 보려고): 같은 사건은 효과 0, 같은 ID 다른 내용은 거부, 새 사건은 다음 seq
  const events = buyFill('FILL-J1', '3', '99.00', '1');
  const first = await env.ingest(ACCT, events[0]);
  const again = await env.ingest(ACCT, events[0]);
  await env.ingest(ACCT, events[1]);
  const conflict = await env.ingest(ACCT, { ...(events[0] as Json), quantity_delta: '4' }).then(
    () => 'NONE',
    (e: unknown) => String((e as { code?: unknown }).code),
  );
  await get('ledger.all', `/api/v1/accounts/${ACCT}/ledger`);
  await get('ledger.page1', `/api/v1/accounts/${ACCT}/ledger?limit=2`);
  const next = String(pick(observed['ledger.page1'], 'body.page.next_cursor'));
  await get('ledger.page2', `/api/v1/accounts/${ACCT}/ledger?limit=2&cursor=${next}`);
  await get('assets.after-fill', `/api/v1/accounts/${ACCT}/assets`);

  // 5) 밴드(PF-F04): A 66 / B 34 대 목표 60/40, 상한 0.10이면 후보(turnover 0.06)
  await env.writer.addAccount({ accountId: PF4, displayName: PF4, currencies: ['USD'], cashFloor: {} });
  const t = env.clock.now();
  const eventAt = new Date(t).toISOString().replace('.000Z', 'Z');
  for (const [id, qty] of [['SYN-US-A', '66'], ['SYN-US-E', '34']] as const) {
    await env.ingest(PF4, { event_id: `BASE-PF4-${id}`, event_type: 'BASELINE_POSITION', currency: 'USD', instrument_id: id, quantity_delta: qty, economic_at: eventAt, source_ref: 'test:store' });
    await env.writer.putQuote({ instrumentId: id, sourceId: 'test:synquote', fetch: 'OK', rows: 1, complete: true, price: Decimal.parse('100.00'), asOf: t, receivedAt: t });
  }
  const pf4 = pf4Policy(PF4, '0.10', 'NO_TRADE');
  const pf4Preview = await previewPolicyChange(env.deps, PF4, pf4);
  await applyPolicy(env.deps, PF4, pf4, pf4Preview.impactHash);
  await generateBandCandidates(env.deps, PF4);
  await get('pf4.rebalances', `/api/v1/accounts/${PF4}/rebalances`);
  await get('pf4.candidates', `/api/v1/accounts/${PF4}/candidates`);

  // 6) 정책 새 버전(밴드 0.04): 활성 후보는 INVALIDATED, 이전 버전은 그대로 남는다
  const v2: Json = { ...policy, rebalance: { ...(policy['rebalance'] as Json), band: '0.04' } };
  const p2 = await previewPolicyChange(env.deps, ACCT, v2);
  await applyPolicy(env.deps, ACCT, v2, p2.impactHash);
  await get('policies.v2', `/api/v1/accounts/${ACCT}/policies`);
  await get('candidates.after-policy-change', `/api/v1/accounts/${ACCT}/candidates`);

  // 7) 권한: 다른 주체는 자기 계좌만, 회수된 토큰은 401
  const other = 'fake-qh-store-other-token-0000000000003'; // agentcrew:allow-secret
  await env.writer.addViewer('PRN-STORE-OTHER', other, ['SYN-ACCT-2']);
  await get('auth.other.own', '/api/v1/accounts/SYN-ACCT-2/assets', other);
  await get('auth.other.forbidden', `/api/v1/accounts/${ACCT}/assets`, other);
  await env.writer.revokeViewer('PRN-STORE-OTHER', other);
  await get('auth.revoked', '/api/v1/accounts/SYN-ACCT-2/assets', other);

  return {
    observed,
    facts: {
      duplicateOutcome: again.outcome === 'DUPLICATE' && again.event.seq === first.event.seq ? 'DUPLICATE' : 'APPENDED',
      conflictCode: conflict,
      nineShare: {
        result: nine.outcome.result,
        max: nine.outcome.reasons[0]?.detail['max_affordable_qty'] ?? '',
        candidates: nine.candidates.length,
      },
      eightShare: {
        result: eight.outcome.result,
        reservation: String(pick(observed['candidates.detail'], 'body.data.reservation_amount')),
        again: !eightAgain.candidates[0]?.created && eightAgain.candidates[0]?.record.candidate.candidateId === cid,
      },
      reconStatus: recon.status,
    },
  };
}
