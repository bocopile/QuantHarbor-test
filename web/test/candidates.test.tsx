import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { CANDIDATE_CONSUMED, CANDIDATE_EXPIRED, BLOCK_REASON, candidate, candidateDetail, decisionBlocked, decisionNoTrade } from '../dev/fixtures';
import type { Candidate, RebalanceDecision } from '../src/api/types';
import { FakeApi, deferred, errorEnvelope, jsonResponse, ok, renderApp } from './helpers';

const CAND_A = '/accounts/SYN-ACCT-1/candidates';
const DEC_A = '/accounts/SYN-ACCT-1/rebalances';
const CAND_B = '/accounts/SYN-ACCT-2/candidates';
const DEC_B = '/accounts/SYN-ACCT-2/rebalances';
const HASH = '#/candidates?account=SYN-ACCT-1';

const PENDING = candidate();
const ALL: Candidate[] = [PENDING, CANDIDATE_EXPIRED, CANDIDATE_CONSUMED];
const DECISIONS: RebalanceDecision[] = [decisionNoTrade(), decisionBlocked()];

function serve(api: FakeApi, cands: Candidate[] = ALL, decisions: RebalanceDecision[] = DECISIONS): FakeApi {
  api.on(CAND_A, () => ok(cands, { state: cands.length === 0 ? 'EMPTY' : 'READY' }));
  api.on(DEC_A, () => ok(decisions, { state: decisions.length === 0 ? 'EMPTY' : 'READY' }));
  for (const c of cands) api.on(`${CAND_A}/${c.candidate_id}`, () => ok(candidateDetail(c)));
  return api;
}

async function openList(api: FakeApi) {
  renderApp(api, HASH);
  await screen.findByRole('list', { name: /후보·판단/ });
}

function entryOf(id: string): HTMLElement {
  return screen.getByRole('article', { name: new RegExp(`${id}$`) });
}

function titles(): string[] {
  return screen.getAllByRole('article').map((a) => within(a).getByRole('heading', { level: 4 }).textContent ?? '');
}

describe('UI-03 후보 목록: 결과와 이유', () => {
  it('BLOCKED 판단은 이유 문구·다음 행동·재시도 시점·이유 코드를 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const blocked = entryOf('DEC-0005');
    expect(within(blocked).getAllByText('BLOCKED').length).toBeGreaterThan(0);
    expect(within(blocked).getByText(BLOCK_REASON.message)).toBeInTheDocument();
    expect(within(blocked).getAllByText(BLOCK_REASON.next_action!).length).toBeGreaterThan(0);
    expect(within(blocked).getAllByText('2027-03-15T13:30:00Z').length).toBeGreaterThan(0);
    expect(within(blocked).getAllByText('INSUFFICIENT_AVAILABLE_CASH').length).toBeGreaterThan(0);
  });

  it('거래 없음(NONE) 판단은 NO_TRADE와 그 이유를 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const none = entryOf('DEC-0004');
    expect(within(none).getByText('NO_TRADE')).toBeInTheDocument();
    expect(within(none).getByText(/허용 폭 0\.050000을 넘지 않아/)).toBeInTheDocument();
    expect(within(none).getByText('조치가 필요 없습니다. 다음 분석 슬롯에 다시 판단합니다.')).toBeInTheDocument();
  });

  it('ACTIVE 후보는 CANDIDATE로, 수량·가격/비용 상한·통화·만료·정책 버전을 서버 문자열 그대로 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const c = entryOf('CAND-0001');
    expect(within(c).getByText('CANDIDATE')).toBeInTheDocument();
    expect(within(c).getByText('PENDING')).toBeInTheDocument();
    expect(within(c).getByText('SYN-US-A')).toBeInTheDocument();
    expect(within(c).getByText('BUY')).toBeInTheDocument();
    expect(within(c).getByText('1')).toBeInTheDocument();
    expect(within(c).getByText('100.50 USD')).toBeInTheDocument();
    expect(within(c).getByText('0.20 USD')).toBeInTheDocument();
    expect(within(c).getByText('2027-03-10T14:45:00Z')).toBeInTheDocument();
    expect(within(c).getByText('POL-0001')).toBeInTheDocument();
  });

  it('만료된 후보는 만료 시각과 EXPIRED 상태를 텍스트로 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const c = entryOf('CAND-0002');
    expect(within(c).getAllByText('EXPIRED').length).toBeGreaterThan(0);
    expect(within(c).getByText('2027-03-10T13:45:00Z')).toBeInTheDocument();
    expect(within(c).getByText('유효 시간이 지났습니다')).toBeInTheDocument();
    expect(within(c).queryByText('CANDIDATE')).toBeNull();
  });

  it('소비된 후보는 CONSUMED 상태를 텍스트로 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const c = entryOf('CAND-0003');
    expect(within(c).getAllByText('CONSUMED').length).toBeGreaterThan(0);
    expect(within(c).getByText('SELL')).toBeInTheDocument();
  });
});

