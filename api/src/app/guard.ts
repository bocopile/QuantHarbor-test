// 실행 직전 재검사(FR-16, AC-18, ADR-13). 승인 때 맞던 조건이 지금도 맞는지 처음부터 다시 본다.
// 순서(처음 걸린 이유를 돌려준다): 세션 → 대사 → 승인 → 후보 → 정책 → 종목 → 정규장 → 시세 → 위험 한도 → 가용금·보유.
// 입력이 불명(시세·대사·가용금을 모름)이면 통과가 아니라 거부다(fail-closed).
import { effectiveStatus } from '../domain/candidate.ts';
import { Decimal } from '../domain/decimal.ts';
import { classifyQuote, isTradable } from '../domain/market-data.ts';
import { WEIGHT_SCALE } from '../domain/valuation.ts';
import { reject, sessionGate } from './exec-common.ts';
import type { ApprovalRow, OmsTx } from './oms-ports.ts';
import { snapshotAccount, type AccountSnapshot, type AppDeps } from './services.ts';
import type { CandidateRecord } from '../domain/candidate.ts';

export interface GuardPass {
  readonly record: CandidateRecord;
  readonly snapshot: AccountSnapshot;
}

const APPROVAL_CODE: Readonly<Record<string, string>> = {
  CONSUMED: 'APPROVAL_ALREADY_CONSUMED',
  REVOKED: 'APPROVAL_REVOKED',
  EXPIRED: 'APPROVAL_EXPIRED',
  INVALIDATED: 'APPROVAL_INVALIDATED',
  DENIED: 'CANDIDATE_DENIED',
};

