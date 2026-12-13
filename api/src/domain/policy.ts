// 포트폴리오 정책 v1: 검증 · 불변 version/hash · 변경 diff와 영향(FR-07·FR-08, PF-02·PF-16, AC-11·AC-12, ADR-09).
// 규칙: 값을 임의로 채우지 않는다(필수 누락은 거부). 검증은 정적(입력만)과 상태(원장 현금)로 나뉜다.
// 정적 검증 순서는 구체적인 이유가 먼저 나오도록 정했다: 모르는 필드 → 필수 누락 → 모드·수량 축소 → 최소 비중 합 → 목표 비중 합 → 경계 모순.
import { economicHash } from './canonical.ts';
import { formatInstant, parseInstant, type Instant } from './clock.ts';
import { Decimal, parseCurrency, type CurrencyCode } from './decimal.ts';
import { DomainError } from './errors.ts';
import type { InstrumentCatalog } from './instruments.ts';
import { isPlainObject, type PlainObject } from './validate.ts';

export type TurnoverCapAction = 'BLOCK' | 'NO_TRADE';

export interface PolicyTarget {
  readonly instrumentId: string;
  readonly weight: Decimal;
  readonly minWeight: Decimal;
  readonly maxWeight: Decimal;
}

export interface RebalanceRule {
  /** CORE는 BAND뿐이다(PERIODIC·MIXED는 M6). */
  readonly mode: 'BAND';
  /** 절대 편차(비중 단위). 0.05 = 5%p. */
  readonly band: Decimal;
  /** 편도 turnover 상한. */
  readonly turnoverCap: Decimal;
  readonly turnoverCapAction: TurnoverCapAction;
  readonly minTradeAmount: Decimal;
}

export interface PolicyContent {
  readonly schemaVersion: 1;
  readonly accountId: string;
  readonly sleeveCurrency: CurrencyCode;
  readonly objective: string;
  /** instrument_id 오름차순. */
  readonly universe: readonly string[];
  /** instrument_id 오름차순. */
  readonly targets: readonly PolicyTarget[];
  readonly cashTargetWeight: Decimal;
  readonly cashMinWeight: Decimal | null;
  readonly cashFloor: Decimal;
  readonly rebalance: RebalanceRule;
  readonly costPerShare: Decimal;
  readonly quantityReduction: 'FORBID';
  readonly maxOrderAmount: Decimal;
  readonly validFrom: Instant;
  readonly validUntil: Instant;
}

// ------------------------------------------------------------------ 입력 해석(정적 검증)

function missing(field: string, why = 'required'): never {
  throw new DomainError('POLICY_REQUIRED_FIELD_MISSING', `${field}: ${why}`, { field });
}

function contradiction(field: string, why: string, extra: Record<string, string> = {}): never {
  throw new DomainError('POLICY_BOUNDS_CONTRADICTION', `${field}: ${why}`, { field, reason: why, ...extra });
}

/** 모르는 필드는 SCHEMA_UNKNOWN_FIELD, 빠진 필수는 POLICY_REQUIRED_FIELD_MISSING(필드 경로를 detail에). */
function exactKeys(input: unknown, path: string, required: readonly string[], optional: readonly string[] = []): PlainObject {
  if (!isPlainObject(input)) return missing(path, 'object expected');
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new DomainError('SCHEMA_UNKNOWN_FIELD', `unknown field: ${path}.${key}`, { field: `${path}.${key}` });
  }
  for (const key of required) {
    if (!(key in input) || input[key] === undefined || input[key] === null) return missing(`${path}.${key}`);
  }
  return input;
}

function reqString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '') return missing(field, 'non-empty string required');
  return v;
}

function stringList(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.length === 0) return missing(field, 'non-empty array required');
  return v.map((x, i) => reqString(x, `${field}[${i}]`));
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const ZERO = Decimal.ZERO;
const ONE = Decimal.of(1n, 0);

