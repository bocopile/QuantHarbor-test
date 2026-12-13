// AC-26 동시성: 같은 사건·같은 정책 버전·같은 후보를 동시에 쓰는 경쟁에서 결과가 한 번만 반영된다(계좌 단위 advisory lock + 조건부 쓰기 + unique).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { proposeManualCandidate } from '../src/app/generate-candidates.ts';
import { applyPolicy, previewPolicyChange } from '../src/app/policy-service.ts';
import { makePgEnv } from './helpers/pg-env.ts';

type PgEnv = Awaited<ReturnType<typeof makePgEnv>>;

const deposit = (id: string, amount = '1.00') => ({
  event_id: id, event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: amount, economic_at: '2027-03-10T14:30:00Z', source_ref: 'test:concurrency',
});

describe('동시성(PostgreSQL)', () => {
  let env: PgEnv;
  beforeAll(async () => {
    env = await makePgEnv();
  });
  afterAll(async () => {
    await env.close();
  });

  it('같은 원장 사건을 12개 요청이 동시에 보내면 하나만 APPENDED이고 나머지는 효과 없는 DUPLICATE이며 현금은 한 번만 늘어난다', async () => {
    const before = (await env.store.ledgerAll('SYN-ACCT-F02')).length;
    const results = await Promise.all(Array.from({ length: 12 }, () => env.ingest('SYN-ACCT-F02', deposit('RACE-SAME', '7.00'))));
    expect(results.filter((r) => r.outcome === 'APPENDED')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'DUPLICATE')).toHaveLength(11);
    expect(new Set(results.map((r) => r.event.seq)).size).toBe(1);
    const events = await env.store.ledgerAll('SYN-ACCT-F02');
    expect(events.length).toBe(before + 1);
    expect(events.filter((e) => e.eventId === 'RACE-SAME')).toHaveLength(1);
  });

  it('서로 다른 사건 10개를 동시에 보내면 모두 반영되고 계좌별 seq가 빈틈·중복 없이 이어진다', async () => {
    const before = (await env.store.ledgerAll('SYN-ACCT-F03')).length;
    await Promise.all(Array.from({ length: 10 }, (_, i) => env.ingest('SYN-ACCT-F03', deposit(`RACE-DIFF-${i}`))));
    const events = await env.store.ledgerAll('SYN-ACCT-F03');
    expect(events.length).toBe(before + 10);
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: before + 10 }, (_, i) => i + 1));
  });

  it('같은 정책 첫 버전을 6곳에서 동시에 적용하면 정확히 하나만 성공하고 활성 버전은 v1 하나다', async () => {
    const base = structuredClone(env.core.raw.scenarios.F05.valid_policy) as unknown as Record<string, unknown>;
    const policy = { ...base, account_id: 'SYN-ACCT-F04' };
    const preview = await previewPolicyChange(env.deps, 'SYN-ACCT-F04', policy);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => applyPolicy(env.deps, 'SYN-ACCT-F04', policy, preview.impactHash)));
    // 승자는 새 버전을 만들고(created=true), 진 쪽은 충돌로 거부되거나(저장소) 이미 적용된 같은 내용을 본다(created=false)
    const created = results.filter((r) => r.status === 'fulfilled' && r.value.created);
    expect(created).toHaveLength(1);
    const history = await env.store.policyHistory('SYN-ACCT-F04');
    expect(history.versions.map((v) => v.version)).toEqual([1]);
    expect(history.activeVersionId).toBe('POL-SYN-ACCT-F04-v1');
  });

  it('같은 slot·의도의 수동 후보를 8곳에서 동시에 내면 후보는 하나이고 created는 정확히 한 번이다', async () => {
    const base = structuredClone(env.core.raw.scenarios.F05.valid_policy) as unknown as Record<string, unknown>;
    const policy = { ...base, max_order_amount: '1000.00' };
    const preview = await previewPolicyChange(env.deps, 'SYN-ACCT-1', policy);
    await applyPolicy(env.deps, 'SYN-ACCT-1', policy, preview.impactHash);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => proposeManualCandidate(env.deps, 'SYN-ACCT-1', { instrumentId: 'SYN-US-A', side: 'BUY', quantity: '8', intent: 'race' })),
    );
    const ids = new Set(results.map((r) => r.candidates[0]?.record.candidate.candidateId));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.candidates[0]?.created === true)).toHaveLength(1);
    expect(await env.store.candidates('SYN-ACCT-1')).toHaveLength(1);
    // 같은 slot의 판단은 결과가 같으면 한 번만 남는다
    expect(await env.store.decisions('SYN-ACCT-1')).toHaveLength(1);
  });
});
