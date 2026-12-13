// AC-11 정책 검증 이유 코드, AC-12 정책 변경(불변 version/hash · 영향 · 이전 승인 무효). HTTP GET과 유스케이스 함수로 본다.
import { describe, expect, it } from 'vitest';
import { applyPolicy, checkApprovalForSubmission, previewPolicyChange, validatePolicy } from '../src/app/policy-service.ts';
import { generateBandCandidates } from '../src/app/generate-candidates.ts';
import { parsePolicyContent, policyContentHash, reproducesHash } from '../src/domain/policy.ts';
import { DomainError } from '../src/domain/errors.ts';
import { find, OTHER_TOKEN, pick } from './helpers/app.ts';
import { applyOk, f05Policy, makeHarness, putPrice, setIn } from './helpers/m3.ts';

const ACCT = 'SYN-ACCT-1';

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

describe('AC-11 정책 검증', () => {
  it('유효한 F05 정책은 수용되고, 합 110%·필수 누락·하한>현금·최소 비중 합 1.5는 각각 다른 이유 코드로 거부된다', async () => {
    const h = await makeHarness();
    const ok = await validatePolicy(h.deps, ACCT, f05Policy(h));
    expect(ok.ok).toBe(true);

    const cases: [string, (p: Record<string, unknown>) => void, string][] = [
      ['합 110%', (p) => setIn(p, 'targets.0.weight', '0.55'), 'POLICY_WEIGHT_SUM_INVALID'],
      ['필수 누락', (p) => delete p['objective'], 'POLICY_REQUIRED_FIELD_MISSING'],
      ['하한 > 총 현금', (p) => setIn(p, 'cash_floor', '2000.00'), 'POLICY_CASH_FLOOR_EXCEEDS_CASH'],
      [
        '최소 비중 합 1.5(PF-F06)',
        (p) => {
          setIn(p, 'targets.0.min_weight', '0.7');
          setIn(p, 'targets.1.min_weight', '0.7');
          setIn(p, 'cash_min_weight', '0.1');
        },
        'POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE',
      ],
    ];
    const seen = new Set<string>();
    for (const [name, patch, code] of cases) {
      const r = await validatePolicy(h.deps, ACCT, f05Policy(h, patch));
      expect(r.ok, name).toBe(false);
      expect(r.ok ? '' : r.code, name).toBe(code);
      seen.add(code);
    }
    expect(seen.size).toBe(4);
  });

  it('거부된 정책은 저장되지 않고 이전 버전과 hash가 그대로이며 후보는 0건이다', async () => {
    const h = await makeHarness();
    const v1 = await applyOk(h, ACCT, f05Policy(h));
    const bad = f05Policy(h, (p) => setIn(p, 'targets.0.weight', '0.55'));
    expect(await codeOf(previewPolicyChange(h.deps, ACCT, bad))).toBe('POLICY_WEIGHT_SUM_INVALID');
    expect(await codeOf(applyPolicy(h.deps, ACCT, bad, 'any'))).toBe('POLICY_WEIGHT_SUM_INVALID');

    const list = await h.get(`/api/v1/accounts/${ACCT}/policies`);
    expect(pick(list.body, 'data')).toHaveLength(1);
    expect(pick(list.body, 'data.0.content_hash')).toBe(v1.version.contentHash);
    expect(pick(list.body, 'data.0.active')).toBe(true);

    const fresh = await makeHarness();
    const none = await generateBandCandidates(fresh.deps, ACCT); // 정책이 한 번도 적용되지 않은 계좌
    expect(none.outcome.result).toBe('BLOCKED');
    expect(none.outcome.reasons.map((r) => r.code)).toEqual(['POLICY_NOT_ACTIVE']);
    expect(none.candidates).toHaveLength(0);
    expect(pick((await fresh.get(`/api/v1/accounts/${ACCT}/candidates`)).body, 'data')).toEqual([]);
  });

  it('지원하지 않는 모드·수량 축소·모순된 경계·number 입력·모르는 필드도 구체적인 코드로 거부한다', async () => {
    const h = await makeHarness();
    const check = async (patch: (p: Record<string, unknown>) => void): Promise<string> => {
      const r = await validatePolicy(h.deps, ACCT, f05Policy(h, patch));
      return r.ok ? 'OK' : r.code;
    };
    expect(await check((p) => setIn(p, 'rebalance.mode', 'PERIODIC'))).toBe('POLICY_TRIGGER_MODE_UNSUPPORTED');
    expect(await check((p) => setIn(p, 'rebalance.mode', 'MIXED'))).toBe('POLICY_TRIGGER_MODE_UNSUPPORTED');
    expect(await check((p) => setIn(p, 'quantity_reduction', 'ALLOW'))).toBe('POLICY_QTY_REDUCTION_UNSUPPORTED');
    expect(await check((p) => setIn(p, 'targets.0.max_weight', '0.40'))).toBe('POLICY_BOUNDS_CONTRADICTION'); // weight 0.45 > max 0.40
    expect(await check((p) => setIn(p, 'valid_until', '2027-03-01T00:00:00Z'))).toBe('POLICY_BOUNDS_CONTRADICTION');
    expect(await check((p) => setIn(p, 'cash_floor', 100))).toBe('DECIMAL_NUMBER_INPUT');
    expect(await check((p) => setIn(p, 'surprise', '1'))).toBe('SCHEMA_UNKNOWN_FIELD');
    expect(await check((p) => setIn(p, 'universe', ['SYN-US-A', 'SYN-US-E', 'SYN-X']))).toBe('INSTRUMENT_EXCLUDED_LEVERAGED');
    expect(await check((p) => setIn(p, 'account_id', 'SYN-ACCT-2'))).toBe('ACCOUNT_MISMATCH');
    expect(await check((p) => setIn(p, 'rebalance.band', '0.05'))).toBe('OK');
  });
});

