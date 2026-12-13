import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  ALL_ORDERS,
  META,
  ORDER_CANCELED,
  ORDER_CANCEL_PENDING,
  ORDER_FILLED,
  ORDER_PARTIAL,
  ORDER_RESERVED,
  ORDER_UNKNOWN,
  RECON_BLOCKED,
  RECON_READY,
  candidate,
  candidateDetail,
  order,
  orderDetail,
} from '../dev/fixtures';
import type { OrderSummary, Reconciliation, SessionStatus } from '../src/api/types';
import { FakeApi, deferred, errorEnvelope, jsonResponse, ok, renderApp } from './helpers';

const ORD_A = '/accounts/SYN-ACCT-1/orders';
const REC_A = '/accounts/SYN-ACCT-1/reconciliations';
const ORD_B = '/accounts/SYN-ACCT-2/orders';
const REC_B = '/accounts/SYN-ACCT-2/reconciliations';
const HASH = '#/orders?account=SYN-ACCT-1';

function serve(api: FakeApi, orders: OrderSummary[] = ALL_ORDERS, recons: Reconciliation[] = [RECON_BLOCKED, RECON_READY]): FakeApi {
  api.on(ORD_A, () => ok(orders, { state: orders.length === 0 ? 'EMPTY' : 'READY' }));
  api.on(REC_A, () => ok(recons, { state: recons.length === 0 ? 'EMPTY' : 'READY' }));
  for (const o of orders) api.on(`${ORD_A}/${o.intent_id}`, () => ok(orderDetail(o)));
  return api;
}

function withSession(api: FakeApi, status: SessionStatus): FakeApi {
  return api.on('/meta', () => ok({ ...META, session: { status, reason_code: status === 'STOPPED' ? 'UNKNOWN_ORDER' : null, changed_at: META.session.changed_at } }));
}

async function openList(api: FakeApi) {
  renderApp(api, HASH);
  await screen.findByRole('list', { name: /주문 \d+건/ });
}

function cardOf(intentId: string): HTMLElement {
  return screen.getByRole('article', { name: `주문 ${intentId}` });
}

function intentIds(): string[] {
  return screen
    .getAllByTestId('order')
    .map((li) => within(li).getByRole('heading', { level: 4 }).textContent ?? '');
}

/** 라벨(dt)에 딸린 값(dd) 글자 */
function valueOf(scope: HTMLElement, label: string): string {
  const dt = within(scope)
    .getAllByText(label, { selector: 'dt' })
    .at(0);
  return dt?.parentElement?.querySelector('dd')?.textContent ?? '';
}

async function openDetail(intentId: string): Promise<HTMLElement> {
  await userEvent.setup().click(screen.getByRole('button', { name: `상세 보기: ${intentId}` }));
  return screen.findByRole('group', { name: `주문 ${intentId} 상세` });
}

describe('AC-30 UNKNOWN 주문', () => {
  it('UNKNOWN 주문은 UNKNOWN과 "조회·대사 대기" 다음 행동을 보여 주고 성공·실패 문구는 쓰지 않는다', async () => {
    await openList(serve(new FakeApi()));
    const card = cardOf('INT-0003');
    expect(within(card).getAllByText('UNKNOWN').length).toBeGreaterThan(0);
    expect(within(card).getByText(/조회·대사 대기/)).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/성공|실패/);
    // 같은 화면에서 확정된 주문은 확정 문구를 쓴다 — 위 단언이 문구를 볼 수 있음을 보인다.
    expect(within(cardOf('INT-0006')).getByText('FILLED')).toBeInTheDocument();
    expect(within(cardOf('INT-0006')).queryByText(/조회·대사 대기/)).toBeNull();
  });

  it('UNKNOWN 주문 상세도 체결·미체결로 단정하지 않고 시도 오류와 확인 안 된 시각을 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const detail = await openDetail('INT-0003');
    expect(detail.textContent).not.toMatch(/성공|실패/);
    // 카드(상세를 감싼 article)가 다음 행동을 이미 보여 주므로 상세는 같은 문구를 되풀이하지 않는다.
    expect(within(cardOf('INT-0003')).getAllByText(/조회·대사 대기/)).toHaveLength(1);
    expect(within(detail).getByText('BROKER_TIMEOUT')).toBeInTheDocument();
    expect(within(detail).getByText('아직 확인되지 않음')).toBeInTheDocument();
    expect(within(detail).getByText(/체결 내역이 없습니다/)).toBeInTheDocument();
    expect(valueOf(detail, '체결량')).toBe('0');
  });
});

