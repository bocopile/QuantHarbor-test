// fixture core-v1을 메모리 저장소에 심는다: 계좌 baseline 원장 사건, 현금 하한·예약, 기준 시세, (선택) VIEWER 토큰.
// baseline은 실제 유스케이스(ingestLedgerEvent)로 넣는다 — 시험과 서버가 같은 검증 경로를 지난다.
import { ingestLedgerEvent, type AppDeps } from '../../app/services.ts';
import { formatInstant } from '../../domain/clock.ts';
import { Decimal, parseCurrency, type CurrencyCode } from '../../domain/decimal.ts';
import type { CoreV1 } from '../../fixtures/core-v1.ts';
import { MemoryStore, sha256OfToken } from './store.ts';

export const VIEWER_TOKEN_RE = /^[A-Za-z0-9._-]{32,128}$/;
export const FIXTURE_SOURCE = 'fixture:core-v1';

export interface SeedOptions {
  /** 시드 계좌 전부를 읽을 수 있는 VIEWER 토큰 원문(미리보기 공용 값 등). sha256만 저장한다. */
  readonly viewerToken?: string;
}

export async function seedCoreV1(store: MemoryStore, deps: AppDeps, core: CoreV1, options: SeedOptions = {}): Promise<void> {
  const at = formatInstant(core.initialClock);
  const accountIds = new Set<string>();

  for (const a of core.raw.accounts) {
    const cash = a.cash as Readonly<Record<string, string>>;
    const floor = a.cash_floor as Readonly<Record<string, string>>;
    const reserved = a.reserved as Readonly<Record<string, string>>;
    const currencies: CurrencyCode[] = Object.keys(cash).map(parseCurrency);
    store.addAccount({
      accountId: a.account_id,
      displayName: `${a.account_id} (${a.scenario})`,
      currencies,
      cashFloor: Object.fromEntries(Object.entries(floor).map(([c, v]) => [parseCurrency(c), Decimal.parse(v)])),
    });
    accountIds.add(a.account_id);

    for (const [cur, amount] of Object.entries(cash)) {
      await ingestLedgerEvent(deps, a.account_id, {
        event_id: `BASE-${a.account_id}-CASH-${cur}`,
        event_type: 'BASELINE_CASH',
        currency: cur,
        settled_cash_delta: amount,
        economic_at: at,
        source_ref: FIXTURE_SOURCE,
      });
    }
    for (const [instrumentId, qty] of Object.entries(a.positions as Readonly<Record<string, string>>)) {
      const currency = deps.catalog.get(instrumentId)?.currency;
      if (currency === null || currency === undefined) throw new RangeError(`fixture position ${instrumentId} has no currency`);
      await ingestLedgerEvent(deps, a.account_id, {
        event_id: `BASE-${a.account_id}-POS-${instrumentId}`,
        event_type: 'BASELINE_POSITION',
        currency,
        instrument_id: instrumentId,
        quantity_delta: qty,
        economic_at: at,
        source_ref: FIXTURE_SOURCE,
      });
    }
    for (const [cur, amount] of Object.entries(reserved)) store.setCashReservation(a.account_id, parseCurrency(cur), Decimal.parse(amount));

    for (const [instrumentId, mark] of Object.entries(a.marks as Readonly<Record<string, { amount: string; currency: string }>>)) {
      if ((await store.quote(instrumentId)) !== undefined) continue;
      store.putQuote({
        instrumentId,
        sourceId: FIXTURE_SOURCE,
        fetch: 'OK',
        rows: 1,
        complete: true,
        price: Decimal.parse(mark.amount),
        asOf: core.initialClock,
        receivedAt: core.initialClock,
      });
    }
  }

  const token = options.viewerToken;
  if (token !== undefined) {
    if (!VIEWER_TOKEN_RE.test(token)) throw new RangeError('viewer token must match ^[A-Za-z0-9._-]{32,128}$');
    store.addPrincipal(sha256OfToken(token), { principalId: 'PRN-PREVIEW-VIEWER', role: 'VIEWER', accountIds });
  }
}
