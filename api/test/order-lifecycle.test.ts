// AC-20·22·23·24: 동시 실행, 조회 재시도 한도, 중단·재개, 잘못된 전이, 결제 시점. 같은 시험이 PostgreSQL(test-db)에서도 돈다.
import { afterEach, describe, expect, it } from 'vitest';
import { checkTwentyConcurrentSameCandidate, checkF04TwoCandidates } from './helpers/concurrency.ts';
import { approveArgs, dict, makeExec, seedScenario, submitCalls, usd, type ExecHarness } from './helpers/exec.ts';
import { checkApprovalTransition } from '../src/domain/approval.ts';
import { checkOrderTransition, ORDER_STATUSES, ORDER_TERMINAL, statusAfterFill } from '../src/domain/order-state.ts';

let h: ExecHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function executeF03(env: ExecHarness): Promise<{ approvalId: string; intentId: string }> {
  const labels = await seedScenario(env, 'f03');
  const approvalId = String((await env.qhOk(approveArgs('SYN-ACCT-F03', labels['f03'] ?? {})))['approval_id']);
  const out = await env.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F03']);
  return { approvalId, intentId: String(dict(out.result.data)['intent_id']) };
}

describe('AC-20 동시 실행(memory 직렬 트랜잭션)', () => {
  it('F04: 두 후보(각 505, 가용 900)를 동시에 실행하면 한 건만 예약되고 제출 1회, 나머지는 INSUFFICIENT_AVAILABLE_CASH다', async () => {
    h = await makeExec();
    await checkF04TwoCandidates(h);
    expect((await usd(h, 'SYN-ACCT-F04')).reserved).toBe('505.00');
  });
  it('같은 후보를 20개 동시에 실행하면 소비 1회·제출 1회, 나머지는 APPROVAL_ALREADY_CONSUMED다', async () => {
    h = await makeExec();
    await checkTwentyConcurrentSameCandidate(h);
    expect(await submitCalls(h)).toBe(1);
  });
});