/**
 * 정책 JSON을 해석하고 정적 규칙을 검사한다. 어느 하나라도 어기면 던진다(이전 버전은 건드리지 않는다).
 * 값이 없으면 채우지 않는다. 같은 입력이면 항상 같은 결과다.
 */
export function parsePolicyContent(raw: unknown): PolicyContent {
  const o = exactKeys(
    raw,
    '$',
    ['schema_version', 'account_id', 'sleeve_currency', 'objective', 'universe', 'targets', 'cash_target_weight', 'cash_floor', 'rebalance', 'cost', 'quantity_reduction', 'max_order_amount', 'valid_from', 'valid_until'],
    ['cash_min_weight'],
  );
  if (o['schema_version'] !== 1) throw new DomainError('SCHEMA_VERSION_UNSUPPORTED', 'unsupported schema_version', { field: 'schema_version' });
  const accountId = reqString(o['account_id'], 'account_id');
  const sleeveCurrency = parseCurrency(o['sleeve_currency']);
  const objective = reqString(o['objective'], 'objective');
  const universe = [...new Set(stringList(o['universe'], 'universe'))].sort(cmpStr);

  const rb = exactKeys(o['rebalance'], 'rebalance', ['mode', 'band', 'turnover_cap', 'turnover_cap_action', 'min_trade_amount']);
  if (rb['mode'] !== 'BAND') {
    throw new DomainError('POLICY_TRIGGER_MODE_UNSUPPORTED', 'only BAND is supported in CORE (PERIODIC/MIXED arrive in M6)', { mode: typeof rb['mode'] === 'string' && /^[A-Z_]{1,20}$/.test(rb['mode']) ? rb['mode'] : 'invalid' });
  }
  const action = rb['turnover_cap_action'];
  if (action !== 'BLOCK' && action !== 'NO_TRADE') return contradiction('rebalance.turnover_cap_action', 'must be BLOCK or NO_TRADE');
  const cost = exactKeys(o['cost'], 'cost', ['model', 'per_share']);
  if (cost['model'] !== 'PER_SHARE') return contradiction('cost.model', 'only PER_SHARE is supported');
  if (o['quantity_reduction'] !== 'FORBID') {
    throw new DomainError('POLICY_QTY_REDUCTION_UNSUPPORTED', 'automatic quantity reduction is not supported in CORE', { field: 'quantity_reduction' });
  }

  const rawTargets = o['targets'];
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return missing('targets', 'non-empty array required');
  const targets: PolicyTarget[] = rawTargets
    .map((t, i) => {
      const p = `targets[${i}]`;
      const x = exactKeys(t, p, ['instrument_id', 'weight', 'min_weight', 'max_weight']);
      return {
        instrumentId: reqString(x['instrument_id'], `${p}.instrument_id`),
        weight: Decimal.parse(x['weight']),
        minWeight: Decimal.parse(x['min_weight']),
        maxWeight: Decimal.parse(x['max_weight']),
      };
    })
    .sort((a, b) => cmpStr(a.instrumentId, b.instrumentId));

  const content: PolicyContent = {
    schemaVersion: 1,
    accountId,
    sleeveCurrency,
    objective,
    universe,
    targets,
    cashTargetWeight: Decimal.parse(o['cash_target_weight']),
    cashMinWeight: o['cash_min_weight'] === undefined ? null : Decimal.parse(o['cash_min_weight']),
    cashFloor: Decimal.parse(o['cash_floor']),
    rebalance: {
      mode: 'BAND',
      band: Decimal.parse(rb['band']),
      turnoverCap: Decimal.parse(rb['turnover_cap']),
      turnoverCapAction: action,
      minTradeAmount: Decimal.parse(rb['min_trade_amount']),
    },
    costPerShare: Decimal.parse(cost['per_share']),
    quantityReduction: 'FORBID',
    maxOrderAmount: Decimal.parse(o['max_order_amount']),
    validFrom: parseInstant(o['valid_from']),
    validUntil: parseInstant(o['valid_until']),
  };
  assertPolicyRules(content);
  return Object.freeze(content);
}