describe('AC-30 취소 요청과 취소 완료', () => {
  it('CANCEL_PENDING은 "취소 요청됨"으로, CANCELED는 "취소 완료"로 서로 다르게 나온다', async () => {
    await openList(serve(new FakeApi()));
    const pending = cardOf('INT-0004');
    const done = cardOf('INT-0005');
    expect(within(pending).getByText('CANCEL_PENDING')).toBeInTheDocument();
    expect(within(done).getByText('CANCELED')).toBeInTheDocument();
    expect(within(pending).getAllByText(/취소 요청됨/).length).toBeGreaterThan(0);
    expect(pending.textContent).not.toContain('취소 완료');
    expect(within(done).getAllByText(/취소 완료/).length).toBeGreaterThan(0);
    expect(done.textContent).not.toContain('취소 요청됨');
  });

  it('상세의 취소 요청은 REQUESTED면 "아직 확정되지 않았습니다", CONFIRMED면 "취소가 확정되었습니다"를 말한다', async () => {
    await openList(serve(new FakeApi()));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '상세 보기: INT-0004' }));
    const pendingDetail = await screen.findByRole('group', { name: '주문 INT-0004 상세' });
    expect(within(within(pendingDetail).getByTestId('cancel-item')).getByText(/아직 확정되지 않았습니다/)).toBeInTheDocument();
    expect(pendingDetail.textContent).not.toContain('취소가 확정되었습니다');

    await user.click(screen.getByRole('button', { name: '상세 보기: INT-0005' }));
    const doneDetail = await screen.findByRole('group', { name: '주문 INT-0005 상세' });
    const item = within(doneDetail).getByTestId('cancel-item');
    expect(within(item).getByText(/취소 완료 — 취소가 확정되었습니다/)).toBeInTheDocument();
    expect(within(item).getByText('2027-03-10T14:35:00Z')).toBeInTheDocument();
  });
});

describe('AC-30·AC-32 체결량·잔량·예약은 서버 문자열 그대로', () => {
  it('부분체결 주문의 주문 수량·체결량·잔량·예약이 API 문자열 그대로 나온다', async () => {
    await openList(serve(new FakeApi()));
    const card = cardOf('INT-0002');
    expect(within(card).getByText('PARTIALLY_FILLED')).toBeInTheDocument();
    expect(valueOf(card, '주문 수량')).toBe(ORDER_PARTIAL.quantity);
    expect(valueOf(card, '체결량')).toBe('2');
    expect(valueOf(card, '잔량')).toBe('1');
    expect(valueOf(card, '남은 예약')).toBe('100.40 USD');
  });

  it('서버가 준 수량이 서로 맞지 않아도 웹은 다시 계산하거나 자릿수를 바꾸지 않는다', async () => {
    const odd = order({ intent_id: 'INT-0099', quantity: '0.5000', filled_qty: '0.1250', leaves_qty: '9.10', reservation_remaining: '1234.500', currency: 'KRW', status: 'PARTIALLY_FILLED' });
    await openList(serve(new FakeApi(), [odd]));
    const card = cardOf('INT-0099');
    expect(valueOf(card, '주문 수량')).toBe('0.5000');
    expect(valueOf(card, '체결량')).toBe('0.1250');
    expect(valueOf(card, '잔량')).toBe('9.10');
    expect(valueOf(card, '남은 예약')).toBe('1234.500 KRW');
  });

  it('상세에서도 체결 수량·가격·비용·결제 예정을 서버 문자열 그대로 보여 준다', async () => {
    await openList(serve(new FakeApi()));
    const detail = await openDetail('INT-0002');
    const fill = within(detail).getByTestId('fill-item');
    expect(within(fill).getByText('FIL-0002-1')).toBeInTheDocument();
    expect(valueOf(fill, '체결 수량')).toBe('2');
    expect(valueOf(fill, '체결 가격')).toBe('100.250 USD');
    expect(valueOf(fill, '비용')).toBe('0.10 USD');
    expect(valueOf(fill, '결제 예정')).toBe('2027-03-11T14:30:00Z');
    expect(valueOf(detail, '남은 예약')).toBe('100.40 USD');
  });

  it('RESERVED 주문은 예약만 있고 체결·브로커 주문이 없음을 말한다', async () => {
    await openList(serve(new FakeApi()));
    const detail = await openDetail('INT-0001');
    expect(valueOf(detail, '남은 예약')).toBe('301.20 USD');
    expect(valueOf(detail, '체결량')).toBe('0');
    expect(within(detail).getByText(/브로커 주문이 아직 확인되지 않았습니다/)).toBeInTheDocument();
    const history = within(detail).getByRole('region', { name: '예약 이력' });
    expect(within(history).getByText('301.20 USD')).toBeInTheDocument();
  });
});

