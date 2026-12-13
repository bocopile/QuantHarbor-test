// 주문 상태 머신(FR-19, CORE-03, AC-24, ADR-15). 정의되지 않은 전이는 INVALID_TRANSITION이다.
// 체결은 누적 체결량으로 단조 진행하므로 순서가 뒤바뀐 통보도 같은 결과가 된다. 이미 확정된 사실(체결·종결)은 지우지 않는다.

export type OrderStatus =
  | 'RESERVED'
  | 'SUBMITTING'
  | 'UNKNOWN'
  | 'ACCEPTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCEL_PENDING'
  | 'CANCELED'
  | 'REJECTED'
  | 'NOT_RECEIVED';

export const ORDER_STATUSES: readonly OrderStatus[] = [
  'RESERVED', 'SUBMITTING', 'UNKNOWN', 'ACCEPTED', 'PARTIALLY_FILLED', 'FILLED', 'CANCEL_PENDING', 'CANCELED', 'REJECTED', 'NOT_RECEIVED',
];

export const ORDER_TERMINAL: readonly OrderStatus[] = ['FILLED', 'CANCELED', 'REJECTED', 'NOT_RECEIVED'];

/** 허용 전이표. UNKNOWN에서 SUBMITTING으로 가는 길(재제출)은 없다 — 조회로만 풀린다. */
const NEXT: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  RESERVED: ['SUBMITTING', 'REJECTED'],
  SUBMITTING: ['ACCEPTED', 'REJECTED', 'UNKNOWN'],
  UNKNOWN: ['ACCEPTED', 'PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'NOT_RECEIVED', 'CANCELED'],
  ACCEPTED: ['PARTIALLY_FILLED', 'FILLED', 'CANCEL_PENDING', 'CANCELED', 'REJECTED'],
  PARTIALLY_FILLED: ['PARTIALLY_FILLED', 'FILLED', 'CANCEL_PENDING', 'CANCELED'],
  // 취소 요청 중에도 늦은 체결은 적법하다. 브로커가 취소를 거절하면 이전 상태로 돌아간다.
  CANCEL_PENDING: ['CANCEL_PENDING', 'CANCELED', 'FILLED', 'ACCEPTED', 'PARTIALLY_FILLED'],
  FILLED: [],
  CANCELED: [],
  REJECTED: [],
  NOT_RECEIVED: [],
};

export type TransitionCheck = { readonly ok: true } | { readonly ok: false; readonly code: 'INVALID_TRANSITION'; readonly from: OrderStatus; readonly to: OrderStatus };

export function checkOrderTransition(from: OrderStatus, to: OrderStatus): TransitionCheck {
  return NEXT[from].includes(to) ? { ok: true } : { ok: false, code: 'INVALID_TRANSITION', from, to };
}

/** 체결이 반영될 때 주문이 되는 상태. 누적량이 수량에 닿으면 FILLED, 취소 요청 중이면 CANCEL_PENDING을 유지한다. */
export function statusAfterFill(current: OrderStatus, cumFilled: bigint, quantity: bigint): OrderStatus {
  if (cumFilled >= quantity) return 'FILLED';
  if (current === 'CANCEL_PENDING') return 'CANCEL_PENDING';
  return cumFilled > 0n ? 'PARTIALLY_FILLED' : current;
}

/** 새 제출이 가능한 주문 상태는 RESERVED뿐이다. 그 밖은 이유 코드를 돌려준다. */
export function submitBlockCode(status: OrderStatus): 'ORDER_STATE_UNKNOWN' | 'INVALID_TRANSITION' | null {
  if (status === 'RESERVED') return null;
  return status === 'UNKNOWN' ? 'ORDER_STATE_UNKNOWN' : 'INVALID_TRANSITION';
}

/** 취소를 요청할 수 있는 상태. UNKNOWN은 접수 여부를 모르므로 먼저 조회로 풀어야 한다. */
export function cancelBlockCode(status: OrderStatus): 'CANCEL_NOT_ALLOWED' | 'ORDER_STATE_UNKNOWN' | null {
  if (status === 'ACCEPTED' || status === 'PARTIALLY_FILLED') return null;
  return status === 'UNKNOWN' ? 'ORDER_STATE_UNKNOWN' : 'CANCEL_NOT_ALLOWED';
}
