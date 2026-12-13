// 결제(FR-14, ADR-07): 매도 체결 대금은 체결 다음 합성 거래일 개장 시각(settle_at)까지 미결제이고, 그 시각이 지난 뒤 SETTLEMENT 사건으로 결제 현금이 된다.
// 이미 결제된 매도는 건너뛴다(event_id = settle:<fill_id>라 다시 실행해도 효과 0).
import { formatInstant } from '../domain/clock.ts';
import { decideIngest, parseLedgerEvent } from '../domain/ledger.ts';
import { auditInput, auditRejection, reject, type ExecDeps } from './exec-common.ts';
import type { OwnerAuth } from './approval-service.ts';

export interface SettleResult {
  readonly settled: readonly { readonly eventId: string; readonly amount: string; readonly currency: string }[];
  /** 아직 결제 시각 전인 매도(건수). */
  readonly pending: number;
}

export function settleAccount(deps: ExecDeps, auth: OwnerAuth, accountId: string): Promise<SettleResult> {
  return auditRejection(deps, auth, 'settle', accountId, 'account', accountId, () =>
    deps.oms.transact(async (tx) => {
      const account = await tx.store.account(accountId);
      if (account === undefined || (await tx.lockAccount(accountId)) === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: accountId });
      const now = deps.clock.now();
      const events = await tx.store.ledgerAll(accountId);
      const done = new Set(events.filter((e) => e.eventType === 'SETTLEMENT').map((e) => e.parentRef));
      const settled: { eventId: string; amount: string; currency: string }[] = [];
      let pending = 0;
      for (const sell of events.filter((e) => e.eventType === 'TRADE' && e.quantityDelta < 0n && e.settleAt !== null && !done.has(e.eventId))) {
        if (sell.settleAt === null || sell.settleAt > now) {
          pending += 1;
          continue;
        }
        const fillId = sell.eventId.replace(/^fill:/, '');
        const ev = parseLedgerEvent(
          accountId,
          {
            event_id: `settle:${fillId}`,
            event_type: 'SETTLEMENT',
            currency: sell.currency,
            settled_cash_delta: sell.unsettledCashDelta.toString(),
            unsettled_cash_delta: sell.unsettledCashDelta.neg().toString(),
            economic_at: formatInstant(sell.settleAt),
            source_ref: 'settlement',
            parent_ref: sell.eventId,
          },
          { catalog: deps.catalog, now },
        );
        const out = await tx.appendLedger(accountId, (existing, reservations) => decideIngest(existing, ev, { reserved: reservations.cash, cashFloor: account.cashFloor }));
        if (out.created) settled.push({ eventId: ev.eventId, amount: sell.unsettledCashDelta.toString(), currency: sell.currency });
      }
      await tx.audit(auditInput(deps, auth, 'settle', accountId, 'account', accountId, 'ALLOWED', null, { settled: String(settled.length), pending: String(pending) }));
      return { settled, pending };
    }),
  );
}
