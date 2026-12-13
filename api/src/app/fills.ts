// 체결 반영(FR-19, AC-21, ADR-15). fill_id마다 한 번만 반영한다 — 중복 통보는 효과 0, 같은 ID에 다른 내용은 FILL_CONFLICT.
// 한 트랜잭션에서 fill 기록 · 원장(TRADE·FEE) · 예약 소비 · 주문 상태를 함께 바꾼다. 누적 체결량으로 상태가 정해지므로 역순·지연 통보도 같은 결과다.
import { canonicalize } from '../domain/canonical.ts';
import { formatInstant } from '../domain/clock.ts';
import { Decimal } from '../domain/decimal.ts';
import { decideIngest, parseLedgerEvent } from '../domain/ledger.ts';
import { checkOrderTransition, ORDER_TERMINAL, statusAfterFill } from '../domain/order-state.ts';
import { reject, settleAtOf, sha256Of, type ExecDeps } from './exec-common.ts';
import type { BrokerFill, FillRow, IntentRow, OmsTx } from './oms-ports.ts';

export interface FillOutcome {
  readonly fillId: string;
  readonly applied: boolean;
}

const fillHash = (f: BrokerFill): string =>
  sha256Of(canonicalize({ fill_id: f.fillId, quantity: f.quantity.toString(), price: f.price.toString(), fee: f.fee.toString(), broker_seq: f.brokerSeq, filled_at: formatInstant(f.filledAt) }));

/** 이 트랜잭션에서 체결 하나를 반영한다. 호출자가 계좌 행을 잠근 상태여야 한다. */
export async function applyFill(deps: ExecDeps, tx: OmsTx, intent: IntentRow, brokerOrderId: string, f: BrokerFill): Promise<FillOutcome> {
  const hash = fillHash(f);
  const existing = await tx.fill(f.fillId);
  if (existing !== undefined) {
    if (existing.payloadHash === hash && existing.intentId === intent.intentId) return { fillId: f.fillId, applied: false };
    throw reject('FILL_CONFLICT', 'same fill_id with different content', { fill_id: f.fillId });
  }
  if (ORDER_TERMINAL.includes(intent.status)) throw reject('INVALID_TRANSITION', `fill after ${intent.status}`, { fill_id: f.fillId, status: intent.status });
  if (intent.status === 'RESERVED' || intent.status === 'SUBMITTING') throw reject('INVALID_TRANSITION', `fill while ${intent.status}`, { fill_id: f.fillId });
  if (intent.filledQty + f.quantity > intent.quantity) throw reject('FILL_CONFLICT', 'fills exceed the order quantity', { fill_id: f.fillId });

  const now = deps.clock.now();
  const settleAt = intent.side === 'SELL' ? settleAtOf(deps, intent.instrumentId, f.filledAt) : null;
  const row: FillRow = {
    fillId: f.fillId,
    brokerOrderId,
    intentId: intent.intentId,
    accountId: intent.accountId,
    side: intent.side,
    quantity: f.quantity,
    price: f.price,
    fee: f.fee,
    currency: intent.currency,
    brokerSeq: f.brokerSeq,
    filledAt: f.filledAt,
    settleAt,
    payloadHash: hash,
    appliedAt: now,
  };
  await tx.insertFill(row);

  // 원장: 매수는 결제 현금에서 바로 나가고, 매도 대금은 결제 시각까지 미결제다. 수수료는 따로 FEE 사건이다.
  const gross = f.price.mul(Decimal.of(f.quantity, 0));
  const account = await tx.store.account(intent.accountId);
  if (account === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account');
  const common = { currency: intent.currency, economic_at: formatInstant(f.filledAt), source_ref: 'synthetic-broker', parent_ref: intent.intentId };
  const trade =
    intent.side === 'BUY'
      ? { ...common, event_id: `fill:${f.fillId}`, event_type: 'TRADE', instrument_id: intent.instrumentId, quantity_delta: f.quantity.toString(), settled_cash_delta: gross.neg().toString() }
      : {
          ...common,
          event_id: `fill:${f.fillId}`,
          event_type: 'TRADE',
          instrument_id: intent.instrumentId,
          quantity_delta: (-f.quantity).toString(),
          unsettled_cash_delta: gross.toString(),
          settle_at: settleAt === null ? undefined : formatInstant(settleAt),
        };
  const events = [trade];
  if (!f.fee.isZero()) {
    events.push({
      ...common,
      event_id: `fill:${f.fillId}:fee`,
      event_type: 'FEE',
      ...(intent.side === 'BUY' ? { instrument_id: intent.instrumentId } : {}),
      settled_cash_delta: f.fee.neg().toString(),
    } as typeof trade);
  }
  for (const raw of events) {
    const ev = parseLedgerEvent(intent.accountId, raw, { catalog: deps.catalog, now });
    await tx.appendLedger(intent.accountId, (existingEvents, reservations) => decideIngest(existingEvents, ev, { reserved: reservations.cash, cashFloor: account.cashFloor }));
  }

  // 예약 소비: 매수는 체결 수량 × (상한가 + 주당 수수료 상한), 마지막 체결이면 남은 예약을 모두 푼다.
  const cum = intent.filledQty + f.quantity;
  const res = await tx.reservation(intent.intentId);
  if (res !== undefined && res.status === 'ACTIVE') {
    if (res.kind === 'CASH' && res.amountRemaining !== null) {
      const perShareFee = intent.feeCap.mul(Decimal.of(f.quantity, 0)).div(Decimal.of(intent.quantity, 0), 10, 'HALF_EVEN');
      let consume = intent.limitPrice.mul(Decimal.of(f.quantity, 0)).add(perShareFee);
      if (cum >= intent.quantity || consume.cmp(res.amountRemaining) > 0) consume = res.amountRemaining;
      const remaining = res.amountRemaining.sub(consume);
      await tx.updateReservation(intent.intentId, { amountRemaining: remaining, status: remaining.isZero() ? 'RELEASED' : 'ACTIVE', updatedAt: now });
      await tx.addReservationEvent(intent.intentId, { eventKind: 'CONSUME_FILL', amountDelta: consume.neg(), qtyDelta: null, refId: f.fillId, reasonCode: null, at: now });
    } else if (res.kind === 'POSITION' && res.qtyRemaining !== null) {
      const remaining = res.qtyRemaining - f.quantity < 0n ? 0n : res.qtyRemaining - f.quantity;
      await tx.updateReservation(intent.intentId, { qtyRemaining: remaining, status: remaining === 0n ? 'RELEASED' : 'ACTIVE', updatedAt: now });
      await tx.addReservationEvent(intent.intentId, { eventKind: 'CONSUME_FILL', amountDelta: null, qtyDelta: -f.quantity, refId: f.fillId, reasonCode: null, at: now });
    }
  }

  const next = statusAfterFill(intent.status, cum, intent.quantity);
  const t = checkOrderTransition(intent.status, next);
  if (!t.ok) throw reject(t.code, `cannot go ${intent.status} → ${next}`, { fill_id: f.fillId });
  await tx.updateIntent(intent.intentId, { status: next, filledQty: cum, updatedAt: now });
  return { fillId: f.fillId, applied: true };
}