describe('AC-30 ID 사슬', () => {
  it('ID 사슬의 candidate_id를 누르면 후보 상세로 간다', async () => {
    const api = serve(new FakeApi(), [ORDER_RESERVED]);
    const cand = candidate();
    api.on('/accounts/SYN-ACCT-1/candidates', () => ok([cand]));
    api.on('/accounts/SYN-ACCT-1/rebalances', () => ok([], { state: 'EMPTY' }));
    api.on(`/accounts/SYN-ACCT-1/candidates/${cand.candidate_id}`, () => ok(candidateDetail(cand)));
    await openList(api);
    const detail = await openDetail('INT-0001');
    await userEvent.setup().click(within(detail).getByRole('link', { name: /후보 CAND-0001 상세로 이동/ }));
    expect(await screen.findByRole('group', { name: /CAND-0001 상세/ })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/candidates?account=SYN-ACCT-1&open=CAND-0001');
    expect(screen.queryByRole('list', { name: /주문 \d+건/ })).toBeNull();
  });

  it('체결·원장 사건·대사 ID를 누르면 같은 화면의 해당 항목으로 포커스가 옮겨 간다', async () => {
    await openList(serve(new FakeApi(), [ORDER_PARTIAL]));
    const detail = await openDetail('INT-0002');
    const user = userEvent.setup();
    const chain = within(detail).getByRole('region', { name: 'ID 연결' });
    await user.click(within(chain).getByRole('button', { name: '체결 FIL-0002-1 항목으로 이동' }));
    expect(document.activeElement).toBe(within(detail).getByTestId('fill-item'));
    await user.click(within(chain).getByRole('button', { name: '원장 사건 LED-0002-1 항목으로 이동' }));
    expect(document.activeElement?.textContent).toBe('LED-0002-1');
    // 대사는 계좌의 가장 최근 실행(run_at이 가장 늦은 RC-0002)으로 연결된다.
    await user.click(within(chain).getByRole('button', { name: '대사 RC-0002 항목으로 이동' }));
    expect(document.activeElement).toBe(screen.getByRole('article', { name: '대사 RC-0002' }));
  });

  it('사슬은 후보·승인·의도·시도·브로커 주문·체결·원장·대사 ID를 모두 보여 준다', async () => {
    await openList(serve(new FakeApi(), [ORDER_PARTIAL]));
    const detail = await openDetail('INT-0002');
    const chain = within(detail).getByRole('region', { name: 'ID 연결' });
    for (const id of ['CAND-0002', 'APR-0002', 'INT-0002', 'ATT-0002', 'BRK-0002', 'FIL-0002-1', 'LED-0002-1', 'LED-0002-2', 'RC-0002']) {
      expect(within(chain).getByText(id)).toBeInTheDocument();
    }
  });
});

describe('AC-30 대사 결과', () => {
  it('대사 이력을 최신순으로 보여 주고 MISMATCH·UNKNOWN 항목을 텍스트로 구분한다', async () => {
    await openList(serve(new FakeApi()));
    const cards = screen.getAllByTestId('recon-card');
    expect(cards.map((c) => within(c).getByRole('heading', { level: 4 }).textContent)).toEqual(['RC-0002', 'RC-0001']);
    const blocked = cards[0]!;
    expect(within(blocked).getByText('BLOCKED')).toBeInTheDocument();
    expect(within(blocked).getByText('가장 최근 대사')).toBeInTheDocument();
    expect(within(blocked).getAllByText('불일치').length).toBeGreaterThan(0);
    expect(within(blocked).getByText('702.00')).toBeInTheDocument();
    expect(within(blocked).getByText('703.00')).toBeInTheDocument();
    expect(within(blocked).getAllByText('확인되지 않음').length).toBeGreaterThan(0);
    expect(within(blocked).getByText(/INT-0003의 브로커 상태를 조회하지 못해/)).toBeInTheDocument();
    expect(within(cards[1]!).getByText('READY')).toBeInTheDocument();
  });

  it('대사 기록이 없으면 이유와 다음 행동(qh reconcile)을 말한다', async () => {
    await openList(serve(new FakeApi(), ALL_ORDERS, []));
    const box = screen.getByText('대사 기록 없음').closest('section')!;
    expect(within(box).getByText('이유')).toBeInTheDocument();
    expect(within(box).getByText(/qh reconcile/)).toBeInTheDocument();
  });

  it('대사 조회만 실패해도 주문 목록은 그대로 보이고 대사 오류를 알린다', async () => {
    const api = serve(new FakeApi());
    api.on(REC_A, () => jsonResponse(503, errorEnvelope('DB_UNAVAILABLE', 'DB에 연결할 수 없습니다.', '잠시 뒤 다시 시도하세요.')));
    await openList(api);
    expect(screen.getAllByTestId('order')).toHaveLength(6);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('대사 결과를 불러오지 못했습니다')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: '대사 다시 불러오기' })).toBeInTheDocument();
  });
});

