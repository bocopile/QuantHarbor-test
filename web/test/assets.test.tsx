import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { QUOTE_STALE_REASON, SETTLEMENT_PENDING_REASON, assetsAcct2, assetsF01 } from '../dev/fixtures';
import { StatusBadge } from '../src/components/StatusBadge';
import { FakeApi, deferred, errorEnvelope, jsonResponse, ok, renderApp } from './helpers';

const ASSETS_A = '/accounts/SYN-ACCT-1/assets';
const ASSETS_B = '/accounts/SYN-ACCT-2/assets';

/** 카드(article) 안에서 라벨(dt) 옆의 값(dd) 글자를 읽는다. */
function valueOf(card: HTMLElement, label: string): string {
  const dt = within(card).getByText(label);
  const dd = dt.parentElement?.querySelector('dd');
  if (!dd) throw new Error(`${label} 옆에 값이 없습니다`);
  return dd.textContent ?? '';
}

describe('UI-01 자산 화면: 서버 문자열 그대로', () => {
  it('금액·수량 문자열을 숫자로 바꾸지 않고 그대로 보여 준다', async () => {
    const assets = assetsF01({
      cash: [{ currency: 'USD', settled_cash: '597.00', reserved: '0.10', cash_floor: '100.00', available: '1234567.890', unsettled_proceeds: '0.00', next_settlement_at: null }],
      positions: [
        {
          instrument_id: 'SYN-US-A',
          currency: 'USD',
          quantity: '3',
          reserved_quantity: '1',
          cost_basis: { state: 'READY', amount: '298.00', currency: 'USD' },
          price: { state: 'READY', price: '100.50', as_of: '2027-03-10T14:30:00Z', source_id: 'SYN-QUOTE-1' },
          market_value: { state: 'READY', amount: '301.50', currency: 'USD' },
          unrealized_pnl: { state: 'READY', amount: '3.50', currency: 'USD' },
        },
      ],
    });
    const api = new FakeApi().on(ASSETS_A, () => ok(assets));
    renderApp(api);

    const cash = await screen.findByRole('article', { name: 'USD 현금' });
    expect(valueOf(cash, '원장 현금(결제 완료)')).toBe('597.00 USD');
    expect(valueOf(cash, '예약')).toBe('0.10 USD');
    expect(valueOf(cash, '현금 하한')).toBe('100.00 USD');
    expect(valueOf(cash, '가용금')).toBe('1234567.890 USD');

    const pos = screen.getByRole('article', { name: '보유 SYN-US-A' });
    expect(valueOf(pos, '보유 수량')).toBe('3');
    expect(valueOf(pos, '원가')).toBe('298.00 USD');
    expect(valueOf(pos, '평가액')).toBe('301.50 USD');
    expect(valueOf(pos, '평가 손익')).toBe('3.50 USD');
    expect(valueOf(pos, '현재가')).toContain('100.50 USD');
  });

  it('통화별 현금·보유·대사 상태·차단 이유를 계좌 값 그대로 보여 준다', async () => {
    const assets = assetsF01({
      reconciliation: { state: 'BLOCKED', recon_id: 'RC-0002', run_at: '2027-03-10T14:25:00Z' },
      blocking_reasons: [SETTLEMENT_PENDING_REASON],
    });
    const api = new FakeApi().on(ASSETS_A, () => ok(assets, { state: 'BLOCKED' }));
    renderApp(api);

    const recon = await screen.findByRole('region', { name: '대사 상태' });
    expect(within(recon).getByText('BLOCKED')).toBeInTheDocument();
    expect(within(recon).getByText('RC-0002')).toBeInTheDocument();
    const blocking = screen.getByRole('region', { name: '신규 제출 차단 이유' });
    expect(within(blocking).getByText(SETTLEMENT_PENDING_REASON.message)).toBeInTheDocument();
    expect(within(blocking).getByText(SETTLEMENT_PENDING_REASON.next_action!)).toBeInTheDocument();
    expect(within(blocking).getByText('2027-03-15T13:30:00Z')).toBeInTheDocument();
    expect(within(blocking).getByText('SETTLEMENT_PROCEEDS_PENDING')).toBeInTheDocument();
  });

  it('현금 하한·가용금이 null이면 0이 아니라 UNKNOWN으로 보여 준다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    renderApp(api);
    const krw = await screen.findByRole('article', { name: 'KRW 현금' });
    expect(valueOf(krw, '현금 하한')).toContain('UNKNOWN');
    expect(valueOf(krw, '가용금')).toBe('UNKNOWN');
    expect(valueOf(krw, '원장 현금(결제 완료)')).toBe('1000000 KRW');
  });
});

