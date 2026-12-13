// M4 저장소: 예약·접수 주문·승인이 포트로 읽히고, 정책 변경이 무엇을 무효화하고 무엇을 보존하는지(FR-08), 같은 승인으로 주문 둘이 나가지 않는지(DB 제약).
// 주문 사슬은 시험용 SQL로 넣는다(보호 CLI·실행은 후속 과제). 기대값은 PF-F03(8주 = 808.00)과 FR-08/FR-13에서 가져왔다.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyPolicy, previewPolicyChange } from '../src/app/policy-service.ts';
import { proposeManualCandidate } from '../src/app/generate-candidates.ts';
import type { Candidate } from '../src/domain/candidate.ts';
import { makePgEnv } from './helpers/pg-env.ts';
import { insertOrderChain } from './helpers/chain.ts';

const ACCT = 'SYN-ACCT-F02';
type PgEnv = Awaited<ReturnType<typeof makePgEnv>>;

describe('주문 사슬과 정책 변경(PostgreSQL)', () => {
  let env: PgEnv;
  let live: Candidate;
  let done: Candidate;
  let spare: Candidate;
  let policy: Record<string, unknown>;

  beforeAll(async () => {
    env = await makePgEnv();
    const base = structuredClone(env.core.raw.scenarios.F05.valid_policy) as unknown as Record<string, unknown>;
    policy = { ...base, account_id: ACCT, max_order_amount: '1000.00' };
    const preview = await previewPolicyChange(env.deps, ACCT, policy);
    await applyPolicy(env.deps, ACCT, policy, preview.impactHash);
    const propose = async (qty: string, intent: string): Promise<Candidate> => {
      const r = await proposeManualCandidate(env.deps, ACCT, { instrumentId: 'SYN-US-A', side: 'BUY', quantity: qty, intent });
      const c = r.candidates[0]?.record.candidate;
      if (c === undefined) throw new Error('candidate expected');
      return c;
    };
    live = await propose('8', 'live');
    done = await propose('2', 'done');
    spare = await propose('1', 'spare');
    const common = { accountId: ACCT, validUntil: '2027-03-10T14:45:00Z', principalId: 'PRN-OWNER-CORE-V1' } as const;
    await insertOrderChain(env.pgStore.pool, { ...common, candidate: live, n: 1, intentStatus: 'ACCEPTED', reservationStatus: 'ACTIVE' });
    await insertOrderChain(env.pgStore.pool, { ...common, candidate: done, n: 2, intentStatus: 'FILLED', reservationStatus: 'RELEASED', approvalStatus: 'CONSUMED' });
  });
  afterAll(async () => {
    await env.close();
  });

  it('활성 예약 808.00(8주)만 예약 현금에 잡히고, 접수 주문·활성 예약 ID에는 끝난 주문(FILLED)·해제된 예약이 빠진다', async () => {
    const r = await env.store.reservations(ACCT);
    expect(r.cash.get('USD')?.normalized()).toBe('808');
    expect(await env.store.acceptedOrderIds(ACCT)).toEqual(['INT-T1']);
    expect(await env.store.activeReservationIds(ACCT)).toEqual(['RSV-T1']);
    const approvals = await env.store.approvals(ACCT);
    expect(approvals.map((a) => [a.approvalId, a.status, a.policyVersionId])).toEqual([
      ['APR-T1', 'APPROVED', 'POL-SYN-ACCT-F02-v1'],
      ['APR-T2', 'CONSUMED', 'POL-SYN-ACCT-F02-v1'],
    ]);
  });

  it('원장 쓰기는 같은 트랜잭션에서 예약을 보고 판단한다: 가용(1000-808-하한100=92)을 넘는 출금은 WITHDRAWAL_EXCEEDS_CASH로 거부되고 원장은 그대로다', async () => {
    const before = (await env.store.ledgerAll(ACCT)).length;
    const withdrawal = (id: string, amount: string) => ({
      event_id: id, event_type: 'WITHDRAWAL', currency: 'USD', settled_cash_delta: `-${amount}`, economic_at: '2027-03-10T14:30:00Z', source_ref: 'test:orders',
    });
    await expect(env.ingest(ACCT, withdrawal('W-TOO-MUCH', '100.00'))).rejects.toMatchObject({ code: 'WITHDRAWAL_EXCEEDS_CASH' });
    expect((await env.store.ledgerAll(ACCT)).length).toBe(before);
    const ok = await env.ingest(ACCT, withdrawal('W-OK', '92.00'));
    expect(ok.outcome).toBe('APPENDED');
    expect((await env.store.ledgerAll(ACCT)).length).toBe(before + 1);
  });

  it('정책 새 버전: 미리보기 영향에 접수 주문·활성 예약이 보존 대상으로, 활성 후보·미소비 승인이 무효화 대상으로 나오고, 적용하면 승인·후보만 INVALIDATED다', async () => {
    const v2 = { ...policy, rebalance: { ...(policy['rebalance'] as Record<string, unknown>), band: '0.04' } };
    const preview = await previewPolicyChange(env.deps, ACCT, v2);
    expect(preview.impact.acceptedOrders).toEqual(['INT-T1']);
    expect(preview.impact.activeReservations).toEqual(['RSV-T1']);
    expect(preview.impact.liveApprovals).toEqual(['APR-T1']);
    expect(preview.impact.activeCandidates).toContain(spare.candidateId);

    await applyPolicy(env.deps, ACCT, v2, preview.impactHash);
    const approvals = await env.store.approvals(ACCT);
    expect(approvals.find((a) => a.approvalId === 'APR-T1')).toMatchObject({ status: 'INVALIDATED', statusReason: 'APPROVAL_POLICY_VERSION_STALE' });
    expect(approvals.find((a) => a.approvalId === 'APR-T2')?.status).toBe('CONSUMED');
    const spareRecord = await env.store.candidate(ACCT, spare.candidateId);
    expect(spareRecord).toMatchObject({ status: 'INVALIDATED', statusReason: 'POLICY_VERSION_CHANGED' });
    // 접수 주문과 예약은 정책이 바뀌어도 그대로다
    expect(await env.store.acceptedOrderIds(ACCT)).toEqual(['INT-T1']);
    expect(await env.store.activeReservationIds(ACCT)).toEqual(['RSV-T1']);
  });

  it('후보·승인은 상태 열만 바뀐다: 후보 수량을 고치거나 후보를 지우려 하면 DB가 거부한다', async () => {
    const pool = env.pgStore.pool;
    await expect(pool.query("UPDATE qh.order_candidate SET quantity = 99 WHERE candidate_id = $1", [live.candidateId])).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(pool.query('DELETE FROM qh.order_candidate WHERE candidate_id = $1', [live.candidateId])).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(pool.query("UPDATE qh.approval SET quantity = 99 WHERE approval_id = 'APR-T1'")).rejects.toThrow(/LEDGER_IMMUTABLE/);
    const still = await env.store.candidate(ACCT, live.candidateId);
    expect(still?.candidate.quantity).toBe(8n);
  });

  it('같은 승인으로 주문 의도 10개를 동시에 넣으면 정확히 하나만 들어가고 나머지는 unique 위반(23505)이다', async () => {
    const pool = env.pgStore.pool;
    const c = spare;
    await pool.query(
      `INSERT INTO qh.approval (approval_id, candidate_id, account_id, environment, principal_id, authority_generation, candidate_hash, policy_version_id,
         action, quantity, decision, valid_until, status, decided_at, status_at)
       VALUES ('APR-RACE', $1, $2, 'SYNTHETIC', 'PRN-OWNER-CORE-V1', 1, $3, $4, 'BUY', 1, 'APPROVE', '2027-03-10T14:45:00Z', 'APPROVED', '2027-03-10T14:30:00Z', '2027-03-10T14:30:00Z')`,
      [c.candidateId, ACCT, c.contentHash, c.policyVersionId],
    );
    const attempts = Array.from({ length: 10 }, (_, i) =>
      pool.query(
        `INSERT INTO qh.order_intent (intent_id, client_order_id, approval_id, candidate_id, account_id, instrument_id, side, quantity, limit_price, fee_cap,
           currency, status, filled_qty, created_at, updated_at)
         VALUES ($1, $1, 'APR-RACE', $2, $3, $4, 'BUY', 1, 100, 1, 'USD', 'RESERVED', 0, now(), now())`,
        [`INT-RACE-${i}`, c.candidateId, ACCT, c.instrumentId],
      ).then(
        () => 'inserted',
        (e: { code?: string }) => e.code ?? 'error',
      ),
    );
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r === 'inserted')).toHaveLength(1);
    expect(results.filter((r) => r === '23505')).toHaveLength(9);
    const n = await pool.query("SELECT count(*)::int AS n FROM qh.order_intent WHERE approval_id = 'APR-RACE'");
    expect(n.rows[0]?.n).toBe(1);
  });
});
