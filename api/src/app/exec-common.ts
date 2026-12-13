// 승인·실행 유스케이스의 공통 부분: 의존성, 규칙 거부 오류, 감사, 소유자 인증, ID, 결제 시각.
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import type { Instant } from '../domain/clock.ts';
import { DomainError } from '../domain/errors.ts';
import type { BrokerPort, OmsStore, OmsTx, AuditInput } from './oms-ports.ts';
import type { AppDeps } from './services.ts';

export interface ExecDeps extends AppDeps {
  readonly oms: OmsStore;
  /** 유일한 외부 호출 경계(합성 브로커). 커밋 뒤에만 부른다. */
  readonly broker: BrokerPort;
}

/** CLI 종료 코드 분류(계약 x-cli exit_codes). */
export type RejectKind = 'INPUT' | 'AUTH' | 'RULE' | 'CONFLICT' | 'SYSTEM';

/** 규칙·인증·충돌로 거부한다(이유 코드와 함께). 내부 오류(예외)와 구별된다. */
export class Rejection extends Error {
  readonly code: string;
  readonly kind: RejectKind;
  readonly detail: Readonly<Record<string, string>>;
  readonly nextAction: string | null;
  constructor(code: string, kind: RejectKind, message: string, detail: Record<string, string> = {}, nextAction: string | null = null) {
    super(`${code}: ${message}`);
    this.name = 'Rejection';
    this.code = code;
    this.kind = kind;
    this.detail = detail;
    this.nextAction = nextAction;
  }
}

const KIND_OF: Readonly<Record<string, RejectKind>> = {
  AUTH_MISSING: 'AUTH',
  AUTH_INVALID: 'AUTH',
  AUTH_GENERATION_STALE: 'AUTH',
  AUTH_ROLE_FORBIDDEN: 'AUTH',
  APPROVAL_ALREADY_CONSUMED: 'CONFLICT',
  APPROVAL_ALREADY_DECIDED: 'CONFLICT',
  FILL_CONFLICT: 'CONFLICT',
  IMPORT_CONFLICT: 'CONFLICT',
  AUTH_TOKEN_CONFLICT: 'CONFLICT',
  SESSION_STOPPED: 'SYSTEM',
  SESSION_RECOVERY_REQUIRED: 'SYSTEM',
  RECONCILIATION_BLOCKED: 'SYSTEM',
  RECONCILIATION_NOT_READY: 'SYSTEM',
  ORDER_STATE_UNKNOWN: 'SYSTEM',
  REPORT_DELIVERY_FAILED: 'SYSTEM',
  BROKER_TIMEOUT: 'SYSTEM',
  BROKER_RATE_LIMITED: 'SYSTEM',
  BROKER_AUTH_ERROR: 'SYSTEM',
};

const NEXT_ACTION: Readonly<Record<string, string>> = {
  SESSION_STOPPED: '대사가 READY가 된 뒤 인증된 owner가 `qh resume`으로 재개하세요.',
  SESSION_RECOVERY_REQUIRED: '`qh reconcile`로 UNKNOWN 주문을 조회로 해소한 뒤 `qh resume`을 실행하세요.',
  RECONCILIATION_NOT_READY: '`qh reconcile --account <id>`로 대사를 다시 실행하세요.',
  RECONCILIATION_BLOCKED: '불일치를 조사한 뒤 `qh reconcile`을 다시 실행하세요.',
  ORDER_STATE_UNKNOWN: '`qh reconcile`(또는 `qh broker sync`)로 브로커 조회로 상태를 확인하세요. 재제출은 하지 않습니다.',
  APPROVAL_ALREADY_CONSUMED: '새 후보를 만들고 새 승인을 받으세요.',
  INSUFFICIENT_AVAILABLE_CASH: '가용금이 늘 때까지 기다리거나 수량을 줄인 새 후보를 만드세요.',
};

/** 이유 코드로 거부 오류를 만든다. 종류는 코드에서 정하고 모르면 RULE이다. */
export function reject(code: string, message: string, detail: Record<string, string> = {}): Rejection {
  const inferred: RejectKind = /^(SCHEMA_|DECIMAL_|QUANTITY_NOT_INTEGER|QUANTITY_LOT_VIOLATION|PRICE_NOT_POSITIVE)/.test(code) ? 'INPUT' : 'RULE';
  return new Rejection(code, KIND_OF[code] ?? inferred, message, detail, NEXT_ACTION[code] ?? null);
}

export function rejectionOf(e: unknown): Rejection | undefined {
  if (e instanceof Rejection) return e;
  if (e instanceof DomainError) return new Rejection(e.code, e.code.startsWith('SCHEMA_') || e.code.startsWith('DECIMAL_') ? 'INPUT' : e.code.endsWith('CONFLICT') ? 'CONFLICT' : 'RULE', e.message, { ...e.detail });
  return undefined;
}

export interface Actor {
  readonly principalId: string | null;
}

export const SYSTEM_ACTOR: Actor = { principalId: null };

export function auditInput(deps: ExecDeps, actor: Actor, action: string, accountId: string | null, targetType: string, targetId: string | null, outcome: AuditInput['outcome'], reasonCode: string | null, details: Record<string, string> = {}): AuditInput {
  return {
    occurredAt: deps.clock.now(),
    actorType: actor.principalId === null ? 'SYSTEM' : 'PRINCIPAL',
    actorId: actor.principalId,
    action,
    accountId,
    targetType,
    targetId,
    outcome,
    reasonCode,
    details,
  };
}

/**
 * 규칙 거부를 감사에 남기고 다시 던진다. 롤백된 트랜잭션과 무관하게 남아야 하므로 트랜잭션 밖에서 기록한다(AC-17·18).
 * 거부가 아닌 예외는 그대로 던진다.
 */
export async function auditRejection<T>(deps: ExecDeps, actor: Actor, action: string, accountId: string | null, targetType: string, targetId: string | null, run: () => Promise<T>, details: Record<string, string> = {}): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const r = rejectionOf(e);
    if (r !== undefined) {
      await deps.oms.audit(auditInput(deps, actor, action, accountId, targetType, targetId, 'REJECTED', r.code, { ...details, ...r.detail }));
      throw r;
    }
    throw e;
  }
}

export const newId = (prefix: string): string => `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
export const sha256Of = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 승인 ID에서 같은 꼬리를 쓰는 주문 의도 ID(브로커 멱등 키 = client_order_id). */
export const intentIdOf = (approvalId: string): string => `INT-${approvalId.replace(/^APR-/, '')}`;

/** 체결 시각 → 결제 시각(체결 다음 합성 거래일 개장). 시장을 모르는 종목은 null. */
export function settleAtOf(deps: Pick<AppDeps, 'catalog' | 'calendar'>, instrumentId: string, filledAt: Instant): Instant | null {
  const inst = deps.catalog.get(instrumentId);
  if (inst === undefined || inst.market === 'UNKNOWN') return null;
  return deps.calendar.nextSessionOpen(inst.market, filledAt);
}

export interface SessionGate {
  readonly active: boolean;
  readonly code: 'SESSION_STOPPED' | 'SESSION_RECOVERY_REQUIRED' | null;
}

export async function sessionGate(tx: OmsTx): Promise<SessionGate> {
  const s = await tx.session();
  if (s?.status === 'ACTIVE') return { active: true, code: null };
  return { active: false, code: s?.status === 'RECOVERY_REQUIRED' ? 'SESSION_RECOVERY_REQUIRED' : 'SESSION_STOPPED' };
}