describe('UI-01 자산 화면: 통합 순자산(FX)', () => {
  it('FX가 없으면 통합 순자산 자리에 UNKNOWN — 검증된 환율 없음을 보여 준다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    renderApp(api);
    const net = await screen.findByRole('region', { name: '통합 순자산' });
    expect(within(net).getByText('UNKNOWN — 검증된 환율 없음')).toBeInTheDocument();
  });

  it('검증된 FX가 있으면 서버 금액을 그대로 보여 주고 UNKNOWN 문구는 없다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01({ combined_net_worth: { state: 'READY', amount: '2001000', currency: 'KRW' } })));
    renderApp(api);
    const net = await screen.findByRole('region', { name: '통합 순자산' });
    expect(within(net).getByText('2001000')).toBeInTheDocument();
    expect(within(net).queryByText(/UNKNOWN/)).toBeNull();
  });
});

describe('UI-01 자산 화면: 상태별 표시', () => {
  it('응답 전에는 로딩 상태와 이유·다음 행동을 보여 주고, 도착하면 값으로 바뀐다', async () => {
    const pending = deferred<Response>();
    const api = new FakeApi().on(ASSETS_A, () => pending.promise);
    renderApp(api);
    const loading = await screen.findByText(/SYN-ACCT-1 자산을 불러오는 중입니다/);
    const box = loading.closest('section');
    expect(box).toHaveAttribute('aria-busy', 'true');
    expect(within(box!).getByText('다음 행동')).toBeInTheDocument();
    expect(screen.queryByText('702.00')).toBeNull();

    await act(async () => pending.resolve(ok(assetsF01())));
    expect(await screen.findByText('702.00')).toBeInTheDocument();
    expect(screen.queryByText(/자산을 불러오는 중입니다/)).toBeNull();
  });

  it('빈 목록이면 이유와 다음 행동을 보여 준다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01({ cash: [], positions: [], sleeves: [] }), { state: 'EMPTY' }));
    renderApp(api);
    const cashRegion = await screen.findByRole('region', { name: '통화별 현금' });
    expect(within(cashRegion).getByText('현금 잔액이 없습니다')).toBeInTheDocument();
    const posRegion = screen.getByRole('region', { name: '보유 종목' });
    expect(within(posRegion).getByText('보유 종목이 없습니다')).toBeInTheDocument();
    expect(within(posRegion).getByText('이유')).toBeInTheDocument();
    expect(within(posRegion).getByText('다음 행동')).toBeInTheDocument();
  });

  it('STALE이면 오래된 값임을 텍스트로 알리고 서버의 이유·다음 행동·재시도 시점(없음)을 보여 준다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01(), { state: 'STALE', reasons: [QUOTE_STALE_REASON] }));
    renderApp(api);
    const stale = await screen.findByText('이 화면의 값이 오래되었을 수 있습니다');
    const box = stale.closest('section')!;
    expect(box).toHaveTextContent('STALE');
    expect(within(box).getByText(QUOTE_STALE_REASON.message)).toBeInTheDocument();
    expect(within(box).getByText(QUOTE_STALE_REASON.next_action!)).toBeInTheDocument();
    expect(within(box).getByText('재시도 가능 시점').nextElementSibling).toHaveTextContent('없음');
  });

  it('403이면 권한 없음 이유와 다음 행동을 보이고 이전 계좌의 데이터는 지운다', async () => {
    const api = new FakeApi()
      .on(ASSETS_A, () => ok(assetsF01()))
      .on(ASSETS_B, () => jsonResponse(403, errorEnvelope('ACCOUNT_FORBIDDEN', '이 토큰의 열람 범위에 계좌가 없습니다.', 'OWNER에게 열람 범위 추가를 요청하세요.')));
    renderApp(api);
    expect(await screen.findByText('702.00')).toBeInTheDocument();

    await userEvent.setup().selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('권한');
    expect(within(alert).getByText('이 토큰의 열람 범위에 계좌가 없습니다.')).toBeInTheDocument();
    expect(within(alert).getByText('OWNER에게 열람 범위 추가를 요청하세요.')).toBeInTheDocument();
    expect(within(alert).getByText('다음 행동')).toBeInTheDocument();
    expect(screen.queryByText('702.00')).toBeNull();
    expect(screen.queryByRole('button', { name: '다시 시도' })).toBeNull();
  });

  it('401이면 토큰 미등록을 알리고 어떤 데이터도 남기지 않는다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => jsonResponse(401, errorEnvelope('AUTH_INVALID', '등록되지 않은 토큰', null)));
    renderApp(api);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('토큰이 등록되지 않았거나 회수되었습니다');
    expect(within(alert).getByText('다음 행동')).toBeInTheDocument();
    expect(screen.queryByText('702.00')).toBeNull();
  });

  it('서버에 닿지 않으면 오류와 다시 시도 버튼을 보이고, 누르면 다시 읽어 값을 보여 준다', async () => {
    let attempts = 0;
    const api = new FakeApi().on(ASSETS_A, () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('network down');
      return ok(assetsF01());
    });
    renderApp(api);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('서버에 연결할 수 없습니다');
    await userEvent.setup().click(within(alert).getByRole('button', { name: '다시 시도' }));
    expect(await screen.findByText('702.00')).toBeInTheDocument();
    expect(api.count(ASSETS_A)).toBe(2);
  });

  it('계약과 다른 모양의 응답은 값을 보이지 않고 해석 불가 오류를 보인다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => jsonResponse(200, { hello: 'world' }));
    renderApp(api);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('서버 응답을 해석할 수 없습니다');
  });
});

