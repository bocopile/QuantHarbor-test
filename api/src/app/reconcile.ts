// 대사(FR-21, AC-10, ADR-16): 열린 주문을 먼저 브로커 조회로 맞추고, 원장 재생과 브로커 스냅샷을 비교한다. 원장을 고치지는 않는다.
// UNKNOWN 주문이 남아 있으면 일치해도 확정(READY)이 아니다 — 신규 제출과 재개를 막는다(fail-closed).
import { ORDER_TERMINAL } from '../domain/order-state.ts';
import type { BrokerObservation, ReconResult } from '../domain/reconciliation.ts';
import { replay } from '../domain/ledger.ts';
import { reconcile } from '../domain/reconciliation.ts';
import { auditInput, auditRejection, reject, sha256Of, type ExecDeps } from './exec-common.ts';
import { BrokerFault } from './oms-ports.ts';
import type { OwnerAuth } from './approval-service.ts';
import { syncAccount } from './unknown-resolve.ts';

export interface ReconcileOutcome {
  readonly result: ReconResult;
  readonly unknownOrders: readonly string[];
  readonly syncFailures: readonly string[];
}

export function reconcileAccount(deps: ExecDeps, auth: OwnerAuth, accountId: string): Promise<ReconcileOutcome> {
  return auditRejection(deps, auth, 'reconcile', accountId, 'account', accountId, async () => {
    if ((await deps.store.account(accountId)) === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: accountId });
    const sync = await syncAccount(deps, auth, accountId);

    let obs: BrokerObservation;
    try {
      obs = await deps.broker.snapshot(accountId);
    } catch (e) {
      if (!(e instanceof BrokerFault)) throw e;
      obs = { queryStatus: 'FAILED', observedAt: deps.clock.now(), cash: new Map(), positions: new Map() };
    }
    await deps.oms.transact((tx) => tx.setBrokerObservation(accountId, obs));

    // 원장 재생과 방금 받은 브로커 스냅샷을 비교한다. UNKNOWN 주문이 남아 있으면 일치해도 확정이 아니다.
    const ledger = replay(await deps.store.ledgerAll(accountId));
    const intents = await deps.oms.read((tx) => tx.intents(accountId));
    const unknown = intents.filter((i) => i.status === 'UNKNOWN').map((i) => i.intentId);
    let result = reconcile(accountId, ledger, await deps.store.brokerObservation(accountId), deps.clock.now());
    if (unknown.length > 0 && result.status === 'READY') {
      const items = [...result.items, ...unknown.map((id) => ({ itemKey: `order.${id}`, ledgerValue: 'UNKNOWN', brokerValue: null, status: 'UNKNOWN' as const }))];
      result = {
        ...result,
        reconId: `RC-${sha256Of(`${result.reconId}|unknown|${unknown.join(',')}`).slice(0, 16)}`,
        status: 'PROVISIONAL',
        final: false,
        reasons: [...result.reasons, { code: 'RECON_UNKNOWN_ORDER_PENDING', message: `${unknown.length} order(s) are still UNKNOWN` }],
        items,
      };
    }
    await deps.store.saveReconciliation(result);
    await deps.oms.audit(auditInput(deps, auth, 'reconcile', accountId, 'reconciliation', result.reconId, 'ALLOWED', null, { status: result.status }));
    return { result, unknownOrders: unknown, syncFailures: sync.failures };
  });
}

/** 열린(종결되지 않은) 주문 수. */
export const openOrderCount = (intents: readonly { status: import('../domain/order-state.ts').OrderStatus }[]): number => intents.filter((i) => !ORDER_TERMINAL.includes(i.status)).length;
