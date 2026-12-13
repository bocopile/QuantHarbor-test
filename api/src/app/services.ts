// 유스케이스: 원장 적재(멱등·충돌), 외부 입출금 관측, 대사 실행, 자산 조회. 규칙은 domain에 있고 여기는 조립만 한다.
import type { MarketCalendar } from '../domain/calendar.ts';
import { formatInstant, type Instant, type TimeSettings } from '../domain/clock.ts';
import { Decimal, type CurrencyCode } from '../domain/decimal.ts';
import { DomainError } from '../domain/errors.ts';
import type { InstrumentCatalog } from '../domain/instruments.ts';
import { decideIngest, parseCashflowObservation, parseLedgerEvent, replay, type LedgerEvent, type NewLedgerEvent } from '../domain/ledger.ts';
import { classifyQuote, type QuoteView } from '../domain/market-data.ts';
import { reconcile, type ReconResult, type ReconStatus } from '../domain/reconciliation.ts';
import { valueAccount, WEIGHT_SCALE, type AccountValuation } from '../domain/valuation.ts';
import type { LedgerState } from '../domain/ledger.ts';
import type { AccountRecord, Clock, Store } from './ports.ts';

export interface AppDeps {
  readonly store: Store;
  readonly catalog: InstrumentCatalog;
  readonly settings: TimeSettings;
  readonly clock: Clock;
  /** 후보 생성이 정규장 종료·결제 시각을 계산하는 합성 달력. */
  readonly calendar: MarketCalendar;
}

/** 계좌가 없다. HTTP에서는 404다. */
export class NotFoundError extends Error {
  constructor(what: string) {
    super(`not found: ${what}`);
    this.name = 'NotFoundError';
  }
}

async function requireAccount(deps: AppDeps, accountId: string): Promise<AccountRecord> {
  const a = await deps.store.account(accountId);
  if (a === undefined) throw new NotFoundError('account');
  return a;
}

// ------------------------------------------------------------------ 원장 적재

export interface IngestResult {
  /** APPENDED = 새로 붙었다. DUPLICATE = 같은 사건이라 효과 없이 기존 사건을 돌려준다. */
  readonly outcome: 'APPENDED' | 'DUPLICATE';
  readonly event: LedgerEvent;
}

async function append(deps: AppDeps, account: AccountRecord, event: NewLedgerEvent): Promise<IngestResult> {
  if (!account.currencies.includes(event.currency)) {
    throw new DomainError('CURRENCY_MISMATCH', `account does not use ${event.currency}`, { currency: event.currency });
  }
  const out = await deps.store.appendLedger(account.accountId, (existing, reservations) =>
    decideIngest(existing, event, { reserved: reservations.cash, cashFloor: account.cashFloor }),
  );
  return { outcome: out.created ? 'APPENDED' : 'DUPLICATE', event: out.event };
}

/** 원장 사건 하나를 받는다(계좌 import의 baseline 포함). 같은 사건은 효과 1회, 같은 ID 다른 내용은 거부. */
export async function ingestLedgerEvent(deps: AppDeps, accountId: string, raw: unknown): Promise<IngestResult> {
  const account = await requireAccount(deps, accountId);
  const event = parseLedgerEvent(accountId, raw, { catalog: deps.catalog, now: deps.clock.now() });
  return append(deps, account, event);
}

/** 합성 외부 입금·출금 관측을 받는다. 불완전한 관측은 OBSERVATION_INCOMPLETE로 거부하고 아무것도 붙이지 않는다. */
export async function observeCashflow(deps: AppDeps, accountId: string, raw: unknown): Promise<IngestResult> {
  const account = await requireAccount(deps, accountId);
  const event = parseCashflowObservation(accountId, raw, { catalog: deps.catalog, now: deps.clock.now() });
  return append(deps, account, event);
}

// ------------------------------------------------------------------ 대사

/** 원장 재생 결과를 합성 브로커 관측과 비교하고 결과를 남긴다. 관측이 없으면 PROVISIONAL이다. */
export async function runReconciliation(deps: AppDeps, accountId: string): Promise<ReconResult> {
  await requireAccount(deps, accountId);
  const ledger = replay(await deps.store.ledgerAll(accountId));
  const broker = await deps.store.brokerObservation(accountId);
  const result = reconcile(accountId, ledger, broker, deps.clock.now());
  await deps.store.saveReconciliation(result);
  return result;
}