describe('AC-32 역순 응답과 계좌 전환', () => {
  it('먼저 보낸 요청(계좌 1)의 응답이 나중에 도착해도 화면 값은 바뀌지 않는다', async () => {
    const lateA = deferred<Response>();
    const api = new FakeApi().on(ASSETS_A, () => lateA.promise).on(ASSETS_B, () => ok(assetsAcct2()));
    renderApp(api);
    await screen.findByText(/SYN-ACCT-1 자산을 불러오는 중입니다/);

    await userEvent.setup().selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');
    expect(await screen.findByText('1000.00')).toBeInTheDocument();

    await act(async () => lateA.resolve(ok(assetsF01())));
    expect(screen.getByText('1000.00')).toBeInTheDocument();
    expect(screen.queryByText('702.00')).toBeNull();
    expect(screen.queryByText('SYN-US-A')).toBeNull();
    expect(screen.getByLabelText('계좌')).toHaveValue('SYN-ACCT-2');
  });

  it('계좌를 바꾸면 이전 계좌 값이 사라지고 로딩 상태가 나온다', async () => {
    const pendingB = deferred<Response>();
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01())).on(ASSETS_B, () => pendingB.promise);
    renderApp(api);
    expect(await screen.findByText('702.00')).toBeInTheDocument();

    await userEvent.setup().selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');

    expect(await screen.findByText(/SYN-ACCT-2 자산을 불러오는 중입니다/)).toBeInTheDocument();
    expect(screen.queryByText('702.00')).toBeNull();
    expect(screen.queryByText('SYN-US-A')).toBeNull();
  });

  it('계좌 1로 돌아가면 지운 캐시를 쓰지 않고 다시 읽는다(로딩부터 시작)', async () => {
    const reload = deferred<Response>();
    let aCalls = 0;
    const api = new FakeApi()
      .on(ASSETS_A, () => {
        aCalls += 1;
        return aCalls === 1 ? ok(assetsF01()) : reload.promise;
      })
      .on(ASSETS_B, () => ok(assetsAcct2()));
    renderApp(api);
    expect(await screen.findByText('702.00')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');
    expect(await screen.findByText('1000.00')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-1');

    expect(await screen.findByText(/SYN-ACCT-1 자산을 불러오는 중입니다/)).toBeInTheDocument();
    expect(screen.queryByText('702.00')).toBeNull();
    expect(api.count(ASSETS_A)).toBe(2);
    await act(async () => reload.resolve(ok(assetsF01())));
    expect(await screen.findByText('702.00')).toBeInTheDocument();
  });
});

