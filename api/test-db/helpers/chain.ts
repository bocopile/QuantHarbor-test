// 주문 사슬 시드(시험 전용 SQL): 후보 → 승인 → 주문 의도 → 예약. 보호 CLI·실행(M4 후속 과제)이 이 행들을 만들기 전에,
// 저장소가 그 행을 어떻게 읽고 정책 변경이 무엇을 무효화하는지 보기 위해 DB에 직접 넣는다.
import type { Pool } from 'pg';
import type { Candidate } from '../../src/domain/candidate.ts';

export interface ChainOptions {
  readonly accountId: string;
  readonly candidate: Candidate;
  readonly n: number;
  readonly intentStatus: 'RESERVED' | 'SUBMITTING' | 'UNKNOWN' | 'ACCEPTED' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED' | 'REJECTED';
  readonly reservationStatus: 'ACTIVE' | 'RELEASED';
  readonly approvalStatus?: 'APPROVED' | 'CONSUMED';
  readonly validUntil: string;
  readonly principalId: string;
}

export interface Chain {
  readonly approvalId: string;
  readonly intentId: string;
  readonly reservationId: string;
}

export async function insertOrderChain(pool: Pool, o: ChainOptions): Promise<Chain> {
  const c = o.candidate;
  const approvalId = `APR-T${o.n}`;
  const intentId = `INT-T${o.n}`;
  const reservationId = `RSV-T${o.n}`;
  const at = '2027-03-10T14:30:00Z';
  await pool.query(
    `INSERT INTO qh.approval (approval_id, candidate_id, account_id, environment, principal_id, authority_generation, candidate_hash,
       policy_version_id, action, quantity, decision, valid_until, status, decided_at, status_at)
     VALUES ($1,$2,$3,'SYNTHETIC',$4,1,$5,$6,$7,$8,'APPROVE',$9,$10,$11,$11)`,
    [approvalId, c.candidateId, o.accountId, o.principalId, c.contentHash, c.policyVersionId, c.side, c.quantity.toString(), o.validUntil, o.approvalStatus ?? 'APPROVED', at],
  );
  await pool.query(
    `INSERT INTO qh.order_intent (intent_id, client_order_id, approval_id, candidate_id, account_id, instrument_id, side, quantity, limit_price, fee_cap,
       currency, status, filled_qty, created_at, updated_at)
     VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$12)`,
    [intentId, approvalId, c.candidateId, o.accountId, c.instrumentId, c.side, c.quantity.toString(), c.limitPrice.toString(), c.feeCap.toString(), c.currency, o.intentStatus, at],
  );
  await pool.query(
    `INSERT INTO qh.reservation (reservation_id, intent_id, account_id, kind, currency, amount_initial, amount_remaining, status, created_at, updated_at)
     VALUES ($1,$2,$3,'CASH',$4,$5,$5,$6,$7,$7)`,
    [reservationId, intentId, o.accountId, c.currency, (c.reservationAmount ?? c.limitPrice).toString(), o.reservationStatus, at],
  );
  return { approvalId, intentId, reservationId };
}