// ------------------------------------------------------------------ 자산 조회

export interface ReasonView {
  readonly code: string;
  readonly message: string;
  readonly nextAction: string | null;
  readonly detail: Readonly<Record<string, string>>;
}

export interface ReconView {
  /** 저장된 대사 결과. 그 뒤 원장이 바뀌었으면 READY라도 PROVISIONAL로 낮춘다(옛 대사는 지금 상태의 확정이 아니다). */
  readonly state: ReconStatus | 'UNKNOWN';
  readonly reconId: string | null;
  readonly runAt: string | null;
  readonly stale: boolean;
}

export interface AssetsView {
  readonly account: AccountRecord;
  readonly valuation: AccountValuation;
  readonly reconciliation: ReconView;
  readonly blockingReasons: readonly ReasonView[];
  readonly ledgerSeq: number;
  /** 응답 봉투가 설명할 이유(대사 상태 쪽). */
  readonly envelopeReasons: readonly ReasonView[];
  readonly policy: PolicyOverlay | null;
}

const RECON_NEXT = '합성 브로커 조회가 완전한 상태에서 대사를 다시 실행하세요.';

export interface AccountSnapshot {
  readonly account: AccountRecord;
  readonly now: Instant;
  readonly ledger: LedgerState;
  readonly quotes: ReadonlyMap<string, QuoteView>;
  readonly valuation: AccountValuation;
}

/** 원장·예약·시세를 한 번 읽어 평가한다. 자산 조회와 후보 생성이 같은 계산을 쓴다. */
export async function snapshotAccount(
  deps: AppDeps,
  account: AccountRecord,
  options: { readonly extraInstruments?: readonly string[]; readonly cashFloor?: Readonly<Partial<Record<CurrencyCode, Decimal>>> } = {},
): Promise<AccountSnapshot> {
  const now = deps.clock.now();
  const events = await deps.store.ledgerAll(account.accountId);
  const ledger = replay(events);
  const [reservations, verifiedFx] = await Promise.all([deps.store.reservations(account.accountId), deps.store.verifiedFx()]);
  const quotes = new Map<string, QuoteView>();
  for (const id of [...ledger.positions.keys(), ...(options.extraInstruments ?? [])]) {
    if (!quotes.has(id)) quotes.set(id, classifyQuote(id, await deps.store.quote(id), now, deps.settings));
  }
  const valuation = valueAccount({
    currencies: account.currencies,
    ledger,
    reservedCash: reservations.cash,
    reservedQuantity: reservations.quantity,
    cashFloor: options.cashFloor ?? account.cashFloor,
    quotes,
    verifiedFx,
  });
  return { account, now, ledger, quotes, valuation };
}

/** 활성 정책이 있을 때 자산 조회가 보여 줄 목표·편차(비중 6자리). */
export interface PolicyOverlay {
  readonly policyVersionId: string;
  readonly currency: CurrencyCode;
  /** key(instrument_id 또는 CASH) → 목표와 편차. 실제 비중을 모르면 편차는 null. */
  readonly weights: ReadonlyMap<string, { readonly target: Decimal; readonly deviation: Decimal | null }>;
}