describe('AC-30·AC-31 운영 세션 헤더', () => {
  it('운영 세션이 STOPPED이면 헤더에 STOPPED와 qh resume 안내가 나온다', async () => {
    await openList(withSession(serve(new FakeApi()), 'STOPPED'));
    const header = screen.getByRole('banner');
    await waitFor(() => expect(header.textContent).toContain('qh resume'));
    expect(within(header).getAllByText('STOPPED').length).toBeGreaterThan(0);
    expect(header.textContent).toContain('qh resume');
    expect(header.textContent).toContain('자동으로 재개되지 않습니다');
  });

  for (const status of ['RECONCILING', 'READY_TO_RESUME'] as const) {
    it(`운영 세션이 ${status}이면 헤더에 ${status}와 qh resume을 사람이 실행해야 한다는 안내가 나온다`, async () => {
      await openList(withSession(serve(new FakeApi()), status));
      const header = screen.getByRole('banner');
      expect(within(header).getAllByText(status).length).toBeGreaterThan(0);
      expect(header.textContent).toContain('qh resume');
    });
  }

  it('운영 세션이 ACTIVE이면 중지·재개 안내를 보이지 않는다', async () => {
    await openList(withSession(serve(new FakeApi()), 'ACTIVE'));
    const header = screen.getByRole('banner');
    expect(within(header).getAllByText('ACTIVE').length).toBeGreaterThan(0);
    expect(header.textContent).not.toContain('qh resume');
  });

  it('헤더는 SYNTHETIC 환경·계좌·기준 시점·화면 데이터 상태를 보여 주고 주문 화면 링크가 현재 화면임을 알린다', async () => {
    const api = serve(new FakeApi());
    api.on(ORD_A, () => ok(ALL_ORDERS, { as_of: '2027-03-10T14:37:09Z' }));
    await openList(api);
    const header = screen.getByRole('banner');
    await waitFor(() => expect(within(header).getByTestId('header-as-of')).toHaveTextContent('2027-03-10T14:37:09Z'));
    expect(within(header).getByText('SYNTHETIC')).toBeInTheDocument();
    expect(within(header).getByLabelText('계좌')).toHaveValue('SYN-ACCT-1');
    const nav = within(header).getByRole('navigation', { name: '화면 이동' });
    expect(within(nav).getByRole('link', { name: /주문·체결·대사/ })).toHaveAttribute('aria-current', 'page');
  });
});

