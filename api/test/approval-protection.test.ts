// AC-17·18·19·24: 보호 승인과 실행 직전 재검사. 거부는 0이 아닌 종료 코드·이유 코드·감사 사건을 남기고 브로커 제출은 0건이다.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ingestLedgerEvent } from '../src/app/services.ts';
import type { ApprovalRow, AuditRow, OmsStore, OmsTx } from '../src/app/oms-ports.ts';
import { executeApproval } from '../src/app/execute.ts';
import { authenticateOwner } from '../src/app/approval-service.ts';
import { approveArgs, dict, makeExec, seedScenario, submitCalls, usd, type ExecHarness } from './helpers/exec.ts';

let h: ExecHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const rejectedAudit = async (env: ExecHarness, action: string, code: string): Promise<AuditRow[]> =>
  (await env.rt.oms.audits()).filter((a) => a.action === action && a.outcome === 'REJECTED' && a.reasonCode === code);

describe('AC-17 qh approve 거부 행렬', () => {
  it('유효한 owner가 맞는 값으로 승인하면 APPROVED가 되고 ALLOWED 감사 사건이 남는다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const out = await h.qh(approveArgs('SYN-ACCT-1', l));
    expect(out.exitCode).toBe(0);
    expect(dict(out.result.data)['status']).toBe('APPROVED');
    const audit = (await h.rt.oms.audits('SYN-ACCT-1')).filter((a) => a.action === 'approve' && a.outcome === 'ALLOWED');
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(await readOwnerToken(h)); // 감사에 토큰 원문이 없다
  });

  it('인증이 없으면 exit 3 AUTH_MISSING, 모르는 토큰이면 AUTH_INVALID이고 둘 다 감사에 남고 제출은 0건이다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const noToken = await h.qh(approveArgs('SYN-ACCT-1', l), { QH_HOME: `${h.home}/nowhere` });
    expect([noToken.exitCode, noToken.result.code]).toEqual([3, 'AUTH_MISSING']);
    writeFileSync(`${h.home}/unknown.token`, 'fake-qh-m4-unregistered-token-000000000009\n', { mode: 0o600 }); // agentcrew:allow-secret
    const bad = await h.qh(approveArgs('SYN-ACCT-1', l, ['--owner-token-file', `${h.home}/unknown.token`]));
    expect([bad.exitCode, bad.result.code]).toEqual([3, 'AUTH_INVALID']);
    // 등록된 VIEWER 토큰으로는 금융 쓰기를 할 수 없다.
    const viewer = await h.qh(approveArgs('SYN-ACCT-1', l, ['--owner-token-file', `${h.home}/viewer-in.token`]));
    expect([viewer.exitCode, viewer.result.code]).toEqual([3, 'AUTH_ROLE_FORBIDDEN']);
    expect(await rejectedAudit(h, 'approve', 'AUTH_MISSING')).toHaveLength(1);
    expect(await rejectedAudit(h, 'approve', 'AUTH_INVALID')).toHaveLength(1);
    expect(await submitCalls(h)).toBe(0);
    expect((await h.get('/api/v1/accounts/SYN-ACCT-1/candidates')).status).toBe(200);
  });

  it('만료된 후보는 CANDIDATE_EXPIRED로 거부한다(15분 TTL, 가상 시계 16분 뒤)', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    await h.qhOk(['clock', 'advance', '16m']);
    const out = await h.qh(approveArgs('SYN-ACCT-1', l));
    expect([out.exitCode, out.result.code]).toEqual([4, 'CANDIDATE_EXPIRED']);
    expect(await rejectedAudit(h, 'approve', 'CANDIDATE_EXPIRED')).toHaveLength(1);
    expect(await submitCalls(h)).toBe(0);
  });

  it('거절한 후보는 CANDIDATE_DENIED, 철회한 승인의 후보는 APPROVAL_REVOKED로 다시 승인할 수 없다', async () => {
    h = await makeExec();
    const labels = await seedScenario(h, 'f04');
    const a = labels['f04a'] ?? {};
    const b = labels['f04b'] ?? {};
    await h.qhOk(['deny', '--candidate', a['candidate_id'] ?? '', '--account', 'SYN-ACCT-F04', '--reason', 'no']);
    const denied = await h.qh(approveArgs('SYN-ACCT-F04', a));
    expect([denied.exitCode, denied.result.code]).toEqual([4, 'CANDIDATE_DENIED']);

    const ok = await h.qhOk(approveArgs('SYN-ACCT-F04', b));
    await h.qhOk(['revoke', '--approval', String(ok['approval_id']), '--account', 'SYN-ACCT-F04']);
    const revoked = await h.qh(approveArgs('SYN-ACCT-F04', b));
    expect([revoked.exitCode, revoked.result.code]).toEqual([4, 'APPROVAL_REVOKED']);
    const exec = await h.qh(['execute', '--approval', String(ok['approval_id']), '--account', 'SYN-ACCT-F04']);
    expect(exec.result.code).toBe('APPROVAL_REVOKED');
    expect(await submitCalls(h)).toBe(0);
  });

  it('다른 계좌로 승인하면 ACCOUNT_MISMATCH, 후보 hash·정책 버전·수량·행동이 다르면 각각 이유 코드로 거부한다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const other = await h.qh(approveArgs('SYN-ACCT-F02', l));
    expect(other.result.code).toBe('ACCOUNT_MISMATCH');
    const cases: [string[], string][] = [
      [['--hash', '0'.repeat(64)], 'CANDIDATE_HASH_MISMATCH'],
      [['--policy-version', 'POL-SYN-ACCT-1-v9'], 'POLICY_VERSION_MISMATCH'],
      [['--qty', '2'], 'QUANTITY_MISMATCH'],
      [['--action', 'SELL'], 'ACTION_MISMATCH'],
      [['--env', 'PROD'], 'ENVIRONMENT_MISMATCH'],
    ];
    for (const [override, code] of cases) {
      const args = approveArgs('SYN-ACCT-1', l);
      for (let i = 0; i < override.length; i += 2) args[args.indexOf(override[i] ?? '') + 1] = override[i + 1] ?? '';
      const out = await h.qh(args);
      expect([out.exitCode, out.result.code], code).toEqual([4, code]);
    }
    expect(await submitCalls(h)).toBe(0);
  });

  it('승인 유효기간이 후보 만료를 넘으면 APPROVAL_VALIDITY_EXCEEDS_CANDIDATE, 기본값은 후보 만료다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const over = await h.qh(approveArgs('SYN-ACCT-1', l, ['--valid-until', '2027-03-10T14:46:00Z']));
    expect([over.exitCode, over.result.code]).toEqual([4, 'APPROVAL_VALIDITY_EXCEEDS_CANDIDATE']);
    const ok = await h.qhOk(approveArgs('SYN-ACCT-1', l));
    expect(ok['valid_until']).toBe(l['expires_at']);
  });

  it('auth rotate 뒤: 옛 토큰은 AUTH_INVALID, 이전 세대 승인은 INVALIDATED라 실행이 거부되고 제출은 0건이다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approved = await h.qhOk(approveArgs('SYN-ACCT-1', l));
    const oldToken = await readOwnerToken(h);
    const rot = await h.qhOk(['auth', 'rotate', '--account', 'SYN-ACCT-1']);
    expect(rot['authority_generation']).toBe(2);
    expect(await readOwnerToken(h)).not.toBe(oldToken);

    const exec = await h.qh(['execute', '--approval', String(approved['approval_id']), '--account', 'SYN-ACCT-1']);
    expect([exec.exitCode, exec.result.code]).toEqual([4, 'APPROVAL_INVALIDATED']);
    expect(await rejectedAudit(h, 'execute', 'APPROVAL_INVALIDATED')).toHaveLength(1);

    const stale = await h.qh(['stop'], { QH_OWNER_TOKEN_FILE: `${h.home}/old.token` });
    expect(stale.result.code).toBe('AUTH_MISSING');
    expect(await submitCalls(h)).toBe(0);
    // 새 세대로 다시 승인하면 실행된다(후보는 그대로 ACTIVE).
    const again = await h.qhOk(approveArgs('SYN-ACCT-1', l));
    expect(again['authority_generation']).toBe(2);
  });

  it('웹·HTTP에는 승인 경로가 없다 — POST·PUT·PATCH·DELETE는 405 READ_ONLY_API다', async () => {
    h = await makeExec();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const r = await h.app.inject({ method, url: '/api/v1/accounts/SYN-ACCT-1/candidates/CND-x/approve' });
      expect(r.statusCode, method).toBe(405);
      expect(JSON.parse(r.body).error.code).toBe('READ_ONLY_API');
    }
  });
});