export async function loadAssets(deps: AppDeps, accountId: string): Promise<AssetsView> {
  const account = await requireAccount(deps, accountId);
  const history = await deps.store.policyHistory(accountId);
  const active = history.versions.find((v) => v.policyVersionId === history.activeVersionId);
  // 활성 정책이 있으면 그 sleeve 통화의 현금 하한은 정책이 정한다(ADR-08).
  const cashFloor = active === undefined ? account.cashFloor : { ...account.cashFloor, [active.content.sleeveCurrency]: active.content.cashFloor };
  const snap = await snapshotAccount(deps, account, { cashFloor });
  const { ledger, valuation } = snap;
  const latest = await deps.store.latestReconciliation(accountId);

  const stale = latest !== undefined && latest.ledgerSeq < ledger.lastSeq;
  const reconState: ReconView['state'] = latest === undefined ? 'UNKNOWN' : stale && latest.status === 'READY' ? 'PROVISIONAL' : latest.status;
  const reconciliation: ReconView = {
    state: reconState,
    reconId: latest?.reconId ?? null,
    runAt: latest === undefined ? null : formatInstant(latest.runAt),
    stale,
  };

  const envelopeReasons: ReasonView[] = [];
  const blocking: ReasonView[] = [];
  if (latest === undefined) {
    envelopeReasons.push({ code: 'RECONCILIATION_NOT_READY', message: '아직 대사를 실행하지 않았습니다.', nextAction: RECON_NEXT, detail: {} });
  } else {
    for (const r of latest.reasons) envelopeReasons.push({ code: r.code, message: r.message, nextAction: RECON_NEXT, detail: {} });
    if (stale) {
      envelopeReasons.push({
        code: 'RECONCILIATION_NOT_READY',
        message: '마지막 대사 뒤에 원장 사건이 더 들어와 지금 상태는 확정되지 않았습니다.',
        nextAction: RECON_NEXT,
        detail: { reason: 'LEDGER_ADVANCED_AFTER_RECON' },
      });
    }
  }
  if (reconState === 'BLOCKED') {
    blocking.push({ code: 'RECONCILIATION_BLOCKED', message: '대사에서 불일치가 발견되어 신규 제출을 막습니다.', nextAction: '불일치를 조사한 뒤 대사를 다시 실행하세요.', detail: {} });
  } else if (reconState !== 'READY') {
    blocking.push({ code: 'RECONCILIATION_NOT_READY', message: '대사가 확정(READY)이 아니어서 신규 제출을 막습니다.', nextAction: RECON_NEXT, detail: {} });
  }
  for (const p of valuation.positions) {
    if (p.quantity > 0n && p.quote.reasonCode !== null) {
      blocking.push({
        code: p.quote.reasonCode,
        message: `${p.instrumentId} 시세가 ${p.quote.state}라서 이 종목의 후보·제출을 만들지 않습니다.`,
        nextAction: '시세가 READY가 될 때까지 기다리세요.',
        detail: { instrument_id: p.instrumentId },
      });
    }
  }
  for (const c of valuation.cash) {
    if (c.cashFloor === null) {
      blocking.push({
        code: 'POLICY_NOT_ACTIVE',
        message: `${c.currency} 현금 하한을 정한 활성 정책이 없어 가용금을 알 수 없고 제출할 수 없습니다.`,
        nextAction: '정책을 적용하세요.',
        detail: { currency: c.currency },
      });
    }
  }

  let policy: PolicyOverlay | null = null;
  if (active !== undefined) {
    const sleeve = valuation.sleeves.find((x) => x.currency === active.content.sleeveCurrency);
    const targets = new Map<string, Decimal>(active.content.targets.map((t) => [t.instrumentId, t.weight]));
    targets.set('CASH', active.content.cashTargetWeight);
    const weights = new Map<string, { target: Decimal; deviation: Decimal | null }>();
    for (const [key, target] of targets) {
      const actual = sleeve?.weights.find((w) => w.key === key)?.actual;
      const shown = target.rescale(WEIGHT_SCALE, 'HALF_EVEN');
      weights.set(key, { target: shown, deviation: actual === undefined || actual.state !== 'READY' ? null : actual.value.sub(shown) });
    }
    policy = { policyVersionId: active.policyVersionId, currency: active.content.sleeveCurrency, weights };
  }

  return { account, valuation, reconciliation, blockingReasons: blocking, ledgerSeq: ledger.lastSeq, envelopeReasons, policy };
}

export async function listAccountSummaries(deps: AppDeps, allowed: ReadonlySet<string>): Promise<{ account: AccountRecord; reconciliation: ReconStatus | 'UNKNOWN' }[]> {
  const out: { account: AccountRecord; reconciliation: ReconStatus | 'UNKNOWN' }[] = [];
  for (const account of await deps.store.accounts()) {
    if (!allowed.has(account.accountId)) continue;
    const [latest, events] = await Promise.all([deps.store.latestReconciliation(account.accountId), deps.store.ledgerAll(account.accountId)]);
    const lastSeq = events.reduce((m, e) => Math.max(m, e.seq), 0);
    const stale = latest !== undefined && latest.ledgerSeq < lastSeq;
    out.push({ account, reconciliation: latest === undefined ? 'UNKNOWN' : stale && latest.status === 'READY' ? 'PROVISIONAL' : latest.status });
  }
  return out;
}