describe('AC-31 목록 · 필터 · 빈·로딩·오류 상태', () => {
  it('목록은 최근 갱신순이고 상태 필터를 UNKNOWN으로 바꾸면 UNKNOWN 주문만 남는다', async () => {
    await openList(serve(new FakeApi()));
    expect(intentIds()).toEqual(['INT-0006', 'INT-0005', 'INT-0004', 'INT-0002', 'INT-0003', 'INT-0001']);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('상태 필터'), 'UNKNOWN');
    expect(intentIds()).toEqual([ORDER_UNKNOWN.intent_id]);
    await user.selectOptions(screen.getByLabelText('상태 필터'), 'REJECTED');
    const empty = await screen.findByText('REJECTED 상태의 주문이 없습니다');
    expect(within(empty.closest('section')!).getByText('다음 행동')).toBeInTheDocument();
    expect(screen.queryAllByTestId('order')).toHaveLength(0);
  });

  it('필터에 상태 10종이 모두 있고 각 상태에 뜻 설명이 붙는다', async () => {
    await openList(serve(new FakeApi()));
    const select = screen.getByLabelText('상태 필터');
    const values = within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(values).toEqual(['ALL', 'RESERVED', 'SUBMITTING', 'UNKNOWN', 'ACCEPTED', 'PARTIALLY_FILLED', 'FILLED', 'CANCEL_PENDING', 'CANCELED', 'REJECTED', 'NOT_RECEIVED']);
    expect(within(select).getByRole('option', { name: /CANCEL_PENDING — 취소 요청됨/ })).toBeInTheDocument();
  });

  it('주문이 없으면 "주문 없음"과 이유·다음 행동을 보여 주고 대사 결과는 그대로 보인다', async () => {
    renderApp(serve(new FakeApi(), [], [RECON_READY]), HASH);
    const title = await screen.findByText('주문 없음');
    const box = title.closest('section')!;
    expect(within(box).getByText('이유')).toBeInTheDocument();
    expect(within(box).getByText(/qh approve/)).toBeInTheDocument();
    expect(screen.queryAllByTestId('order')).toHaveLength(0);
    expect(screen.getAllByTestId('recon-card')).toHaveLength(1);
  });

  it('불러오는 동안 로딩 문구를 보이고, 끝나면 사라진다', async () => {
    const pending = deferred<Response>();
    const api = serve(new FakeApi());
    api.on(ORD_A, () => pending.promise);
    renderApp(api, HASH);
    const loading = await screen.findByText(/SYN-ACCT-1 주문을 불러오는 중입니다/);
    expect(loading.closest('section')).toHaveAttribute('aria-busy', 'true');
    await act(async () => pending.resolve(ok(ALL_ORDERS)));
    expect(await screen.findByRole('article', { name: '주문 INT-0001' })).toBeInTheDocument();
    expect(screen.queryByText(/주문을 불러오는 중입니다/)).toBeNull();
  });

  it('주문 조회가 503이면 오류 이유와 다음 행동·다시 시도를 보인다', async () => {
    const api = serve(new FakeApi());
    api.on(ORD_A, () => jsonResponse(503, errorEnvelope('DB_UNAVAILABLE', 'DB에 연결할 수 없습니다.', '잠시 뒤 다시 시도하세요.')));
    renderApp(api, HASH);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('DB에 연결할 수 없습니다.')).toBeInTheDocument();
    expect(within(alert).getByText('잠시 뒤 다시 시도하세요.')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: '다시 시도' })).toBeInTheDocument();
  });

  it('상세 조회가 404이면 그 상세에만 오류를 보이고 목록은 그대로 둔다', async () => {
    const api = serve(new FakeApi());
    api.on(`${ORD_A}/INT-0004`, () => jsonResponse(404, errorEnvelope('NOT_FOUND', '이 주문이 서버에 없습니다.', '목록을 새로 불러오세요.')));
    await openList(api);
    await userEvent.setup().click(screen.getByRole('button', { name: '상세 보기: INT-0004' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('이 주문이 서버에 없습니다.')).toBeInTheDocument();
    expect(screen.getAllByTestId('order')).toHaveLength(6);
  });

  it('상세 보기 버튼은 키보드로 조작되고 aria-expanded가 바뀐다', async () => {
    await openList(serve(new FakeApi(), [ORDER_FILLED]));
    const user = userEvent.setup();
    const button = screen.getByRole('button', { name: '상세 보기: INT-0006' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    button.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('group', { name: '주문 INT-0006 상세' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '상세 닫기: INT-0006' })).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('AC-32 계좌 전환과 역순 응답', () => {
  it('계좌를 바꾸면 이전 계좌의 주문이 사라지고, 늦게 도착한 이전 응답은 버려진다', async () => {
    const lateA = deferred<Response>();
    const api = serve(new FakeApi());
    api.on(ORD_A, () => lateA.promise);
    api.on(ORD_B, () => ok([], { state: 'EMPTY' }));
    api.on(REC_B, () => ok([], { state: 'EMPTY' }));
    renderApp(api, HASH);
    await screen.findByText(/SYN-ACCT-1 주문을 불러오는 중입니다/);

    await userEvent.setup().selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');
    expect(await screen.findByText('주문 없음')).toBeInTheDocument();

    await act(async () => lateA.resolve(ok(ALL_ORDERS)));
    expect(screen.getByText('주문 없음')).toBeInTheDocument();
    expect(screen.queryByText('INT-0003')).toBeNull();
    expect(screen.getByLabelText('계좌')).toHaveValue('SYN-ACCT-2');
  });

  it('계좌 1 → 2 → 1로 돌아와도 계좌 2 화면에 계좌 1의 주문이 비치지 않고 필터는 처음으로 돌아간다', async () => {
    const api = serve(new FakeApi());
    api.on(ORD_B, () => ok([order({ intent_id: 'INT-B-1', status: 'ACCEPTED' })]));
    api.on(REC_B, () => ok([], { state: 'EMPTY' }));
    await openList(api);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('상태 필터'), 'CANCELED');
    expect(intentIds()).toEqual([ORDER_CANCELED.intent_id]);
    await user.selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-2');
    expect(await screen.findByRole('article', { name: '주문 INT-B-1' })).toBeInTheDocument();
    expect(screen.queryByText('INT-0005')).toBeNull();
    expect(screen.getByLabelText('상태 필터')).toHaveValue('ALL');
    await user.selectOptions(screen.getByLabelText('계좌'), 'SYN-ACCT-1');
    await waitFor(() => expect(screen.getAllByTestId('order')).toHaveLength(6));
    expect(screen.queryByText('INT-B-1')).toBeNull();
  });

  it('이 화면은 조회(GET)만 하고 주문 쓰기 버튼이 없다', async () => {
    const api = serve(new FakeApi());
    await openList(api);
    await openDetail(ORDER_CANCEL_PENDING.intent_id);
    expect(api.calls.length).toBeGreaterThan(3);
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(screen.queryByRole('button', { name: /취소 요청|주문 제출|재시도 주문|승인|resume 실행/ })).toBeNull();
  });
});
