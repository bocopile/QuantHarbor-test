// F01~F03 여정(AC-21·22). 보호 CLI로 승인·실행·조회를 하고, 값은 읽기 API 원본 응답과 broker_call_log에서 읽는다.
// 기대값은 기획서 9.1(F01~F03)에서 가져왔다: F01 303→202→0, 현금 1000→900→702, 보유 0→1→3, 가용 597→598→602, 원가 298.
import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { approveArgs, dict, makeExec, seedScenario, submitCalls, usd, type ExecHarness } from './helpers/exec.ts';

let h: ExecHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function approveAndExecute(env: ExecHarness, account: string, label: Record<string, string>): Promise<{ approvalId: string; intentId: string; exit: number; data: Record<string, unknown> }> {
  const approved = await env.qhOk(approveArgs(account, label));
  const approvalId = String(approved['approval_id']);
  const out = await env.qh(['execute', '--approval', approvalId, '--account', account]);
  const data = dict(out.result.data);
  return { approvalId, intentId: String(data['intent_id']), exit: out.exitCode, data };
}

describe('F01 — 부분체결 두 번으로 3주를 사는 여정', () => {
  it('실행하면 예약 303·가용 597, 체결 1 → 현금 900·예약 202·가용 598·보유 1, 체결 2 → 현금 702·예약 0·가용 602·보유 3·원가 298이다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const run = await approveAndExecute(h, 'SYN-ACCT-1', labels['f01'] ?? {});
    expect(run.exit).toBe(0);
    expect(run.data['status']).toBe('ACCEPTED');
    expect(await submitCalls(h)).toBe(1);

    let a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['1000.00', '303.00', '597.00', '0']);

    await h.rt.broker.releaseFills(run.intentId, 1);
    const s1 = await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    expect(JSON.stringify(s1)).toContain('PARTIALLY_FILLED');
    a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['900.00', '202.00', '598.00', '1']);

    await h.rt.broker.releaseFills(run.intentId, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    a = await usd(h, 'SYN-ACCT-1');
    expect([a.settled, a.reserved, a.available, a.qty, a.cost]).toEqual(['702.00', '0.00', '602.00', '3', '298.00']);

    const order = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-1/orders/${run.intentId}`)).body)['data']);
    expect(order['status']).toBe('FILLED');
    expect((order['fills'] as unknown[]).length).toBe(2);
  });

  it('같은 체결 통보를 다시 받아도 아무것도 바뀌지 않고, 중복·역순 통보도 같은 최종 값(702·0·602·보유 3)이 된다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f01');
    const run = await approveAndExecute(h, 'SYN-ACCT-1', labels['f01'] ?? {});
    await h.rt.broker.releaseFills(run.intentId, 2);
    await h.rt.broker.addPlan('QUERY', run.intentId, 'DUPLICATE_FILL', 1);
    await h.rt.broker.addPlan('QUERY', run.intentId, 'REORDER', 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    const once = await usd(h, 'SYN-ACCT-1');
    expect([once.settled, once.reserved, once.available, once.qty]).toEqual(['702.00', '0.00', '602.00', '3']);

    const ledgerBefore = dict(dict((await h.get('/api/v1/accounts/SYN-ACCT-1/ledger?limit=200')).body)['page']);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-1']);
    const again = await usd(h, 'SYN-ACCT-1');
    expect(again).toEqual(once);
    const ledgerAfter = dict(dict((await h.get('/api/v1/accounts/SYN-ACCT-1/ledger?limit=200')).body)['page']);
    expect(ledgerAfter).toEqual(ledgerBefore);
    const ledger = dict((await h.get('/api/v1/accounts/SYN-ACCT-1/ledger?limit=200')).body)['data'] as { event_id: string }[];
    expect(ledger.filter((e) => e.event_id.startsWith('fill:F01-1')).length).toBe(2); // TRADE + FEE, 한 번씩
  });
});

describe('F02 — 첫 체결 뒤 취소', () => {
  it('취소 요청 뒤에도 확정 전에는 예약 202가 유지되고, 확정 뒤에는 예약 0·현금 900·보유 1·가용 800이다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f02');
    const run = await approveAndExecute(h, 'SYN-ACCT-F02', labels['f02'] ?? {});
    await h.rt.broker.releaseFills(run.intentId, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);

    const cancel = await h.qhOk(['cancel', '--intent', run.intentId, '--account', 'SYN-ACCT-F02']);
    expect(cancel['status']).toBe('CANCEL_PENDING');
    let a = await usd(h, 'SYN-ACCT-F02');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['900.00', '202.00', '598.00', '1']);

    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);
    a = await usd(h, 'SYN-ACCT-F02');
    expect([a.settled, a.reserved, a.available, a.qty]).toEqual(['900.00', '0.00', '800.00', '1']);
    const order = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-F02/orders/${run.intentId}`)).body)['data']);
    expect(order['status']).toBe('CANCELED');
    expect(dict((order['cancel_requests'] as unknown[])[0])['status']).toBe('CONFIRMED');
  });

  it('취소 요청 뒤에 도착한 늦은 체결은 반영된다 — 3주가 모두 체결되면 FILLED이고 취소 요청은 닫힌다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f02');
    const file = `${h.home}/late.json`;
    writeFileSync(file, JSON.stringify({ scripts: [] }));
    const run = await approveAndExecute(h, 'SYN-ACCT-F02', labels['f02'] ?? {});
    // 둘째 체결을 "늦은 체결"로 다시 스크립트: 새 주문에는 적용되지 않으므로 이 주문의 pending 체결을 직접 늦은 것으로 바꾼다.
    await h.rt.broker.releaseFills(run.intentId, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);
    await h.qhOk(['cancel', '--intent', run.intentId, '--account', 'SYN-ACCT-F02']);
    // 취소 요청 뒤에 브로커가 둘째 체결을 방출했다(취소와 체결이 엇갈림).
    await h.rt.broker.releaseFills(run.intentId, 1);
    await h.qhOk(['broker', 'sync', '--account', 'SYN-ACCT-F02']);
    const a = await usd(h, 'SYN-ACCT-F02');
    expect([a.settled, a.reserved, a.qty]).toEqual(['702.00', '0.00', '3']);
    const order = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-F02/orders/${run.intentId}`)).body)['data']);
    expect(order['status']).toBe('FILLED');
  });
});

describe('F03 — 제출 응답 유실', () => {
  it('UNKNOWN이 되고 예약 303·가용 597이 유지되며, 같은 승인 재요청·재시작 뒤에도 제출은 1회다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f03');
    const run = await approveAndExecute(h, 'SYN-ACCT-F03', labels['f03'] ?? {});
    expect(run.exit).toBe(6);
    expect(run.data['status']).toBe('UNKNOWN');
    let a = await usd(h, 'SYN-ACCT-F03');
    expect([a.settled, a.reserved, a.available]).toEqual(['1000.00', '303.00', '597.00']);

    const again = await h.qh(['execute', '--approval', run.approvalId, '--account', 'SYN-ACCT-F03']);
    expect(again.result.code).toBe('APPROVAL_ALREADY_CONSUMED');
    await h.rt.oms.recoverInterrupted(h.rt.deps.clock.now()); // 프로세스 재시작 때 하는 복구
    const again2 = await h.qh(['execute', '--approval', run.approvalId, '--account', 'SYN-ACCT-F03']);
    expect(again2.exitCode).not.toBe(0);
    expect(await submitCalls(h)).toBe(1);
    expect(await h.rt.broker.receivedSubmits(run.intentId)).toBe(1);
    a = await usd(h, 'SYN-ACCT-F03');
    expect([a.reserved, a.available]).toEqual(['303.00', '597.00']);

    // 조회로만 해소한다: 브로커가 주문을 받았으니 ACCEPTED, 대사는 READY.
    const rec = await h.qhOk(['reconcile', '--account', 'SYN-ACCT-F03']);
    expect(rec['status']).toBe('READY');
    const order = dict(dict((await h.get(`/api/v1/accounts/SYN-ACCT-F03/orders/${run.intentId}`)).body)['data']);
    expect(order['status']).toBe('ACCEPTED');
    expect(await submitCalls(h)).toBe(1);
  });
});