describe('AC-12 정책 변경', () => {
  it('정책을 적용하면 새 불변 version과 hash가 생기고 과거 버전은 같은 hash로 재현된다', async () => {
    const h = await makeHarness();
    const v1 = await applyOk(h, ACCT, f05Policy(h));
    const v2 = await applyOk(h, ACCT, f05Policy(h, (p) => setIn(p, 'rebalance.band', '0.04')));
    expect(v1.created && v2.created).toBe(true);
    expect(v2.version.version).toBe(2);
    expect(v2.version.supersedesVersionId).toBe(v1.version.policyVersionId);
    expect(v2.version.contentHash).not.toBe(v1.version.contentHash);

    const list = await h.get(`/api/v1/accounts/${ACCT}/policies`);
    const rows = pick(list.body, 'data') as { version: number; active: boolean; content_hash: string; content: unknown }[];
    expect(rows.map((r) => [r.version, r.active])).toEqual([[2, true], [1, false]]);
    // 과거 버전: 응답으로 받은 content를 다시 읽어 hash를 만들면 응답의 hash와 같다.
    const old = rows[1];
    expect(old?.content_hash).toBe(v1.version.contentHash);
    expect(policyContentHash(parsePolicyContent(old?.content))).toBe(old?.content_hash);
    expect(reproducesHash(v1.version)).toBe(true);
    expect(pick(list.body, 'data.0.change.diff')).toEqual([{ path: 'rebalance.band', before: '0.05', after: '0.04' }]);
  });

  it('같은 내용은 표기·순서가 달라도 같은 hash이고 새 버전을 만들지 않는다', async () => {
    const h = await makeHarness();
    const v1 = await applyOk(h, ACCT, f05Policy(h));
    const reordered = f05Policy(h, (p) => {
      setIn(p, 'targets', [...(p['targets'] as unknown[])].reverse());
      setIn(p, 'rebalance.band', '0.050');
      setIn(p, 'universe', ['SYN-US-E', 'SYN-US-A']);
    });
    expect(policyContentHash(parsePolicyContent(reordered))).toBe(v1.version.contentHash);
    const again = await applyOk(h, ACCT, reordered);
    expect(again.created).toBe(false);
    expect(again.version.policyVersionId).toBe(v1.version.policyVersionId);
    expect(pick((await h.get(`/api/v1/accounts/${ACCT}/policies`)).body, 'data')).toHaveLength(1);
  });

  it('변경 전 영향 목록(활성 후보·승인·접수 주문·예약)을 보여 주고, 영향 hash가 다르면 적용을 거부한다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    const v1 = await applyOk(h, ACCT, f05Policy(h));
    const gen = await generateBandCandidates(h.deps, ACCT);
    const candidateIds = gen.candidates.map((c) => c.record.candidate.candidateId).sort();
    expect(candidateIds).toHaveLength(2);
    h.store.addApproval({
      approvalId: 'APR-1', accountId: ACCT, candidateId: candidateIds[0] ?? '', policyVersionId: v1.version.policyVersionId, decision: 'APPROVE', status: 'APPROVED',
      statusReason: null, principalId: 'PRN-TEST-OWNER', authorityGeneration: 1, validUntil: null, decidedAt: h.clock.now(), statusAt: h.clock.now(),
    });
    h.store.addAcceptedOrder(ACCT, 'INT-1');
    h.store.addActiveReservation(ACCT, 'RSV-1');

    const next = f05Policy(h, (p) => setIn(p, 'rebalance.band', '0.04'));
    const preview = await previewPolicyChange(h.deps, ACCT, next);
    expect(preview.impact.activeCandidates).toEqual(candidateIds);
    expect(preview.impact.liveApprovals).toEqual(['APR-1']);
    expect(preview.impact.acceptedOrders).toEqual(['INT-1']);
    expect(preview.impact.activeReservations).toEqual(['RSV-1']);
    expect(preview.diff.map((d) => d.path)).toEqual(['rebalance.band']);

    expect(await codeOf(applyPolicy(h.deps, ACCT, next, 'not-the-impact-hash'))).toBe('POLICY_IMPACT_HASH_MISMATCH');
    expect((await h.deps.store.policyHistory(ACCT)).versions).toHaveLength(1); // 거부되면 아무것도 안 바뀐다
    expect((await h.deps.store.candidates(ACCT)).every((r) => r.status === 'ACTIVE')).toBe(true);
  });

  it('적용하면 활성 후보와 승인은 INVALIDATED가 되고 접수 주문과 예약은 그대로이며, 이전 버전 승인으로는 새 제출이 거부된다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    const v1 = await applyOk(h, ACCT, f05Policy(h));
    const gen = await generateBandCandidates(h.deps, ACCT);
    const cid = gen.candidates[0]?.record.candidate.candidateId ?? '';
    const approval = (id: string, versionId: string) => ({
      approvalId: id, accountId: ACCT, candidateId: cid, policyVersionId: versionId, decision: 'APPROVE' as const, status: 'APPROVED' as const,
      statusReason: null, principalId: 'PRN-TEST-OWNER', authorityGeneration: 1, validUntil: null, decidedAt: h.clock.now(), statusAt: h.clock.now(),
    });
    h.store.addApproval(approval('APR-1', v1.version.policyVersionId));
    h.store.addAcceptedOrder(ACCT, 'INT-1');
    h.store.addActiveReservation(ACCT, 'RSV-1');
    expect(await checkApprovalForSubmission(h.deps, ACCT, 'APR-1')).toEqual({ ok: true });

    const v2 = await applyOk(h, ACCT, f05Policy(h, (p) => setIn(p, 'rebalance.band', '0.04')));

    const detail = await h.get(`/api/v1/accounts/${ACCT}/candidates/${cid}`);
    expect(pick(detail.body, 'data.status')).toBe('INVALIDATED');
    expect(pick(detail.body, 'data.approval_status')).toBe('INVALIDATED');
    expect(pick(detail.body, 'data.approvals.0.status')).toBe('INVALIDATED');
    expect(pick(detail.body, 'data.approvals.0.status_reason')).toBe('APPROVAL_POLICY_VERSION_STALE');
    expect(await h.deps.store.acceptedOrderIds(ACCT)).toEqual(['INT-1']);
    expect(await h.deps.store.activeReservationIds(ACCT)).toEqual(['RSV-1']);

    expect(await checkApprovalForSubmission(h.deps, ACCT, 'APR-1')).toEqual({ ok: false, status: 'INVALIDATED', code: 'APPROVAL_INVALIDATED' });
    // 아직 무효화되지 않은 상태로 남은 이전 버전 승인도 새 제출에서는 거부된다.
    h.store.addApproval(approval('APR-OLD', v1.version.policyVersionId));
    expect(await checkApprovalForSubmission(h.deps, ACCT, 'APR-OLD')).toEqual({ ok: false, status: 'INVALIDATED', code: 'APPROVAL_POLICY_VERSION_STALE' });
    h.store.addApproval(approval('APR-NEW', v2.version.policyVersionId));
    expect(await checkApprovalForSubmission(h.deps, ACCT, 'APR-NEW')).toEqual({ ok: true });
  });

  it('GET /policies는 활성 표시와 변경 영향 기록을 주고 쓰기 메서드와 모르는 쿼리는 거부한다', async () => {
    const h = await makeHarness();
    const empty = await h.get(`/api/v1/accounts/${ACCT}/policies`);
    expect(empty.status).toBe(200);
    expect(pick(empty.body, 'state')).toBe('EMPTY');
    expect(pick(empty.body, 'reasons.0.code')).toBe('POLICY_NOT_ACTIVE');

    await applyOk(h, ACCT, f05Policy(h));
    const r = await h.get(`/api/v1/accounts/${ACCT}/policies`);
    expect(pick(r.body, 'data.0.policy_version_id')).toBe(`POL-${ACCT}-v1`);
    expect(pick(r.body, 'data.0.content.cash_floor')).toBe('100.00');
    expect(pick(r.body, 'data.0.change.impact_hash')).toEqual(expect.any(String));
    expect((await h.get(`/api/v1/accounts/${ACCT}/policies?x=1`)).status).toBe(400);
    expect((await h.send('POST', `/api/v1/accounts/${ACCT}/policies`)).status).toBe(405);
    expect((await h.get(`/api/v1/accounts/${ACCT}/policies`, OTHER_TOKEN)).status).toBe(403);
  });

  it('활성 정책이 있으면 자산 조회가 목표·편차와 정책 버전을 보여 준다', async () => {
    const h = await makeHarness();
    putPrice(h, 'SYN-US-E', '100.00');
    const v1 = await applyOk(h, ACCT, f05Policy(h));
    const body = (await h.get(`/api/v1/accounts/${ACCT}/assets`)).body;
    const usd = find(body, 'data.sleeves', 'currency', 'USD');
    expect(pick(usd, 'policy_version_id')).toBe(v1.version.policyVersionId);
    const cash = find(usd, 'weights', 'key', 'CASH');
    expect(pick(cash, 'target')).toBe('0.100000');
    expect(pick(cash, 'actual')).toBe('1.000000');
    expect(pick(cash, 'deviation')).toBe('0.900000');
  });
});