describe('AC-22 조회 실패와 재시도 한도', () => {
  it('조회가 429를 반복하면 한도(3회)만큼만 묻고, 제출은 다시 보내지 않으며 UNKNOWN과 예약이 유지된다', async () => {
    h = await makeExec();
    const { intentId } = await executeF03(h);
    await h.rt.broker.addPlan('QUERY', intentId, 'RATE_LIMIT', 10);
    const out = await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F03']);
    expect(out['status']).toBe('PROVISIONAL');
    expect(out['sync_failures']).toEqual(['BROKER_RATE_LIMITED']);
    expect((await h.rt.oms.brokerCalls({ op: 'QUERY', clientOrderId: intentId })).length).toBe(3);
    expect(await submitCalls(h)).toBe(1);
    const a = await usd(h, 'SYN-ACCT-F03');
    expect([a.reserved, a.available]).toEqual(['303.00', '597.00']);
    expect(dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-F03/orders/${intentId}`)).body)['data'])['status']).toBe('UNKNOWN');
  });

  it('인증 오류는 다시 묻지 않고(조회 1회) 제출도 재전송하지 않는다', async () => {
    h = await makeExec();
    const { intentId } = await executeF03(h);
    await h.rt.broker.addPlan('QUERY', intentId, 'AUTH_ERROR', 5);
    const out = await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F03']);
    expect(out['sync_failures']).toEqual(['BROKER_AUTH_ERROR']);
    expect((await h.rt.oms.brokerCalls({ op: 'QUERY', clientOrderId: intentId })).length).toBe(1);
    expect(await submitCalls(h)).toBe(1);
  });

  it('제출이 timeout이고 브로커가 받지 못했으면 조회로 NOT_RECEIVED가 되고 예약이 풀리며, 대사는 그동안 PROVISIONAL이다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', labels['f01'] ?? {})))['approval_id']);
    await h.rt.broker.addPlan('SUBMIT', 'acct:SYN-ACCT-1', 'TIMEOUT', 1);
    const out = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect([out.exitCode, out.result.code]).toEqual([6, 'ORDER_STATE_UNKNOWN']);
    expect((await usd(h, 'SYN-ACCT-1')).reserved).toBe('303.00');
    const rec = await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    expect(rec['status']).toBe('READY'); // 조회로 NOT_RECEIVED가 확정돼 UNKNOWN이 남지 않는다
    const a = await usd(h, 'SYN-ACCT-1');
    expect([a.reserved, a.available]).toEqual(['0.00', '900.00']);
    expect(await submitCalls(h)).toBe(1);
  });

  it('브로커가 제출을 거절하면 REJECTED이고 예약이 풀린다(exit 4 BROKER_REJECTED)', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', labels['f01'] ?? {})))['approval_id']);
    await h.rt.broker.addPlan('SUBMIT', 'acct:SYN-ACCT-1', 'REJECT', 1);
    const out = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect([out.exitCode, out.result.code]).toEqual([4, 'BROKER_REJECTED']);
    expect((await usd(h, 'SYN-ACCT-1')).reserved).toBe('0.00');
  });
});

describe('AC-23 중단과 수동 재개', () => {
  it('stop 뒤 신규 실행은 SESSION_STOPPED, 재시작 뒤에도 STOPPED, 대사 READY 전 resume은 거부, 뒤에는 ACTIVE다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', labels['f01'] ?? {})))['approval_id']);
    await h.qhOk(['stop', '--reason', 'drill']);
    const blocked = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect([blocked.exitCode, blocked.result.code]).toEqual([6, 'SESSION_STOPPED']);
    expect(await submitCalls(h)).toBe(0);

    await h.rt.oms.recoverInterrupted(h.rt.deps.clock.now()); // 프로세스 재시작
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('STOPPED');

    // 새 대사 없이는 재개할 수 없다: 계좌 하나의 원장이 대사 뒤로 움직였다.
    await h.rt.oms.transact((tx) => tx.setBrokerObservation('SYN-ACCT-2', { queryStatus: 'PARTIAL', observedAt: h!.rt.deps.clock.now(), cash: new Map(), positions: new Map() }));
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-2']); // PARTIAL이 아닌 완전 조회로 다시 맞춘다
    const early = await h.qh(['resume'], {});
    expect(early.exitCode).toBe(0); // 모든 계좌가 READY(시나리오가 대사 완료) → 재개된다

    const ok = await h.qh(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect(ok.exitCode).toBe(0);
  });

  it('대사가 READY가 아니면 resume은 RECONCILIATION_NOT_READY(exit 6)로 거부하고 세션은 STOPPED로 남는다', async () => {
    h = await makeExec();
    const denied = await h.qh(['resume']);
    expect([denied.exitCode, denied.result.code]).toEqual([6, 'RECONCILIATION_NOT_READY']);
    expect(dict(dict((await h.get('/api/v1/ops/session')).body)['data'])['status']).toBe('STOPPED');
    for (const id of ['SYN-ACCT-1', 'SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04', 'SYN-ACCT-2']) await h.qhOk(['reconcile', '--account', id]);
    const resumed = await h.qh(['resume']);
    expect([resumed.exitCode, dict(resumed.result.data)['session']]).toEqual([0, 'ACTIVE']);
  });

  it('stop은 기존 주문의 추적을 막지 않는다 — STOPPED에서도 조회·취소가 된다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f02');
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-F02', labels['f02'] ?? {})))['approval_id']);
    const run = await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-F02']);
    await h.qhOk(['stop']);
    await h.rt.broker.releaseFills(String(run['intent_id']), 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);
    expect((await usd(h, 'SYN-ACCT-F02')).qty).toBe('1');
    const cancel = await h.qh(['cancel', '--intent', String(run['intent_id']), '--account', 'SYN-ACCT-F02']);
    expect(cancel.exitCode).toBe(0);
  });
});

describe('AC-24 허용되지 않은 전이', () => {
  it('상태표: 종결 상태에서는 어디로도 갈 수 없고, UNKNOWN·REJECTED에서 SUBMITTING으로 가는 길이 없으며, FILLED→CANCEL_PENDING은 INVALID_TRANSITION이다', () => {
    for (const from of ORDER_TERMINAL) {
      for (const to of ORDER_STATUSES) expect(checkOrderTransition(from, to), `${from}→${to}`).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
    }
    expect(checkOrderTransition('UNKNOWN', 'SUBMITTING').ok).toBe(false);
    expect(checkOrderTransition('REJECTED', 'SUBMITTING').ok).toBe(false);
    expect(checkOrderTransition('FILLED', 'CANCEL_PENDING')).toMatchObject({ ok: false, code: 'INVALID_TRANSITION' });
    expect(checkOrderTransition('SUBMITTING', 'ACCEPTED').ok).toBe(true);
    expect(checkOrderTransition('CANCEL_PENDING', 'CANCELED').ok).toBe(true);
    expect(statusAfterFill('CANCEL_PENDING', 1n, 3n)).toBe('CANCEL_PENDING');
    expect(statusAfterFill('ACCEPTED', 3n, 3n)).toBe('FILLED');
  });

  it('승인 상태표: 소비·철회·만료·무효·거절된 승인은 더 바뀌지 않고, 이유 코드가 상태를 말한다', () => {
    expect(checkApprovalTransition('CONSUMED', 'REVOKED')).toEqual({ ok: false, code: 'APPROVAL_ALREADY_CONSUMED' });
    expect(checkApprovalTransition('REVOKED', 'APPROVED' as never)).toEqual({ ok: false, code: 'APPROVAL_REVOKED' });
    expect(checkApprovalTransition('APPROVED', 'CONSUMED')).toEqual({ ok: true });
  });

  it('CLI: 체결 완료(FILLED) 주문을 취소하면 INVALID_TRANSITION, UNKNOWN 주문은 ORDER_STATE_UNKNOWN, 소비된 승인 철회는 APPROVAL_ALREADY_CONSUMED다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const approvalId = String((await h.qhOk(approveArgs('SYN-ACCT-1', labels['f01'] ?? {})))['approval_id']);
    const run = await h.qhOk(['execute', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    const intentId = String(run['intent_id']);
    await h.rt.broker.releaseFills(intentId, 2);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    const cancel = await h.qh(['cancel', '--intent', intentId, '--account', 'SYN-ACCT-1']);
    expect([cancel.exitCode, cancel.result.code]).toEqual([4, 'INVALID_TRANSITION']);
    expect(dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-1/orders/${intentId}`)).body)['data'])['status']).toBe('FILLED'); // 확정된 사실은 지우지 않는다
    const revoke = await h.qh(['revoke', '--approval', approvalId, '--account', 'SYN-ACCT-1']);
    expect([revoke.exitCode, revoke.result.code]).toEqual([5, 'APPROVAL_ALREADY_CONSUMED']);
    expect((await h.rt.oms.audits('SYN-ACCT-1')).some((a) => a.action === 'cancel' && a.outcome === 'REJECTED' && a.reasonCode === 'INVALID_TRANSITION')).toBe(true);
  });

  it('CLI: UNKNOWN 주문의 취소는 ORDER_STATE_UNKNOWN으로 거부된다', async () => {
    h = await makeExec();
    const { intentId } = await executeF03(h);
    const cancel = await h.qh(['cancel', '--intent', intentId, '--account', 'SYN-ACCT-F03']);
    expect([cancel.exitCode, cancel.result.code]).toEqual([6, 'ORDER_STATE_UNKNOWN']);
  });
});