describe('AC-18 실행 직전 재검사', () => {
  it('승인 뒤 시세가 STALE이 되면 QUOTE_STALE로 거부하고 broker_call_log는 0건, 승인은 소비되지 않는다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approved = await h.qhOk(approveArgs('SYN-ACCT-1', l));
    const callsBefore = (await h.rt.oms.brokerCalls()).length; // 시나리오의 대사 조회(SNAPSHOT)는 이미 있다
    await h.qhOk(['clock', 'advance', '61s']);
    const out = await h.qh(['execute', '--approval', String(approved['approval_id']), '--account', 'SYN-ACCT-1']);
    expect([out.exitCode, out.result.code]).toEqual([4, 'QUOTE_STALE']);
    expect((await h.rt.oms.brokerCalls()).length).toBe(callsBefore); // 거부된 실행은 브로커를 부르지 않는다
    expect(await submitCalls(h)).toBe(0);
    expect(await rejectedAudit(h, 'execute', 'QUOTE_STALE')).toHaveLength(1);
    const a = await usd(h, 'SYN-ACCT-1');
    expect(a.reserved).toBe('0.00');
    const row = await h.rt.oms.read((tx) => tx.approval(String(approved['approval_id'])));
    expect(row?.status).toBe('APPROVED');
  });

  it('세션이 STOPPED면 SESSION_STOPPED, 대사 뒤 원장이 바뀌면 RECONCILIATION_NOT_READY로 거부한다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approved = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    await h.qhOk(['stop']);
    expect((await h.qh(['execute', '--approval', approved, '--account', 'SYN-ACCT-1'])).result.code).toBe('SESSION_STOPPED');
    await h.qhOk(['reconcile', '--account', 'SYN-ACCT-1']);
    await h.qhOk(['resume']);
    // 대사 뒤에 원장 사건이 들어왔다(합성 입금): 옛 대사는 지금 상태의 확정이 아니다.
    await ingestLedgerEvent(h.rt.deps, 'SYN-ACCT-1', {
      event_id: 'DEP-AFTER-RECON', event_type: 'DEPOSIT', currency: 'USD', settled_cash_delta: '1.00', economic_at: '2027-03-10T14:30:00Z', source_ref: 'test:m4',
    });
    const stale = await h.qh(['execute', '--approval', approved, '--account', 'SYN-ACCT-1']);
    expect([stale.exitCode, stale.result.code]).toEqual([6, 'RECONCILIATION_NOT_READY']);
    expect(await submitCalls(h)).toBe(0);
  });

  it('위험 한도: 종목 집중도를 넘는 후보는 RISK_CONCENTRATION_EXCEEDED로 거부한다', async () => {
    h = await makeExec();
    await seedScenario(h, 'f01');
    // 목표 비중 0.45·최대 0.60인 SYN-US-A를 7주(700 > 600 = 0.60 × 1000) 사려는 후보. 주문 금액 700은 한도 1000 이내다.
    const c = dict((await h.qhOk(['candidate', 'propose', '--account', 'SYN-ACCT-1', '--instrument', 'SYN-US-A', '--side', 'BUY', '--qty', '7', '--intent', 'RISK-7'])));
    const approved = String((await h.qhOk(approveArgs('SYN-ACCT-1', { ...(c as Record<string, string>), qty: '7' })))['approval_id']);
    const out = await h.qh(['execute', '--approval', approved, '--account', 'SYN-ACCT-1']);
    expect(out.result.code).toBe('RISK_CONCENTRATION_EXCEEDED');
    expect(await submitCalls(h)).toBe(0);
  });
});