/** 통과하면 후보·계좌 스냅샷을 돌려주고, 아니면 이유 코드의 Rejection을 던진다. 트랜잭션 안에서 계좌 행을 잠근 뒤 부른다. */
export async function runGuard(deps: AppDeps, tx: OmsTx, approval: ApprovalRow, authorityGeneration: number): Promise<GuardPass> {
  const now = deps.clock.now();

  // 1. 운영 세션
  const gate = await sessionGate(tx);
  if (!gate.active && gate.code !== null) throw reject(gate.code, 'new submissions are blocked while the session is not ACTIVE');

  // 2. 최신 대사 READY(그 뒤 원장이 바뀌었으면 낡은 대사다)
  const recon = await tx.store.latestReconciliation(approval.accountId);
  if (recon === undefined) throw reject('RECONCILIATION_NOT_READY', 'no reconciliation has been run');
  if (recon.status === 'BLOCKED') throw reject('RECONCILIATION_BLOCKED', 'the latest reconciliation found a mismatch');
  const ledger = await tx.store.ledgerAll(approval.accountId);
  const lastSeq = ledger.reduce((m, e) => Math.max(m, e.seq), 0);
  if (recon.status !== 'READY' || recon.ledgerSeq < lastSeq) throw reject('RECONCILIATION_NOT_READY', 'the latest reconciliation is not READY for the current ledger');

  // 3. 승인
  if (approval.decision !== 'APPROVE') throw reject('CANDIDATE_DENIED', 'this is a denial, not an approval');
  if (approval.status !== 'APPROVED') throw reject(APPROVAL_CODE[approval.status] ?? 'INVALID_TRANSITION', `approval is ${approval.status}`, { status: approval.status });
  if (approval.validUntil === null || now >= approval.validUntil) throw reject('APPROVAL_EXPIRED', 'approval validity has passed');
  if (approval.authorityGeneration !== authorityGeneration) throw reject('AUTH_GENERATION_STALE', 'approval belongs to an older authority generation');

  // 4. 후보
  const record = await tx.store.candidate(approval.accountId, approval.candidateId);
  if (record === undefined) throw reject('CANDIDATE_NOT_FOUND', 'candidate not found');
  const c = record.candidate;
  const eff = effectiveStatus(record, now);
  if (eff.status !== 'ACTIVE') throw reject(`CANDIDATE_${eff.status}`, `candidate is ${eff.status}`);
  if (c.contentHash !== approval.candidateHash) throw reject('CANDIDATE_HASH_MISMATCH', 'candidate content changed after approval');

  // 5. 정책(승인이 묶인 버전이 지금 활성이어야 한다)
  const history = await tx.store.policyHistory(approval.accountId);
  const active = history.versions.find((v) => v.policyVersionId === history.activeVersionId);
  if (active === undefined) throw reject('POLICY_NOT_ACTIVE', 'no active policy');
  if (history.activeVersionId !== approval.policyVersionId) throw reject('APPROVAL_POLICY_VERSION_STALE', 'the policy changed after approval');

  // 6. 종목
  const inst = deps.catalog.get(c.instrumentId);
  if (inst === undefined || inst.supportStatus === 'UNKNOWN') throw reject('INSTRUMENT_UNKNOWN', 'instrument is not in the catalog', { instrument_id: c.instrumentId });
  if (inst.supportStatus === 'EXCLUDED') throw reject('INSTRUMENT_EXCLUDED_LEVERAGED', 'instrument is excluded', { instrument_id: c.instrumentId });

  // 7. 정규장
  if (inst.market === 'UNKNOWN') throw reject('INSTRUMENT_UNKNOWN', 'instrument market is unknown', { instrument_id: c.instrumentId });
  const session = deps.calendar.check(inst.market, now);
  if (!session.open) throw reject(session.code, `market closed: ${session.detail}`, { market: inst.market });

  // 8. 시세(READY만)
  const quote = classifyQuote(c.instrumentId, await tx.store.quote(c.instrumentId), now, deps.settings);
  if (!isTradable(quote) || quote.price === null) throw reject(quote.reasonCode ?? 'QUOTE_MISSING', `quote is ${quote.state}`, { instrument_id: c.instrumentId });

  // 9. 위험 한도: 최대 주문 금액, 종목 집중도
  const quantity = Decimal.of(c.quantity, 0);
  const notional = c.limitPrice.mul(quantity);
  if (notional.cmp(active.content.maxOrderAmount) > 0) {
    throw reject('RISK_MAX_ORDER_AMOUNT_EXCEEDED', 'order amount is above the policy limit', { amount: notional.toString(), limit: active.content.maxOrderAmount.toString() });
  }
  const snapshot = await snapshotAccount({ ...deps, store: tx.store }, (await tx.store.account(approval.accountId)) ?? failAccount(), {
    extraInstruments: [c.instrumentId],
    cashFloor: { ...((await tx.store.account(approval.accountId))?.cashFloor ?? {}), [active.content.sleeveCurrency]: active.content.cashFloor },
  });
  const target = active.content.targets.find((t) => t.instrumentId === c.instrumentId);
  if (c.side === 'BUY' && target !== undefined) {
    const sleeve = snapshot.valuation.sleeves.find((s) => s.currency === c.currency);
    if (sleeve === undefined || sleeve.totalAssets.state !== 'READY') throw reject('REBALANCE_VALUATION_UNKNOWN', 'total assets are unknown, so concentration cannot be checked');
    const held = snapshot.valuation.positions.find((p) => p.instrumentId === c.instrumentId)?.quantity ?? 0n;
    const after = quote.price.mul(Decimal.of(held + c.quantity, 0));
    // 비율 비교는 나눗셈 없이 곱셈으로 한다(경계 정확).
    if (after.cmp(sleeve.totalAssets.value.mul(target.maxWeight)) > 0) {
      throw reject('RISK_CONCENTRATION_EXCEEDED', 'post-trade weight is above the policy maximum', {
        instrument_id: c.instrumentId,
        max_weight: target.maxWeight.rescale(WEIGHT_SCALE, 'HALF_EVEN').toString(),
      });
    }
  }

  // 10. 가용금(매수) · 보유(매도). 예약은 미체결 주문이 이미 잡은 값이라 "미체결"도 여기서 반영된다.
  if (c.side === 'BUY') {
    const cash = snapshot.valuation.cash.find((x) => x.currency === c.currency);
    if (cash === undefined || cash.available === null) throw reject('POLICY_NOT_ACTIVE', 'available cash is unknown (no cash floor)');
    const need = c.reservationAmount ?? notional.add(c.feeCap);
    if (cash.available.cmp(need) < 0) {
      throw reject('INSUFFICIENT_AVAILABLE_CASH', 'available cash is below the reservation amount', { required_amount: need.toString(), available_amount: cash.available.toString() });
    }
  } else {
    const pos = snapshot.valuation.positions.find((p) => p.instrumentId === c.instrumentId);
    const free = (pos?.quantity ?? 0n) - (pos?.reservedQuantity ?? 0n);
    if (free < c.quantity) throw reject('INSUFFICIENT_POSITION', 'unreserved holding is below the order quantity', { held: free.toString(), required: c.quantity.toString() });
  }
  return { record, snapshot };
}

function failAccount(): never {
  throw reject('ACCOUNT_MISMATCH', 'unknown account');
}
