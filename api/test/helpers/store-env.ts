// 저장소 포트 시험 환경: memory와 PostgreSQL이 같은 입구(Env)를 내놓아 같은 시나리오를 돌린다.
// 쓰기는 포트 밖의 시드·시험용 입구(Writer)와 유스케이스로만 한다. 읽기는 HTTP GET과 포트로 본다.
import { MemoryStore, sha256OfToken } from '../../src/adapters/memory/store.ts';
import type { AccountRecord, Store } from '../../src/app/ports.ts';
import { ingestLedgerEvent, type AppDeps } from '../../src/app/services.ts';
import type { FxRate } from '../../src/domain/decimal.ts';
import type { QuoteObservation } from '../../src/domain/market-data.ts';
import type { BrokerObservation } from '../../src/domain/reconciliation.ts';
import type { CoreV1 } from '../../src/fixtures/core-v1.ts';
import type { VirtualClock } from '../../src/domain/clock.ts';
import { makeHarness, VIEWER_TOKEN, type Res } from './app.ts';

/** 포트 밖 입구. 두 저장소가 같은 모양으로 받는다(PostgreSQL은 append-only라 "지우기"는 없다). */
export interface Writer {
  /** 계좌를 만들고 공용 VIEWER가 읽을 수 있게 한다. */
  addAccount(account: AccountRecord): Promise<void>;
  putQuote(observation: QuoteObservation): Promise<void>;
  addVerifiedFx(rate: FxRate): Promise<void>;
  setBrokerObservation(accountId: string, observation: BrokerObservation): Promise<void>;
  /** 토큰 원문은 여기서 sha256으로만 바꿔 저장한다. */
  addViewer(principalId: string, token: string, accountIds: readonly string[]): Promise<void>;
  revokeViewer(principalId: string, token: string): Promise<void>;
}

export interface Env {
  readonly kind: 'memory' | 'postgres';
  readonly core: CoreV1;
  readonly store: Store;
  readonly deps: AppDeps;
  readonly clock: VirtualClock;
  readonly writer: Writer;
  readonly viewerToken: string;
  get(url: string, token?: string | null): Promise<Res>;
  ingest(accountId: string, raw: unknown): ReturnType<typeof ingestLedgerEvent>;
  close(): Promise<void>;
}

export async function makeMemoryEnv(): Promise<Env> {
  const h = await makeHarness();
  const store: MemoryStore = h.store;
  const writer: Writer = {
    addAccount: (account) => {
      store.addAccount(account);
      store.grantAccounts(sha256OfToken(VIEWER_TOKEN), [account.accountId]);
      return Promise.resolve();
    },
    putQuote: (o) => {
      store.putQuote(o);
      return Promise.resolve();
    },
    addVerifiedFx: (r) => {
      store.addVerifiedFx(r);
      return Promise.resolve();
    },
    setBrokerObservation: (accountId, o) => {
      store.setBrokerObservation(accountId, o);
      return Promise.resolve();
    },
    addViewer: (principalId, token, accountIds) => {
      store.addPrincipal(sha256OfToken(token), { principalId, role: 'VIEWER', accountIds: new Set(accountIds) });
      return Promise.resolve();
    },
    revokeViewer: (_principalId, token) => {
      store.revokePrincipal(sha256OfToken(token));
      return Promise.resolve();
    },
  };
  return {
    kind: 'memory',
    core: h.core,
    store,
    deps: h.deps,
    clock: h.clock,
    writer,
    viewerToken: VIEWER_TOKEN,
    get: (url, token) => h.get(url, token),
    ingest: (accountId, raw) => h.ingest(accountId, raw),
    close: () => Promise.resolve(),
  };
}

