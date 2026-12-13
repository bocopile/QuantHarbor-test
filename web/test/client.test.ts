import { describe, expect, it } from 'vitest';
import { ApiError, SupersededError } from '../src/api/client';
import { assetsF01, envelope } from '../dev/fixtures';
import { FakeApi, deferred, errorEnvelope, jsonResponse, makeClient, ok } from './helpers';

const ASSETS_A = '/accounts/SYN-ACCT-1/assets';
const ASSETS_B = '/accounts/SYN-ACCT-2/assets';

describe('API 클라이언트: 봉투 해석', () => {
  it('정상 봉투는 서버가 준 as_of·state·data를 그대로 돌려준다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01(), { as_of: '2027-03-10T14:31:02Z', state: 'STALE' }));
    const res = await makeClient(api).get<{ account_id: string }>(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    expect(res.as_of).toBe('2027-03-10T14:31:02Z');
    expect(res.state).toBe('STALE');
    expect(res.data.account_id).toBe('SYN-ACCT-1');
  });

  it('봉투 필수 필드가 빠진 200 응답은 값을 쓰지 않고 protocol 오류로 거절한다', async () => {
    const broken: Record<string, unknown> = { ...envelope(assetsF01()) };
    delete broken.data_version;
    const api = new FakeApi().on(ASSETS_A, () => jsonResponse(200, broken));
    const err = await makeClient(api).get(ASSETS_A, { accountId: 'SYN-ACCT-1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).kind).toBe('protocol');
  });

  it('GET으로 Bearer 토큰만 보내고, 토큰이 없으면 서버를 부르지 않는다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    await makeClient(api).get(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    expect(api.calls).toEqual([{ path: ASSETS_A, method: 'GET', authorization: 'Bearer fake-qh-test-viewer-token-0123456789abcdef' }]);

    const noToken = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    const err = await makeClient(noToken, null).get(ASSETS_A).catch((e: unknown) => e);
    expect((err as ApiError).kind).toBe('token_missing');
    expect(noToken.calls).toHaveLength(0);
  });

  it('오류 봉투의 이유·다음 행동을 그대로 싣는다(403)', async () => {
    const api = new FakeApi().on(ASSETS_B, () => jsonResponse(403, errorEnvelope('ACCOUNT_FORBIDDEN', '토큰 범위 밖 계좌입니다.', 'OWNER에게 범위 추가를 요청하세요.')));
    const err = (await makeClient(api).get(ASSETS_B, { accountId: 'SYN-ACCT-2' }).catch((e: unknown) => e)) as ApiError;
    expect(err.kind).toBe('forbidden');
    expect(err.status).toBe(403);
    expect(err.reason).toBe('토큰 범위 밖 계좌입니다.');
    expect(err.nextAction).toBe('OWNER에게 범위 추가를 요청하세요.');
  });
});

describe('API 클라이언트: 역순 응답과 캐시', () => {
  it('같은 요청을 두 번 보내면 먼저 보낸 요청의 늦은 응답은 버려지고 나중 응답만 남는다', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const queue = [first, second];
    const api = new FakeApi().on(ASSETS_A, () => queue.shift()!.promise);
    const client = makeClient(api);

    const p1 = client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    const p2 = client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    second.resolve(ok(assetsF01(), { request_id: 'req-second' }));
    first.resolve(ok(assetsF01(), { request_id: 'req-first' }));

    expect((await p2).request_id).toBe('req-second');
    await expect(p1).rejects.toBeInstanceOf(SupersededError);
    expect(client.peek(ASSETS_A)?.request_id).toBe('req-second');
  });

  it('계좌를 바꾸면 이전 계좌의 캐시가 지워지고, 이전 계좌의 늦은 응답은 버려진다', async () => {
    const lateA = deferred<Response>();
    const api = new FakeApi().on(ASSETS_B, () => ok(assetsF01({ account_id: 'SYN-ACCT-2' })));
    api.on(ASSETS_A, () => ok(assetsF01()));
    const client = makeClient(api);

    await client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    expect(client.peek(ASSETS_A)).toBeDefined();

    api.on(ASSETS_A, () => lateA.promise);
    const pendingA = client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    client.setActiveAccount('SYN-ACCT-2');
    expect(client.peek(ASSETS_A)).toBeUndefined();

    lateA.resolve(ok(assetsF01()));
    await expect(pendingA).rejects.toBeInstanceOf(SupersededError);
    expect(client.peek(ASSETS_A)).toBeUndefined();
  });

  it('401을 받으면 모든 캐시를 지운다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    const client = makeClient(api);
    await client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' });
    expect(client.peek(ASSETS_A)).toBeDefined();

    api.on(ASSETS_A, () => jsonResponse(401, errorEnvelope('AUTH_INVALID', '회수된 토큰', null)));
    const err = (await client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' }).catch((e: unknown) => e)) as ApiError;
    expect(err.kind).toBe('unauthorized');
    expect(client.peek(ASSETS_A)).toBeUndefined();
  });

  it('403을 받으면 그 계좌의 캐시를 지운다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    const client = makeClient(api);
    await client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' });

    api.on(ASSETS_A, () => jsonResponse(403, errorEnvelope('ACCOUNT_FORBIDDEN', '권한 회수', null)));
    await client.get(ASSETS_A, { accountId: 'SYN-ACCT-1' }).catch(() => undefined);
    expect(client.peek(ASSETS_A)).toBeUndefined();
  });
});