describe('UI-03 승인 버튼 없음 · CLI 안내', () => {
  it('목록과 펼친 상세 어디에도 승인·거절·철회 버튼이 없고 보호 CLI 안내가 있다', async () => {
    await openList(serve(new FakeApi()));
    const user = userEvent.setup();
    // 버튼을 볼 수 있음을 먼저 보인다: 상세를 여는 버튼은 있다.
    await user.click(screen.getByRole('button', { name: /상세 보기: CAND-0001/ }));
    await screen.findByRole('group', { name: /CAND-0001 상세/ });
    await user.click(screen.getByRole('button', { name: /상세 보기: CAND-0003/ }));
    await screen.findByRole('group', { name: /CAND-0003 상세/ });

    const names = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent ?? '');
    expect(names.length).toBeGreaterThan(2);
    for (const name of names) expect(name).not.toMatch(/승인|거절|철회|approve|deny|revoke|reject/i);
    expect(screen.queryByRole('button', { name: /승인|거절|철회|approve|deny|revoke/i })).toBeNull();
    expect(screen.getAllByText(/승인은 보호 CLI\(qh approve\)에서만/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/qh approve/).length).toBeGreaterThan(0);
  });
});

describe('UI-03 상세: 승인 이력', () => {
  it('상세에서 버전·hash·근거·승인 이력·주문 의도·서버가 준 CLI 명령을 그대로 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    await userEvent.setup().click(screen.getByRole('button', { name: /상세 보기: CAND-0003/ }));
    const detail = await screen.findByRole('group', { name: /CAND-0003 상세/ });

    expect(within(detail).getByText('sha256:aaaa1111policyhash')).toBeInTheDocument();
    expect(within(detail).getByText('sha256:cccc3333contenthash')).toBeInTheDocument();
    expect(within(detail).getByText('101.00 USD')).toBeInTheDocument();
    expect(within(detail).getByText('0.062000')).toBeInTheDocument();
    expect(within(detail).getByText('INT-0003')).toBeInTheDocument();
    const history = within(detail).getByRole('region', { name: '승인 이력' });
    const item = within(history).getByTestId('approval-item');
    expect(within(item).getByText('APR-0003')).toBeInTheDocument();
    expect(within(item).getByText('CONSUMED')).toBeInTheDocument();
    expect(within(item).getByText('PR-OWNER-1')).toBeInTheDocument();
    const expectedHint = candidateDetail(CANDIDATE_CONSUMED).cli_hint;
    expect(within(detail).getByText(expectedHint)).toBeInTheDocument();
    expect(within(detail).getByText(/DISABLED/)).toBeInTheDocument();
  });

  it('결정이 없는 PENDING 후보는 승인 이력이 비어 있는 이유를 말한다', async () => {
    await openList(serve(new FakeApi()));
    await userEvent.setup().click(screen.getByRole('button', { name: /상세 보기: CAND-0001/ }));
    const detail = await screen.findByRole('group', { name: /CAND-0001 상세/ });
    const history = within(detail).getByRole('region', { name: '승인 이력' });
    expect(within(history).getByText(/승인 이력이 없습니다/)).toHaveTextContent('PENDING');
    expect(within(history).queryByTestId('approval-item')).toBeNull();
  });

  it('상세 요청이 실패하면 이유와 다음 행동을 보이고 목록은 그대로 둔다', async () => {
    const api = serve(new FakeApi());
    api.on(`${CAND_A}/CAND-0001`, () => jsonResponse(404, errorEnvelope('NOT_FOUND', '이 후보가 서버에 없습니다.', '목록을 새로 불러오세요.')));
    await openList(api);
    await userEvent.setup().click(screen.getByRole('button', { name: /상세 보기: CAND-0001/ }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('이 후보가 서버에 없습니다.')).toBeInTheDocument();
    expect(within(alert).getByText('목록을 새로 불러오세요.')).toBeInTheDocument();
    expect(screen.getByRole('article', { name: /CAND-0002$/ })).toBeInTheDocument();
  });
});