describe('AC-19 한 트랜잭션과 커밋 뒤 단일 egress', () => {
  it('트랜잭션 중간(outbox)에서 실패하면 승인·예약·intent가 하나도 남지 않고 제출도 0건이다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approved = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const real = h.rt.oms;
    const failing: OmsStore = {
      ...real,
      kind: real.kind,
      transact: (fn) =>
        real.transact((tx) => {
          const wrapped: OmsTx = Object.create(tx) as OmsTx;
          Object.defineProperty(wrapped, 'insertOutbox', { value: () => Promise.reject(new Error('injected failure after reserve')) });
          return fn(wrapped);
        }),
    } as OmsStore;
    const auth = await authenticateOwner(h.rt.deps, await readOwnerToken(h), 'SYN-ACCT-1', 'execute');
    await expect(executeApproval({ ...h.rt.deps, oms: failing }, auth, { accountId: 'SYN-ACCT-1', approvalId: approved })).rejects.toThrow('injected failure');

    const row: ApprovalRow | undefined = await real.read((tx) => tx.approval(approved));
    expect(row?.status).toBe('APPROVED');
    expect(await real.read((tx) => tx.intents('SYN-ACCT-1'))).toEqual([]);
    const a = await usd(h, 'SYN-ACCT-1');
    expect([a.reserved, a.available]).toEqual(['0.00', '900.00']);
    expect(await submitCalls(h)).toBe(0);
  });

  it('브로커 제출은 커밋 뒤에만 일어난다 — 제출 순간 승인은 이미 CONSUMED, 의도는 SUBMITTING, 예약은 303.00이다', async () => {
    h = await makeExec();
    const l = (await seedScenario(h, 'f01'))['f01'] ?? {};
    const approved = String((await h.qhOk(approveArgs('SYN-ACCT-1', l)))['approval_id']);
    const seen: string[] = [];
    const real = h.rt.broker;
    const spy = Object.create(real) as typeof real;
    spy.submit = async (req) => {
      seen.push(
        await h!.rt.oms.read(async (tx) => `${(await tx.approval(approved))?.status}/${(await tx.intent(req.clientOrderId))?.status}/${(await tx.reservation(req.clientOrderId))?.amountRemaining?.toString()}`),
      );
      return real.submit(req);
    };
    const auth = await authenticateOwner(h.rt.deps, await readOwnerToken(h), 'SYN-ACCT-1', 'execute');
    await executeApproval({ ...h.rt.deps, broker: spy }, auth, { accountId: 'SYN-ACCT-1', approvalId: approved });
    expect(seen).toEqual(['CONSUMED/SUBMITTING/303.00']);
    expect(await submitCalls(h)).toBe(1);
  });
});

async function readOwnerToken(env: ExecHarness): Promise<string> {
  return Promise.resolve(readFileSync(`${env.home}/owner.token`, 'utf8').trim());
}
