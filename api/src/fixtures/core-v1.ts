// M0 동결 fixture core-v1을 domain 객체로 읽는다. JSON 읽기는 domain 밖(여기)에서 한다.
import raw from '../../fixtures/core-v1.json' with { type: 'json' };
import { MarketCalendar } from '../domain/calendar.ts';
import { parseInstant, parseTimeSettings, type Instant, type TimeSettings } from '../domain/clock.ts';
import { InstrumentCatalog } from '../domain/instruments.ts';
import { assertSchemaVersion } from '../domain/validate.ts';

export interface CoreV1 {
  readonly raw: typeof raw;
  readonly catalog: InstrumentCatalog;
  readonly calendar: MarketCalendar;
  readonly settings: TimeSettings;
  readonly initialClock: Instant;
}

export function loadCoreV1(): CoreV1 {
  assertSchemaVersion(raw, 'core-v1');
  return {
    raw,
    catalog: InstrumentCatalog.fromJson(raw.instruments),
    calendar: MarketCalendar.fromJson(raw.calendar),
    settings: parseTimeSettings(raw.settings),
    initialClock: parseInstant(raw.initial_clock),
  };
}