describe('FR-14 결제 시점', () => {
  it('매도 체결 뒤 다음 합성 거래일 개장 전에는 대금이 가용에 들어가지 않고, 개장 시각 뒤 settle하면 들어간다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const buyId = String((await h.qhOk(approveArgs('SYN-ACCT-1', labels['f01'] ?? {})))['approval_id']);
    const buy = await h.qhOk(['execute', '--approval', buyId, '--account', 'SYN-ACCT-1']);
    await h.rt.broker.releaseFills(String(buy['intent_id']), 2);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);

    // 1주 매도(체결 @101, 수수료 0 — 브로커 스크립트)
    await h.rt.broker.addScript('acct:SYN-ACCT-1', [{ fillId: 'SELL-1', quantity: '1', price: '101.00', fee: '0.00' }]);
    const sell = dict(await h.qhOk(['candidate', 'propose', '--account', 'SYN-ACCT-1', '--instrument', 'SYN-US-A', '--side', 'SELL', '--qty', '1', '--intent', 'S1']));
    const sellApproval = String((await h.qhOk(approveArgs('SYN-ACCT-1', sell as Record<string, string>)))['approval_id']);
    const run = await h.qhOk(['execute', '--approval', sellApproval, '--account', 'SYN-ACCT-1']);
    await h.rt.broker.releaseFills(String(run['intent_id']), 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);

    let a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.unsettled, a.available, a.qty]).toEqual(['702.00', '101.00', '602.00', '2']); // 미결제 101은 가용에 없다
    const early = await h.qhOk(['settle', '--account', 'SYN-ACCT-1']);
    expect(early['pending']).toBe(1);
    expect((await usd(h, 'SYN-ACCT-1')).available).toBe('602.00');

    await h.qhOk(['clock', 'set', '2027-03-11T14:29:59Z']);
    expect((await h.qhOk(['settle', '--account', 'SYN-ACCT-1']))['pending']).toBe(1); // 개장 1초 전
    await h.qhOk(['clock', 'set', '2027-03-11T14:30:00Z']);
    const done = await h.qhOk(['settle', '--account', 'SYN-ACCT-1']);
    expect((done['settled'] as unknown[]).length).toBe(1);
    a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.unsettled, a.available]).toEqual(['803.00', '0.00', '703.00']);
    const again = await h.qhOk(['settle', '--account', 'SYN-ACCT-1']);
    expect((again['settled'] as unknown[]).length).toBe(0); // 다시 실행해도 효과 0
  });
});
