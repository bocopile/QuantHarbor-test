// 동시 실행 시험 본문(AC-20, NFR-08). memory(직렬 트랜잭션)와 실제 PostgreSQL(test-db)이 같은 단언을 쓴다.
import { expect } from 'vitest';
import { approveArgs, dict, seedScenario, submitCalls, usd, type ExecHarness } from './exec.ts';

/** F04: 후보 둘(각 505), 가용 900. 동시에 실행하면 정확히 한 건만 예약·제출되고 나머지는 '가용금 부족'이다. */
export async function checkF04TwoCandidates(h: ExecHarness): Promise<void> {
  const labels = await seedScenario(h, 'f04');
  const a = String((await h.qhOk(approveArgs('SYN-ACCT-F04', labels['f04a'] ?? {})))['approval_id']);
  const b = String((await h.qhOk(approveArgs('SYN-ACCT-F04', labels['f04b'] ?? {})))['approval_id']);
  const before = await usd(h, 'SYN-ACCT-F04');
  expect([before.reserved, before.available]).toEqual(['0.00', '900.00']);

  const outs = await Promise.all([
    h.qh(['execute', '--approval', a, '--account', 'SYN-ACCT-F04']),
    h.qh(['execute', '--approval', b, '--account', 'SYN-ACCT-F04']),
  ]);
  const okCount = outs.filter((o) => o.exitCode === 0).length;
  const rejected = outs.filter((o) => o.exitCode !== 0);
  expect(okCount).toBe(1);
  expect(rejected.map((o) => o.result.code)).toEqual(['INSUFFICIENT_AVAILABLE_CASH']);

  const after = await usd(h, 'SYN-ACCT-F04');
  expect(after.reserved).toBe('505.00'); // 합계 예약 ≤ 900
  expect(Number(after.reserved)).toBeLessThanOrEqual(900);
  expect(await submitCalls(h)).toBe(1);
}

/** 같은 후보(승인)를 20개 동시에 실행하면 소비 1회·제출 1회, 나머지는 '이미 소비됨'이다. */
export async function checkTwentyConcurrentSameCandidate(h: ExecHarness): Promise<void> {
  const labels = await seedScenario(h, 'f01');
  const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', labels['f01'] ?? {})))['approval_id']);
  const outs = await Promise.all(Array.from({ length: 20 }, () => h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1'])));
  const wins = outs.filter((o) => o.exitCode === 0);
  expect(wins).toHaveLength(1);
  const codes = new Set(outs.filter((o) => o.exitCode !== 0).map((o) => o.result.code));
  expect([...codes]).toEqual(['APPROVAL_ALREADY_CONSUMED']);
  expect(await submitCalls(h)).toBe(1);
  const intentId = String(dict(wins[0]?.result.data)['intent_id']);
  expect(await h.rt.broker.receivedSubmits(intentId)).toBe(1);
  const a = await usd(h, 'SYN-ACCT-1');
  expect([a.reserved, a.available]).toEqual(['303.00', '597.00']);
}