describe('UI-03 필터와 정렬', () => {
  it('상태 필터를 BLOCKED로 바꾸면 BLOCKED 항목만 남는다', async () => {
    await openList(serve(new FakeApi()));
    expect(titles()).toHaveLength(5);
    await userEvent.setup().selectOptions(screen.getByLabelText('상태 필터'), 'BLOCKED');
    expect(titles()).toEqual(['DEC-0005']);
    expect(screen.queryByText('CAND-0001')).toBeNull();
    expect(screen.queryByText('DEC-0004')).toBeNull();
  });

  it('상태 필터를 EXPIRED로 바꾸면 만료 후보만 남고, 해당 항목이 없는 상태는 이유와 다음 행동을 말한다', async () => {
    await openList(serve(new FakeApi()));
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('상태 필터'), 'EXPIRED');
    expect(titles()).toEqual(['CAND-0002']);
    await user.selectOptions(screen.getByLabelText('상태 필터'), 'DENIED');
    const empty = await screen.findByText('DENIED 상태의 항목이 없습니다');
    const box = empty.closest('section')!;
    expect(within(box).getByText('이유')).toBeInTheDocument();
    expect(within(box).getByText('다음 행동')).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);
  });

  it('정렬: 최신순 · 오래된순 · 만료 빠른순(만료 없는 판단은 맨 뒤)', async () => {
    await openList(serve(new FakeApi()));
    const user = userEvent.setup();
    expect(titles()).toEqual(['CAND-0001', 'DEC-0004', 'DEC-0005', 'CAND-0002', 'CAND-0003']);
    await user.selectOptions(screen.getByLabelText('정렬'), 'oldest');
    expect(titles()).toEqual(['CAND-0003', 'CAND-0002', 'DEC-0005', 'DEC-0004', 'CAND-0001']);
    await user.selectOptions(screen.getByLabelText('정렬'), 'expiry');
    expect(titles().slice(0, 3)).toEqual(['CAND-0003', 'CAND-0002', 'CAND-0001']);
  });
});

describe('UI-03 빈·로딩·오류 상태', () => {
  it('빈 목록이면 "후보 없음"과 이유·다음 행동을 보여 준다', async () => {
    renderApp(serve(new FakeApi(), [], []), HASH);
    const title = await screen.findByText('후보 없음');
    const box = title.closest('section')!;
    expect(within(box).getByText('이유')).toBeInTheDocument();
    expect(within(box).getByText('다음 행동')).toBeInTheDocument();
    expect(screen.queryAllByRole('article')).toHaveLength(0);
  });

  it('불러오는 동안 로딩 문구와 이유·다음 행동을 보이고, 끝나면 사라진다', async () => {
    const pending = deferred<Response>();
    const api = serve(new FakeApi());
    api.on(CAND_A, () => pending.promise);
    renderApp(api, HASH);
    const loading = await screen.findByText(/SYN-ACCT-1 후보를 불러오는 중입니다/);
    expect(loading.closest('section')).toHaveAttribute('aria-busy', 'true');
    await act(async () => pending.resolve(ok(ALL)));
    expect(await screen.findByRole('article', { name: /CAND-0001$/ })).toBeInTheDocument();
    expect(screen.queryByText(/후보를 불러오는 중입니다/)).toBeNull();
  });

  it('후보 조회가 503이면 오류 이유와 다음 행동·다시 시도를 보인다', async () => {
    const api = serve(new FakeApi());
    api.on(CAND_A, () => jsonResponse(503, errorEnvelope('DB_UNAVAILABLE', 'DB에 연결할 수 없습니다.', '잠시 뒤 다시 시도하세요.')));
    renderApp(api, HASH);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('DB에 연결할 수 없습니다.')).toBeInTheDocument();
    expect(within(alert).getByText('잠시 뒤 다시 시도하세요.')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
  });

  it('판단 조회만 실패하면 후보는 보이고 NO_TRADE·BLOCKED가 빠졌음을 알린다', async () => {
    const api = serve(new FakeApi());
    api.on(DEC_A, () => jsonResponse(503, errorEnvelope('DB_UNAVAILABLE', 'DB에 연결할 수 없습니다.', '잠시 뒤 다시 시도하세요.')));
    renderApp(api, HASH);
    expect(await screen.findByRole('article', { name: /CAND-0001$/ })).toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('NO_TRADE·BLOCKED 항목은 빠져 있습니다');
    expect(screen.queryByRole('article', { name: /DEC-0005$/ })).toBeNull();
  });
});

