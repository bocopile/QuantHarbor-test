// 운영 세션(FR-22, AC-23, ADR-17): STOPPED · ACTIVE · RECOVERY_REQUIRED · RECONCILING · READY_TO_RESUME.
// stop은 신규 제출만 0으로 만든다(기존 주문은 계속 추적하고 자동 취소·청산은 없다). 프로세스를 재시작해도 자동으로 재개하지 않는다.
// resume은 모든 계좌의 최신 대사가 READY일 때만, 인증된 owner가 수동으로 한다.
import type { Instant } from '../domain/clock.ts';
import { ORDER_TERMINAL, type OrderStatus } from '../domain/order-state.ts';
import { auditInput, auditRejection, reject, type ExecDeps } from './exec-common.ts';
import type { SessionRow, SessionStatus } from './oms-ports.ts';
import type { OwnerAuth } from './approval-service.ts';

export function stopSession(deps: ExecDeps, auth: OwnerAuth, reason: string): Promise<SessionRow> {
  return deps.oms.transact(async (tx) => {
    const row: SessionRow = { status: 'STOPPED', reasonCode: reason.slice(0, 100) || 'OPERATOR_STOP', changedBy: auth.principalId, changedAt: deps.clock.now() };
    await tx.setSession(row);
    await tx.audit(auditInput(deps, auth, 'stop', null, 'session', 'SYNTHETIC', 'ALLOWED', null, { reason: row.reasonCode ?? '' }));
    return row;
  });
}

export function resumeSession(deps: ExecDeps, auth: OwnerAuth): Promise<SessionRow> {
  return auditRejection(deps, auth, 'resume', null, 'session', 'SYNTHETIC', () =>
    deps.oms.transact(async (tx) => {
      const accounts = await tx.store.accounts();
      for (const a of accounts) {
        const recon = await tx.store.latestReconciliation(a.accountId);
        const lastSeq = (await tx.store.ledgerAll(a.accountId)).reduce((m, e) => Math.max(m, e.seq), 0);
        if (recon === undefined || recon.status !== 'READY' || recon.ledgerSeq < lastSeq) {
          throw reject(recon?.status === 'BLOCKED' ? 'RECONCILIATION_BLOCKED' : 'RECONCILIATION_NOT_READY', 'every account needs a READY reconciliation before resuming', { account_id: a.accountId });
        }
      }
      const row: SessionRow = { status: 'ACTIVE', reasonCode: null, changedBy: auth.principalId, changedAt: deps.clock.now() };
      await tx.setSession(row);
      await tx.audit(auditInput(deps, auth, 'resume', null, 'session', 'SYNTHETIC', 'ALLOWED', null, {}));
      return row;
    }),
  );
}

export interface OpsSessionView {
  readonly status: SessionStatus;
  readonly reasonCode: string | null;
  readonly changedBy: string | null;
  readonly changedAt: Instant | null;
  readonly accounts: readonly {
    readonly accountId: string;
    readonly reconciliation: 'READY' | 'PROVISIONAL' | 'BLOCKED' | 'UNKNOWN';
    readonly openOrders: number;
    readonly unknownOrders: number;
  }[];
}

/** 세션과 계좌별 대사·미체결 현황(읽기 전용). 세션 행이 없으면 STOPPED(fail-closed)다. */
export async function loadOpsSession(deps: Pick<ExecDeps, 'oms'>): Promise<OpsSessionView> {
  return deps.oms.read(async (tx) => {
    const s = await tx.session();
    const accounts = [];
    for (const a of await tx.store.accounts()) {
      const recon = await tx.store.latestReconciliation(a.accountId);
      const lastSeq = (await tx.store.ledgerAll(a.accountId)).reduce((m, e) => Math.max(m, e.seq), 0);
      const intents = await tx.intents(a.accountId);
      const state = recon === undefined ? 'UNKNOWN' : recon.status === 'READY' && recon.ledgerSeq < lastSeq ? 'PROVISIONAL' : recon.status;
      accounts.push({
        accountId: a.accountId,
        reconciliation: state as 'READY' | 'PROVISIONAL' | 'BLOCKED' | 'UNKNOWN',
        openOrders: intents.filter((i: { status: OrderStatus }) => !ORDER_TERMINAL.includes(i.status)).length,
        unknownOrders: intents.filter((i: { status: OrderStatus }) => i.status === 'UNKNOWN').length,
      });
    }
    return { status: s?.status ?? 'STOPPED', reasonCode: s?.reasonCode ?? null, changedBy: s?.changedBy ?? null, changedAt: s?.changedAt ?? null, accounts };
  });
}
