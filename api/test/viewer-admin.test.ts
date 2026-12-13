// 계약 x-cli: qh auth viewer add|revoke. VIEWER 토큰은 sha256만 저장하고 GET만 할 수 있다. 감사에는 principal_id와 sha256 앞 8자만 남는다.
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { dict, makeExec, type ExecHarness } from './helpers/exec.ts';

let h: ExecHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const NEW_VIEWER = 'fake-qh-m4-second-viewer-token-00000000002'; // agentcrew:allow-secret

describe('auth viewer add · revoke', () => {
  it('새 VIEWER 토큰을 더하면 그 토큰으로 GET이 200이고, 같은 값을 다시 더하면 VIEWER_TOKEN_ALREADY_REGISTERED(exit 0)다', async () => {
    h = await makeExec();
    const file = `${h.home}/v2.token`;
    writeFileSync(file, `${NEW_VIEWER}\n`, { mode: 0o600 });
    const add = await h.qh(['auth', 'viewer', 'add', '--token-file', file]);
    expect([add.exitCode, add.result.code]).toEqual([0, 'OK']);
    expect((await h.get('/api/v1/accounts/SYN-ACCT-1/assets', NEW_VIEWER)).status).toBe(200);
    const again = await h.qh(['auth', 'viewer', 'add', '--token-file', file]);
    expect([again.exitCode, again.result.code]).toEqual([0, 'VIEWER_TOKEN_ALREADY_REGISTERED']);
    const audit = (await h.rt.oms.audits()).filter((a) => a.action === 'auth.viewer.add');
    expect(audit.length).toBe(2);
    expect(JSON.stringify(audit)).not.toContain(NEW_VIEWER);
  });

  it('OWNER 토큰과 같은 값은 exit 5 AUTH_TOKEN_CONFLICT, 형식이 틀리면 exit 2 SCHEMA_REQUIRED_FIELD_MISSING(detail.field=viewer_token)이다', async () => {
    h = await makeExec();
    const conflict = await h.qh(['auth', 'viewer', 'add', '--token-file', `${h.home}/owner.token`]);
    expect([conflict.exitCode, conflict.result.code]).toEqual([5, 'AUTH_TOKEN_CONFLICT']);
    const short = `${h.home}/short.token`;
    writeFileSync(short, 'too-short\n', { mode: 0o600 });
    const bad = await h.qh(['auth', 'viewer', 'add', '--token-file', short]);
    expect([bad.exitCode, bad.result.code]).toEqual([2, 'SCHEMA_REQUIRED_FIELD_MISSING']);
    expect(dict(dict(bad.result.data)['detail'])['field']).toBe('viewer_token');
  });

  it('revoke 뒤에는 그 토큰의 다음 GET이 401 AUTH_INVALID이고, 등록 안 된 토큰 revoke는 exit 4 VIEWER_TOKEN_NOT_FOUND다', async () => {
    h = await makeExec();
    const file = `${h.home}/v2.token`;
    writeFileSync(file, `${NEW_VIEWER}\n`, { mode: 0o600 });
    await h.qhOk(['auth', 'viewer', 'add', '--token-file', file]);
    await h.qhOk(['auth', 'viewer', 'revoke', '--token-file', file]);
    const r = await h.get('/api/v1/accounts/SYN-ACCT-1/assets', NEW_VIEWER);
    expect(r.status).toBe(401);
    expect(dict(dict(r.body)['error'])['code']).toBe('AUTH_INVALID');
    const missing = await h.qh(['auth', 'viewer', 'revoke', '--token-file', file]);
    expect([missing.exitCode, missing.result.code]).toEqual([4, 'VIEWER_TOKEN_NOT_FOUND']);
    expect(readFileSync(file, 'utf8').trim()).toBe(NEW_VIEWER);
  });
});