describe('AC-32 계좌 전환과 역순 응답', () => {
  it('계좌를 바꾸면 이전 계좌의 후보가 사라지고, 늦게 도착한 이전 응답은 버려진다', async () => {
    const lateA = deferred<Response>();
    const api = serve(new FakeApi());
    api.on(CAND_A, () => lateA.promise);
    api.on(CAND_B, () => ok([], { state: 'EMPTY' }));
    api.on(DEC_B, () => ok([], { state: 'EMPTY' }));
    renderApp(api, HASH);
    await screen.findByText(/SYN-ACCT-1 후보를 불러오는 중입니다/);

    await userEvent.setup().selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');
    expect(await screen.findByText('후보 없음')).toBeInTheDocument();

    await act(async () => lateA.resolve(ok(ALL)));
    expect(screen.getByText('후보 없음')).toBeInTheDocument();
    expect(screen.queryByText('CAND-0001')).toBeNull();
    expect(screen.getByLabelText('계좌')).toHaveValue('SYN-ACCT-2');
  });

  it('계좌 1 → 2 → 1로 돌아와도 계좌 2의 화면에 계좌 1의 후보가 비치지 않고 필터는 처음으로 돌아간다', async () => {
    const api = serve(new FakeApi());
    api.on(CAND_B, () => ok([candidate({ candidate_id: 'CAND-B-1', account_id: 'SYN-ACCT-2' })]));
    api.on(DEC_B, () => ok([], { state: 'EMPTY' }));
    await openList(api);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('상태 필터'), 'EXPIRED');
    await user.selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');
    expect(await screen.findByRole('article', { name: /CAND-B-1$/ })).toBeInTheDocument();
    expect(screen.queryByText('CAND-0002')).toBeNull();
    expect(screen.getByLabelText('상태 필터')).toHaveValue('ALL');
    await user.selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-1');
    await waitFor(() => expect(titles()).toHaveLength(5));
    expect(screen.queryByText('CAND-B-1')).toBeNull();
  });
});

describe('UI-08 공통 헤더(후보 화면)', () => {
  it('SYNTHETIC·계좌·기준 시점·현재 상태를 보여 주고 화면 이동 링크로 후보 화면에 있음을 알린다', async () => {
    const api = serve(new FakeApi());
    api.on(CAND_A, () => ok(ALL, { as_of: '2027-03-10T14:31:02Z' }));
    await openList(api);
    const header = screen.getByRole('banner');
    await waitFor(() => expect(within(header).getByTestId('header-as-of')).toHaveTextContent('2027-03-10T14:31:02Z'));
    expect(within(header).getByText('SYNTHETIC')).toBeInTheDocument();
    expect(within(header).getByLabelText('계좌')).toHaveValue('SYN-ACCT-1');
    const nav = within(header).getByRole('navigation', { name: '화면 이동' });
    expect(within(nav).getByRole('link', { name: /후보·승인/ })).toHaveAttribute('aria-current', 'page');
  });
});