describe('UI-08 공통 헤더', () => {
  it('SYNTHETIC 환경·계좌·기준 시점·현재 상태를 서버 값으로 보여 준다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01(), { as_of: '2027-03-10T14:31:02Z', state: 'READY' }));
    renderApp(api);
    const header = await screen.findByRole('banner');
    await waitFor(() => expect(within(header).getByTestId('header-as-of')).toHaveTextContent('2027-03-10T14:31:02Z'));
    expect(within(header).getByText('SYNTHETIC')).toBeInTheDocument();
    expect(within(header).getByLabelText('계좌')).toHaveValue('SYN-ACCT-1');
    expect(within(header).getByText('ACTIVE').closest('[data-state]')).toHaveAttribute('data-state', 'ACTIVE');
    expect(within(header).getByText('READY').closest('[data-state]')).toHaveAttribute('data-state', 'READY');
  });

  it('상태 배지는 색뿐 아니라 상태값과 한국어 설명 텍스트를 함께 가진다', () => {
    render(<StatusBadge value="BLOCKED" />);
    const badge = screen.getByText('BLOCKED').closest('[data-state]')!;
    expect(badge).toHaveTextContent('BLOCKED');
    expect(badge).toHaveTextContent('차단');
  });

  it('Tab 키만으로 헤더의 계좌 선택과 화면 이동 링크에 닿는다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    renderApp(api);
    await screen.findByText('702.00');
    const user = userEvent.setup();
    const seen: Element[] = [];
    for (let i = 0; i < 8; i += 1) {
      await user.tab();
      if (document.activeElement) seen.push(document.activeElement);
    }
    const select = screen.getByLabelText('계좌');
    const navLinks = within(screen.getByRole('navigation', { name: '화면 이동' })).getAllByRole('link');
    expect(seen).toContain(select);
    for (const link of navLinks) expect(seen).toContain(link);
  });

  it('내비게이션 링크를 눌러 화면을 옮기면 현재 화면이 aria-current로 표시된다', async () => {
    const api = new FakeApi().on(ASSETS_A, () => ok(assetsF01()));
    renderApp(api);
    await screen.findByText('702.00');
    const nav = screen.getByRole('navigation', { name: '화면 이동' });
    expect(within(nav).getByRole('link', { name: /자산·현금/ })).toHaveAttribute('aria-current', 'page');

    await userEvent.setup().click(within(nav).getByRole('link', { name: /후보·승인/ }));
    expect(await screen.findByRole('heading', { name: /후보·승인 이력/ })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /후보·승인/ })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: /자산·현금/ })).not.toHaveAttribute('aria-current');
  });

  it('토큰이 없으면 서버를 부르지 않고 토큰 설정 방법을 안내한다', async () => {
    const api = new FakeApi();
    renderApp(api, '#/assets?account=SYN-ACCT-1', null);
    const alerts = await screen.findAllByRole('alert');
    expect(alerts[0]).toHaveTextContent('접근 토큰이 설정되지 않았습니다');
    expect(api.calls).toHaveLength(0);
  });

  it('계좌 목록을 못 읽으면 헤더가 이유와 다음 행동을 알리고 자산 화면은 계좌를 고르라고 안내한다', async () => {
    const api = new FakeApi().on('/accounts', () => jsonResponse(503, errorEnvelope('DB_UNAVAILABLE', 'DB 연결 불가', '잠시 뒤 다시 시도하세요.')));
    renderApp(api, '#/assets');
    const note = await screen.findByText(/계좌 목록을 불러오지 못했습니다/);
    expect(note).toHaveTextContent('DB 연결 불가');
    expect(note).toHaveTextContent('잠시 뒤 다시 시도하세요.');
    expect(await screen.findByText('표시할 계좌가 없습니다')).toBeInTheDocument();
  });
});