/** 최소 비중 합 → 목표 비중 합 → 경계 모순 순서로 본다(최소 합이 1을 넘으면 어떤 목표도 모순이므로 먼저 말한다). */
function assertPolicyRules(c: PolicyContent): void {
  const minSum = c.targets.reduce((s, t) => s.add(t.minWeight), ZERO).add(c.cashMinWeight ?? ZERO);
  if (minSum.cmp(ONE) > 0) {
    throw new DomainError('POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE', 'sum of minimum weights exceeds 1', { min_sum: minSum.normalized() });
  }
  const sum = c.targets.reduce((s, t) => s.add(t.weight), ZERO).add(c.cashTargetWeight);
  if (!sum.eq(ONE)) {
    throw new DomainError('POLICY_WEIGHT_SUM_INVALID', 'target weights including cash must sum to 1', { sum: sum.normalized() });
  }

  const inUnit = (d: Decimal) => d.sign() >= 0 && d.cmp(ONE) <= 0;
  const seen = new Set<string>();
  for (const t of c.targets) {
    const p = `targets[${t.instrumentId}]`;
    if (seen.has(t.instrumentId)) contradiction(p, 'duplicate instrument');
    seen.add(t.instrumentId);
    if (!c.universe.includes(t.instrumentId)) contradiction(p, 'target instrument is not in universe', { instrument_id: t.instrumentId });
    if (!inUnit(t.minWeight) || !inUnit(t.weight) || !inUnit(t.maxWeight)) contradiction(p, 'weights must be within 0..1');
    if (t.minWeight.cmp(t.weight) > 0 || t.weight.cmp(t.maxWeight) > 0) contradiction(p, 'requires min_weight <= weight <= max_weight', { instrument_id: t.instrumentId });
  }
  if (!inUnit(c.cashTargetWeight)) contradiction('cash_target_weight', 'must be within 0..1');
  if (c.cashMinWeight !== null && (!inUnit(c.cashMinWeight) || c.cashMinWeight.cmp(c.cashTargetWeight) > 0)) {
    contradiction('cash_min_weight', 'requires 0 <= cash_min_weight <= cash_target_weight');
  }
  const r = c.rebalance;
  if (r.band.sign() <= 0 || r.band.cmp(ONE) > 0) contradiction('rebalance.band', 'must be within (0, 1]');
  if (!inUnit(r.turnoverCap)) contradiction('rebalance.turnover_cap', 'must be within 0..1');
  if (r.minTradeAmount.sign() < 0) contradiction('rebalance.min_trade_amount', 'must be >= 0');
  if (c.costPerShare.sign() < 0) contradiction('cost.per_share', 'must be >= 0');
  if (c.cashFloor.sign() < 0) contradiction('cash_floor', 'must be >= 0');
  if (c.maxOrderAmount.sign() <= 0) contradiction('max_order_amount', 'must be > 0');
  if (c.validFrom >= c.validUntil) contradiction('valid_until', 'must be after valid_from');
}

/** 종목 카탈로그 검사: 정책의 모든 종목이 지원 종목이고 sleeve 통화와 같아야 한다. */
export function assertPolicyInstruments(c: PolicyContent, catalog: InstrumentCatalog): void {
  for (const id of c.universe) {
    const inst = catalog.requireEligible(id);
    if (inst.currency !== c.sleeveCurrency) {
      throw new DomainError('CURRENCY_MISMATCH', `instrument ${id} is ${String(inst.currency)}, policy sleeve is ${c.sleeveCurrency}`, { instrument_id: id });
    }
  }
}

/** 상태 검사: 현금 하한이 sleeve의 총 현금(결제 + 미결제)보다 크면 적용할 수 없다. */
export function assertCashFloorWithinCash(c: PolicyContent, totalCash: Decimal): void {
  if (c.cashFloor.cmp(totalCash) > 0) {
    throw new DomainError('POLICY_CASH_FLOOR_EXCEEDS_CASH', 'cash_floor is larger than the total cash', {
      cash_floor: c.cashFloor.normalized(),
      total_cash: totalCash.normalized(),
      currency: c.sleeveCurrency,
    });
  }
}

