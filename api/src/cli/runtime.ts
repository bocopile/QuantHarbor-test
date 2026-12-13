// 보호 CLI가 쓰는 실행 환경 조립: 저장소(PostgreSQL 또는 시험용 memory) + OMS + 합성 브로커 + 가상 시계.
// CLI는 호출마다 새 프로세스이므로 시계는 DB(qh.clock_state)에서 읽고 바꿀 때 다시 쓴다(ADR-06).
import { MemoryBrokerDocStore, SyntheticBroker, type BrokerDocStore } from '../adapters/broker/synthetic.ts';
import { MemoryOms } from '../adapters/memory/oms.ts';
import { seedCoreV1 } from '../adapters/memory/seed.ts';
import { MemoryStore, sha256OfToken } from '../adapters/memory/store.ts';
import { PgBrokerDocStore, PgOms } from '../adapters/pg/oms.ts';
import { OWNER_PRINCIPAL_ID, seedCoreV1Pg } from '../adapters/pg/seed.ts';
import { PgStore } from '../adapters/pg/store.ts';
import { reject, settleAtOf, type ExecDeps } from '../app/exec-common.ts';
import type { OmsStore } from '../app/oms-ports.ts';
import { formatInstant, VirtualClock, type Instant } from '../domain/clock.ts';
import { Decimal } from '../domain/decimal.ts';
import type { QuoteObservation } from '../domain/market-data.ts';
import { loadCoreV1, type CoreV1 } from '../fixtures/core-v1.ts';
import { SYSTEM_ACTOR } from '../app/exec-common.ts';

export interface Runtime {
  readonly kind: 'memory' | 'postgres';
  readonly deps: ExecDeps;
  readonly oms: OmsStore;
  readonly broker: SyntheticBroker;
  readonly core: CoreV1;
  readonly clock: VirtualClock;
  putQuote(o: QuoteObservation): Promise<void>;
  /** 가상 시계를 옮기고 영속 저장한다. 뒤로 갈 수 없다. */
  setClock(ms: Instant): Promise<void>;
  /** 빈 저장소에 core-v1 fixture를 심는다(계좌·원장 baseline·시세·세션 STOPPED·브로커 시작 잔고). 이미 계좌가 있으면 false. */
  initFixture(opts: { ownerTokenSha256: string; viewerToken?: string }): Promise<boolean>;
  close(): Promise<void>;
}

function build(kind: 'memory' | 'postgres', store: MemoryStore | PgStore, oms: OmsStore, docs: BrokerDocStore, core: CoreV1, clock: VirtualClock): Runtime {
  // 브로커는 deps(달력)가 필요하고 deps는 브로커가 필요하다 — 결제 시각 함수가 deps를 나중에 읽는다.
  const holder: { deps?: ExecDeps } = {};
  const broker = new SyntheticBroker(docs, oms, clock, (instrumentId, filledAt) =>
    settleAtOf({ catalog: core.catalog, calendar: core.calendar }, instrumentId, filledAt),
  );
  const deps: ExecDeps = { store, catalog: core.catalog, settings: core.settings, clock, calendar: core.calendar, oms, broker };
  holder.deps = deps;

  const rt: Runtime = {
    kind,
    deps,
    oms,
    broker,
    core,
    clock,
    putQuote: (o) => (store instanceof MemoryStore ? Promise.resolve(store.putQuote(o)) : store.putQuote(o)),
    setClock: async (ms) => {
      if (ms < clock.now()) throw reject('CLOCK_INVALID_INSTANT', 'the virtual clock cannot go backwards');
      clock.set(formatInstant(ms));
      await oms.setClockState(ms);
    },
    initFixture: async ({ ownerTokenSha256, viewerToken }) => {
      if ((await store.accounts()).length > 0) return false;
      const now = core.initialClock;
      if (store instanceof MemoryStore) {
        await seedCoreV1(store, deps, core, viewerToken === undefined ? {} : { viewerToken });
        store.addPrincipal(ownerTokenSha256, { principalId: OWNER_PRINCIPAL_ID, role: 'OWNER', accountIds: new Set((await store.accounts()).map((a) => a.accountId)) });
      } else {
        await seedCoreV1Pg(store, deps, core, { ownerTokenSha256, ...(viewerToken === undefined ? {} : { viewerToken }) });
      }
      for (const a of core.raw.accounts) {
        const cash = a.cash as Record<string, string>;
        await broker.seedAccount(a.account_id, {
          cash: Object.fromEntries(Object.entries(cash).map(([c, v]) => [c, { settled: Decimal.parse(v).toString(), unsettled: '0' }])),
          positions: a.positions as Record<string, string>,
        });
      }
      await oms.setClockState(now);
      await oms.transact((tx) => tx.setSession({ status: 'STOPPED', reasonCode: 'INITIAL_STATE', changedBy: 'SYSTEM', changedAt: now }));
      return true;
    },
    close: async () => {
      if (store instanceof PgStore) await store.close();
    },
  };
  return rt;
}

/** DB 없이 도는 시험용 실행 환경. 한 프로세스 안에서만 상태가 유지된다. */
export function openMemoryRuntime(): Runtime {
  const core = loadCoreV1();
  const store = new MemoryStore();
  const oms = new MemoryOms(store);
  return build('memory', store, oms, new MemoryBrokerDocStore(), core, new VirtualClock(formatInstant(core.initialClock)));
}

/** PostgreSQL 실행 환경. 저장된 가상 시계를 읽고, 제출 중이던 주문을 UNKNOWN으로 바꾼다(재시작 복구). 표는 만들지 않는다. */
export async function openPgRuntime(url: string, options: { max?: number } = {}): Promise<Runtime> {
  const core = loadCoreV1();
  const store = PgStore.connect(url, options.max === undefined ? {} : { max: options.max });
  const oms = new PgOms(store);
  const saved = await oms.clockState();
  const clock = new VirtualClock(formatInstant(saved ?? core.initialClock));
  const rt = build('postgres', store, oms, new PgBrokerDocStore(store.pool), core, clock);
  await oms.recoverInterrupted(clock.now());
  return rt;
}

export { SYSTEM_ACTOR, sha256OfToken };
