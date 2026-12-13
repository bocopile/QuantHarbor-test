// 원장 재생 결과와 합성 브로커 관측의 대사(FR-21, AC-10, ADR-16).
// READY(확정) = 전부 일치 + 조회 완전. BLOCKED = 하나라도 불일치. PROVISIONAL = 불일치는 없지만 조회가 불완전.
// 불완전한 조회를 확정으로 표시하지 않고, 관측하지 못한 값을 0이나 일치로 치지 않는다.
import { canonicalize, sha256Hex } from './canonical.ts';
import { formatInstant, type Instant } from './clock.ts';
import { CURRENCY_EXPONENT, Decimal, type CurrencyCode } from './decimal.ts';
import type { LedgerState } from './ledger.ts';

export type BrokerQueryStatus = 'COMPLETE' | 'PARTIAL' | 'FAILED';
export type ReconStatus = 'READY' | 'PROVISIONAL' | 'BLOCKED';
export type ReconReasonCode = 'RECON_CASH_MISMATCH' | 'RECON_POSITION_MISMATCH' | 'RECON_QUERY_INCOMPLETE' | 'RECON_UNKNOWN_ORDER_PENDING';

/** 합성 브로커가 알려 준 계좌 상태. PARTIAL이면 여기 없는 항목은 "모름"이다. */
export interface BrokerObservation {
  readonly queryStatus: BrokerQueryStatus;
  readonly observedAt: Instant;
  readonly cash: ReadonlyMap<CurrencyCode, { readonly settled: Decimal; readonly unsettled: Decimal }>;
  readonly positions: ReadonlyMap<string, bigint>;
}

export interface ReconItem {
  readonly itemKey: string;
  readonly ledgerValue: string | null;
  readonly brokerValue: string | null;
  readonly status: 'MATCH' | 'MISMATCH' | 'UNKNOWN';
}

export interface ReconReason {
  readonly code: ReconReasonCode;
  readonly message: string;
}

export interface ReconResult {
  readonly reconId: string;
  readonly accountId: string;
  readonly status: ReconStatus;
  /** READY일 때만 true. */
  readonly final: boolean;
  readonly brokerQueryStatus: BrokerQueryStatus;
  /** 대사에 쓴 원장의 마지막 seq. 그 뒤 사건이 들어오면 이 결과는 옛 것이다. */
  readonly ledgerSeq: number;
  readonly reasons: readonly ReconReason[];
  readonly items: readonly ReconItem[];
  readonly runAt: Instant;
}

function fmtCash(d: Decimal, c: CurrencyCode): string {
  return d.rescale(CURRENCY_EXPONENT[c], 'HALF_EVEN').toString();
}

function compare(itemKey: string, ledgerValue: string, brokerValue: string | null, same: boolean | null): ReconItem {
  if (brokerValue === null || same === null) return { itemKey, ledgerValue, brokerValue: null, status: 'UNKNOWN' };
  return { itemKey, ledgerValue, brokerValue, status: same ? 'MATCH' : 'MISMATCH' };
}

/**
 * 대사를 실행한다. 관측이 없으면(undefined) 조회 실패와 같이 PROVISIONAL이다.
 * COMPLETE 조회에서 브로커 목록에 없는 현금·종목은 0으로 본다(완전 조회의 뜻). PARTIAL·FAILED에서는 "모름"이다.
 */
export function reconcile(accountId: string, ledger: LedgerState, broker: BrokerObservation | undefined, runAt: Instant): ReconResult {
  const queryStatus: BrokerQueryStatus = broker?.queryStatus ?? 'FAILED';
  const trusted = broker !== undefined && queryStatus !== 'FAILED' ? broker : undefined;
  const complete = queryStatus === 'COMPLETE';
  const zero = Decimal.ZERO;
  const items: ReconItem[] = [];

  const currencies = new Set<CurrencyCode>([...ledger.cash.keys(), ...(trusted?.cash.keys() ?? [])]);
  for (const cur of [...currencies].sort()) {
    const l = ledger.cash.get(cur) ?? { settled: zero, unsettled: zero };
    const b = trusted?.cash.get(cur) ?? (complete ? { settled: zero, unsettled: zero } : undefined);
    items.push(compare(`cash.${cur}.settled`, fmtCash(l.settled, cur), b === undefined ? null : fmtCash(b.settled, cur), b === undefined ? null : l.settled.eq(b.settled)));
    items.push(
      compare(`cash.${cur}.unsettled`, fmtCash(l.unsettled, cur), b === undefined ? null : fmtCash(b.unsettled, cur), b === undefined ? null : l.unsettled.eq(b.unsettled)),
    );
  }

  const instruments = new Set<string>([...ledger.positions.keys(), ...(trusted?.positions.keys() ?? [])]);
  for (const id of [...instruments].sort()) {
    const l = ledger.positions.get(id)?.quantity ?? 0n;
    const b = trusted?.positions.get(id) ?? (complete ? 0n : undefined);
    items.push(compare(`position.${id}.quantity`, l.toString(), b === undefined ? null : b.toString(), b === undefined ? null : l === b));
  }

  const mismatched = items.filter((i) => i.status === 'MISMATCH');
  const unknownItems = items.filter((i) => i.status === 'UNKNOWN');
  const reasons: ReconReason[] = [];
  if (mismatched.some((i) => i.itemKey.startsWith('cash.'))) {
    reasons.push({ code: 'RECON_CASH_MISMATCH', message: 'ledger cash differs from the broker observation' });
  }
  if (mismatched.some((i) => i.itemKey.startsWith('position.'))) {
    reasons.push({ code: 'RECON_POSITION_MISMATCH', message: 'ledger position differs from the broker observation' });
  }
  const incomplete = queryStatus !== 'COMPLETE' || unknownItems.length > 0;
  if (incomplete) reasons.push({ code: 'RECON_QUERY_INCOMPLETE', message: 'the broker query was not complete, so some values could not be compared' });

  // 불일치가 관측된 이상 조회가 불완전해도 BLOCKED다(더 안전한 쪽).
  const status: ReconStatus = mismatched.length > 0 ? 'BLOCKED' : incomplete ? 'PROVISIONAL' : 'READY';
  const reconId = `RC-${sha256Hex(canonicalize({ account_id: accountId, ledger_seq: ledger.lastSeq, run_at: formatInstant(runAt), status, items: items.map((i) => [i.itemKey, i.ledgerValue, i.brokerValue]) })).slice(0, 16)}`;
  return { reconId, accountId, status, final: status === 'READY', brokerQueryStatus: queryStatus, ledgerSeq: ledger.lastSeq, reasons, items, runAt };
}
