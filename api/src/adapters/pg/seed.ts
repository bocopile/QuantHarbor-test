// fixture core-v1을 PostgreSQL 저장소에 심는다(memory seed와 같은 경로: baseline은 실제 유스케이스 ingestLedgerEvent로 넣는다).
// 다시 실행해도 안전하다: 계좌·주체는 이미 있으면 건너뛰고, baseline 사건은 같은 event_id라 효과 0(DUPLICATE)이다.
// 마이그레이션은 하지 않는다 — 표는 npm run migrate가 먼저 만들어 두어야 한다.
import { FIXTURE_SOURCE, VIEWER_TOKEN_RE } from '../memory/seed.ts';
import { sha256OfToken } from '../memory/store.ts';
import { ingestLedgerEvent, type AppDeps } from '../../app/services.ts';
import { formatInstant } from '../../domain/clock.ts';
import { Decimal, parseCurrency, type CurrencyCode } from '../../domain/decimal.ts';
import type { CoreV1 } from '../../fixtures/core-v1.ts';
import type { PgStore } from './store.ts';

export interface PgSeedOptions {
  /** 시드 계좌의 소유자(OWNER) 토큰의 sha256. 원문은 이 함수가 보지 않는다. */
  readonly ownerTokenSha256: string;
  /** 시드 계좌 전부를 읽는 VIEWER 토큰 원문(미리보기 공용 값 등). sha256만 저장한다. */
  readonly viewerToken?: string;
}

export const OWNER_PRINCIPAL_ID = 'PRN-OWNER-CORE-V1';
export const VIEWER_PRINCIPAL_ID = 'PRN-PREVIEW-VIEWER';

export async function seedCoreV1Pg(store: PgStore, deps: AppDeps, core: CoreV1, options: PgSeedOptions): Promise<void> {
  const now = core.initialClock;
  const at = formatInstant(now);
  for (const i of core.catalog.list()) await store.upsertInstrument(i);
  await store.addPrincipal(OWNER_PRINCIPAL_ID, 'OWNER', options.ownerTokenSha256, now);

  const accountIds: string[] = [];
  for (const a of core.raw.accounts) {
    const cash = a.cash as Readonly<Record<string, string>>;
    const floor = a.cash_floor as Readonly<Record<string, string>>;
    const reserved = a.reserved as Readonly<Record<string, string>>;
    for (const amount of Object.values(reserved)) {
      // 예약은 주문(M4)이 만든다. fixture가 0이 아닌 예약을 요구하면 심을 방법이 없으므로 조용히 무시하지 않는다.
      if (!Decimal.parse(amount).isZero()) throw new RangeError(`fixture reserved cash for ${a.account_id} must be zero for the PostgreSQL seed`);
    }
    const currencies: CurrencyCode[] = Object.keys(cash).map(parseCurrency);
    await store.addAccount(
      {
        accountId: a.account_id,
        displayName: `${a.account_id} (${a.scenario})`,
        currencies,
        cashFloor: Object.fromEntries(Object.entries(floor).map(([c, v]) => [parseCurrency(c), Decimal.parse(v)])),
      },
      OWNER_PRINCIPAL_ID,
      now,
    );
    accountIds.push(a.account_id);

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
    for (const [instrumentId, mark] of Object.entries(a.marks as Readonly<Record<string, { amount: string; currency: string }>>)) {
      if ((await store.quote(instrumentId)) !== undefined) continue;
      await store.putQuote({
        instrumentId,
        sourceId: FIXTURE_SOURCE,
        fetch: 'OK',
        rows: 1,
        complete: true,
        price: Decimal.parse(mark.amount),
        asOf: now,
        receivedAt: now,
      });
    }
  }

  const token = options.viewerToken;
  if (token !== undefined) {
    if (!VIEWER_TOKEN_RE.test(token)) throw new RangeError('viewer token must match ^[A-Za-z0-9._-]{32,128}$');
    await store.addPrincipal(VIEWER_PRINCIPAL_ID, 'VIEWER', sha256OfToken(token), now);
    await store.grantAccounts(VIEWER_PRINCIPAL_ID, accountIds);
  }
}