// ------------------------------------------------------------------ 표현 · hash

/** hash와 JSON 응답의 공통 원형. Decimal은 인스턴스로 두어 canonical JSON이 정규화한다. */
export function policyCanonical(c: PolicyContent): Record<string, unknown> {
  return {
    schema_version: 1,
    account_id: c.accountId,
    sleeve_currency: c.sleeveCurrency,
    objective: c.objective,
    universe: [...c.universe],
    targets: c.targets.map((t) => ({ instrument_id: t.instrumentId, weight: t.weight, min_weight: t.minWeight, max_weight: t.maxWeight })),
    cash_target_weight: c.cashTargetWeight,
    ...(c.cashMinWeight === null ? {} : { cash_min_weight: c.cashMinWeight }),
    cash_floor: c.cashFloor,
    rebalance: {
      mode: c.rebalance.mode,
      band: c.rebalance.band,
      turnover_cap: c.rebalance.turnoverCap,
      turnover_cap_action: c.rebalance.turnoverCapAction,
      min_trade_amount: c.rebalance.minTradeAmount,
    },
    cost: { model: 'PER_SHARE', per_share: c.costPerShare },
    quantity_reduction: c.quantityReduction,
    max_order_amount: c.maxOrderAmount,
    valid_from: formatInstant(c.validFrom),
    valid_until: formatInstant(c.validUntil),
  };
}

/** 같은 경제 내용이면 같은 hash다(키 순서·"0.45"/"0.450" 표기와 무관). */
export function policyContentHash(c: PolicyContent): string {
  return economicHash(policyCanonical(c));
}

/** 계약 PolicyContent 모양의 JSON(Decimal은 문자열). `parsePolicyContent`로 다시 읽으면 같은 hash가 나온다. */
export function policyToJson(c: PolicyContent): Record<string, unknown> {
  return JSON.parse(JSON.stringify(policyCanonical(c))) as Record<string, unknown>;
}

// ------------------------------------------------------------------ 변경 diff · 영향

export interface PolicyFieldChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

function flatten(v: unknown, path: string, out: Map<string, string>): void {
  if (v instanceof Decimal) {
    out.set(path, v.normalized());
  } else if (Array.isArray(v)) {
    if (path === 'targets') {
      for (const t of v as { instrument_id: string }[]) flatten(t, `targets[${t.instrument_id}]`, out);
    } else out.set(path, v.map(String).join(','));
  } else if (isPlainObject(v)) {
    for (const [k, x] of Object.entries(v)) flatten(x, path === '' ? k : `${path}.${k}`, out);
  } else out.set(path, String(v));
}

/** 변경 전후 필드 diff. 이전 버전이 없으면(첫 정책) 모든 필드가 before=null이다. */
export function diffPolicy(before: PolicyContent | null, after: PolicyContent): PolicyFieldChange[] {
  const b = new Map<string, string>();
  const a = new Map<string, string>();
  if (before !== null) flatten(policyCanonical(before), '', b);
  flatten(policyCanonical(after), '', a);
  const paths = [...new Set([...b.keys(), ...a.keys()])].sort(cmpStr);
  const changes: PolicyFieldChange[] = [];
  for (const path of paths) {
    const x = b.get(path) ?? null;
    const y = a.get(path) ?? null;
    if (x !== y) changes.push({ path, before: x, after: y });
  }
  return changes;
}

/** 새 버전을 적용하면 영향받는 것들(ID 목록). 후보·승인은 INVALIDATED, 주문·예약은 보존된다. */
export interface PolicyImpact {
  readonly activeCandidates: readonly string[];
  readonly liveApprovals: readonly string[];
  readonly acceptedOrders: readonly string[];
  readonly activeReservations: readonly string[];
}

