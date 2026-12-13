// 메모리 OMS가 쓰는 상태(MemoryStore가 들고 있다). 값은 바꾸지 않고 통째로 갈아 끼우므로 스냅샷은 컨테이너만 복사하면 된다.
import type {
  AttemptRow,
  AuditRow,
  BrokerCallRow,
  BrokerOrderRow,
  CancelRow,
  FillRow,
  IntentRow,
  OutboxRow,
  ReportRow,
  ReservationEventRow,
  ReservationRow,
  SessionRow,
} from '../../app/oms-ports.ts';
import type { Instant } from '../../domain/clock.ts';

export interface MemoryOmsState {
  session: SessionRow | undefined;
  clock: Instant | undefined;
  generation: Map<string, number>;
  intents: Map<string, IntentRow>;
  reservations: Map<string, ReservationRow>;
  reservationEvents: Map<string, ReservationEventRow[]>;
  attempts: Map<string, AttemptRow>;
  brokerOrders: Map<string, BrokerOrderRow>;
  fills: Map<string, FillRow>;
  cancels: Map<string, CancelRow[]>;
  outbox: OutboxRow[];
  audits: AuditRow[];
  brokerCalls: BrokerCallRow[];
  reports: ReportRow[];
}

export function newOmsState(): MemoryOmsState {
  return {
    session: undefined,
    clock: undefined,
    generation: new Map(),
    intents: new Map(),
    reservations: new Map(),
    reservationEvents: new Map(),
    attempts: new Map(),
    brokerOrders: new Map(),
    fills: new Map(),
    cancels: new Map(),
    outbox: [],
    audits: [],
    brokerCalls: [],
    reports: [],
  };
}

export function cloneOmsState(s: MemoryOmsState): MemoryOmsState {
  return {
    session: s.session,
    clock: s.clock,
    generation: new Map(s.generation),
    intents: new Map(s.intents),
    reservations: new Map(s.reservations),
    reservationEvents: new Map([...s.reservationEvents].map(([k, v]) => [k, [...v]])),
    attempts: new Map(s.attempts),
    brokerOrders: new Map(s.brokerOrders),
    fills: new Map(s.fills),
    cancels: new Map([...s.cancels].map(([k, v]) => [k, [...v]])),
    outbox: [...s.outbox],
    audits: [...s.audits],
    brokerCalls: [...s.brokerCalls],
    reports: [...s.reports],
  };
}