export function buildImpact(parts: { activeCandidates: readonly string[]; liveApprovals: readonly string[]; acceptedOrders: readonly string[]; activeReservations: readonly string[] }): PolicyImpact {
  const sorted = (xs: readonly string[]): string[] => [...new Set(xs)].sort(cmpStr);
  return Object.freeze({
    activeCandidates: Object.freeze(sorted(parts.activeCandidates)),
    liveApprovals: Object.freeze(sorted(parts.liveApprovals)),
    acceptedOrders: Object.freeze(sorted(parts.acceptedOrders)),
    activeReservations: Object.freeze(sorted(parts.activeReservations)),
  });
}

/** `qh policy apply --confirm-impact`가 대조하는 값. 새 정책 내용·이전 버전·영향 목록이 하나라도 달라지면 달라진다. */
export function impactHash(nextPolicyHash: string, supersedesVersionId: string | null, impact: PolicyImpact): string {
  return economicHash({
    next_policy_hash: nextPolicyHash,
    supersedes_version_id: supersedesVersionId,
    active_candidates: [...impact.activeCandidates],
    live_approvals: [...impact.liveApprovals],
    accepted_orders: [...impact.acceptedOrders],
    active_reservations: [...impact.activeReservations],
  });
}

// ------------------------------------------------------------------ 버전

export interface PolicyChangeRecord {
  readonly impact: PolicyImpact;
  readonly impactHash: string;
  readonly appliedAt: Instant;
  readonly diff: readonly PolicyFieldChange[];
}

/** 불변 정책 버전. 한 번 만들면 바뀌지 않는다(활성 여부는 저장소가 따로 안다). */
export interface PolicyVersion {
  readonly policyVersionId: string;
  readonly policyId: string;
  readonly accountId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly content: PolicyContent;
  readonly supersedesVersionId: string | null;
  readonly createdAt: Instant;
  readonly change: PolicyChangeRecord | null;
}

export const policyIdOf = (accountId: string): string => `POL-${accountId}`;
export const policyVersionIdOf = (accountId: string, version: number): string => `${policyIdOf(accountId)}-v${version}`;

export function createPolicyVersion(args: { previous: PolicyVersion | null; content: PolicyContent; now: Instant; change: PolicyChangeRecord | null }): PolicyVersion {
  const version = (args.previous?.version ?? 0) + 1;
  return Object.freeze({
    policyVersionId: policyVersionIdOf(args.content.accountId, version),
    policyId: policyIdOf(args.content.accountId),
    accountId: args.content.accountId,
    version,
    contentHash: policyContentHash(args.content),
    content: args.content,
    supersedesVersionId: args.previous?.policyVersionId ?? null,
    createdAt: args.now,
    change: args.change === null ? null : Object.freeze(args.change),
  });
}

/** 저장된 버전이 같은 hash로 재현되는가(과거 버전 재현, PF-16). */
export function reproducesHash(v: PolicyVersion): boolean {
  return policyContentHash(parsePolicyContent(policyToJson(v.content))) === v.contentHash;
}

// ------------------------------------------------------------------ 승인과 정책 버전

export type ApprovalPolicyCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 'INVALIDATED'; readonly code: 'APPROVAL_POLICY_VERSION_STALE' | 'POLICY_NOT_ACTIVE' };

/** 승인이 묶인 정책 버전이 지금 활성 버전과 같을 때만 제출할 수 있다. 다르면 승인은 INVALIDATED다(자동 재승인 없음). */
export function checkApprovalPolicyVersion(approvalPolicyVersionId: string, activePolicyVersionId: string | null): ApprovalPolicyCheck {
  if (activePolicyVersionId === null) return { ok: false, status: 'INVALIDATED', code: 'POLICY_NOT_ACTIVE' };
  if (approvalPolicyVersionId !== activePolicyVersionId) return { ok: false, status: 'INVALIDATED', code: 'APPROVAL_POLICY_VERSION_STALE' };
  return { ok: true };
}
