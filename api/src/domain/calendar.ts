// 합성 정규장 달력(FR-05, AC-5, ADR-06). 실제 거래소 달력이 아니다.
// 정규장은 [개장, 종료) — 개장 정각은 허용, 종료 정각은 불허.
import { DomainError, type DomainErrorCode } from './errors.ts';
import { addDays, formatInstant, parseLocalDate, toZoned, weekdayOf, zonedToInstant, type Instant } from './clock.ts';
import { assertExactKeys } from './validate.ts';

export type Market = 'US' | 'KR';
export type SessionType = 'REGULAR' | 'EARLY_CLOSE' | 'HOLIDAY' | 'NON_TRADING_DAY';

type ClosedCode = Extract<
  DomainErrorCode,
  'MARKET_CLOSED_OUTSIDE_SESSION' | 'MARKET_HOLIDAY' | 'MARKET_CLOSED_EARLY_CLOSE' | 'CALENDAR_DATE_UNSUPPORTED'
>;

export type SessionCheck =
  | { readonly open: true; readonly market: Market; readonly date: string; readonly sessionType: 'REGULAR' | 'EARLY_CLOSE'; readonly openAt: Instant; readonly closeAt: Instant }
  | { readonly open: false; readonly market: Market; readonly date: string; readonly code: ClosedCode; readonly detail: string };

export interface SessionDay {
  readonly market: Market;
  readonly date: string;
  readonly sessionType: SessionType;
  readonly openAt: Instant | null;
  readonly closeAt: Instant | null;
}

interface MarketRule {
  readonly timeZone: string;
  readonly open: string;
  readonly close: string;
  readonly firstDate: string;
  readonly lastDate: string;
  readonly holidays: ReadonlySet<string>;
  readonly earlyCloses: ReadonlyMap<string, string>;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function bad(field: string, msg: string): never {
  throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', `calendar: ${msg}`, { field });
}
function str(v: unknown, field: string): string {
  if (typeof v !== 'string') return bad(field, `${field} must be a string`);
  return v;
}
function hhmm(v: unknown, field: string): string {
  const s = str(v, field);
  if (!HHMM.test(s)) return bad(field, `${field} must be HH:mm`);
  return s;
}

function parseRule(raw: unknown, name: string): MarketRule {
  const o = assertExactKeys(raw, ['time_zone', 'open', 'close', 'first_date', 'last_date', 'holidays', 'early_closes']);
  const timeZone = str(o['time_zone'], `${name}.time_zone`);
  const open = hhmm(o['open'], `${name}.open`);
  const close = hhmm(o['close'], `${name}.close`);
  const firstDate = str(o['first_date'], `${name}.first_date`);
  const lastDate = str(o['last_date'], `${name}.last_date`);
  parseLocalDate(firstDate);
  parseLocalDate(lastDate);
  if (firstDate > lastDate) bad(`${name}.first_date`, 'first_date after last_date');
  if (open >= close) bad(`${name}.open`, 'open must be before close');
  const holidaysRaw = o['holidays'];
  if (!Array.isArray(holidaysRaw)) return bad(`${name}.holidays`, 'holidays must be an array');
  const holidays = new Set<string>();
  for (const h of holidaysRaw) {
    const hs = str(h, `${name}.holidays`);
    parseLocalDate(hs);
    holidays.add(hs);
  }
  const earlyRaw = o['early_closes'];
  if (earlyRaw === null || typeof earlyRaw !== 'object' || Array.isArray(earlyRaw)) return bad(`${name}.early_closes`, 'early_closes must be an object');
  const earlyCloses = new Map<string, string>();
  for (const [date, t] of Object.entries(earlyRaw)) {
    parseLocalDate(date);
    const time = hhmm(t, `${name}.early_closes`);
    if (time <= open || time >= close) bad(`${name}.early_closes`, 'early close must be after open and before regular close');
    earlyCloses.set(date, time);
  }
  zonedToInstant(timeZone, firstDate, open); // 시간대 이름 검증
  return { timeZone, open, close, firstDate, lastDate, holidays, earlyCloses };
}

export class MarketCalendar {
  readonly version: string;
  private readonly rules: Readonly<Record<Market, MarketRule>>;

  private constructor(version: string, rules: Record<Market, MarketRule>) {
    this.version = version;
    this.rules = rules;
  }

  static fromJson(raw: unknown): MarketCalendar {
    const o = assertExactKeys(raw, ['version', 'synthetic', 'markets'], ['source']);
    if (o['synthetic'] !== true) bad('synthetic', 'synthetic must be true');
    const m = assertExactKeys(o['markets'], ['US', 'KR']);
    return new MarketCalendar(str(o['version'], 'version'), { US: parseRule(m['US'], 'US'), KR: parseRule(m['KR'], 'KR') });
  }

  /** 현지 거래일 하나의 세션. 달력 범위 밖이면 CALENDAR_DATE_UNSUPPORTED. */
  sessionOn(market: Market, date: string): SessionDay {
    const r = this.rules[market];
    parseLocalDate(date);
    if (date < r.firstDate || date > r.lastDate) {
      throw new DomainError('CALENDAR_DATE_UNSUPPORTED', `${market} ${date} is outside calendar ${this.version}`, { date });
    }
    const none = (sessionType: 'HOLIDAY' | 'NON_TRADING_DAY'): SessionDay => ({ market, date, sessionType, openAt: null, closeAt: null });
    if (r.holidays.has(date)) return none('HOLIDAY');
    const dow = weekdayOf(date);
    if (dow === 0 || dow === 6) return none('NON_TRADING_DAY');
    const early = r.earlyCloses.get(date);
    return {
      market,
      date,
      sessionType: early === undefined ? 'REGULAR' : 'EARLY_CLOSE',
      openAt: zonedToInstant(r.timeZone, date, r.open),
      closeAt: zonedToInstant(r.timeZone, date, early ?? r.close),
    };
  }

  /** 이 순간에 제출할 수 있는가. 닫혀 있으면 이유 코드를 함께 돌려준다. */
  check(market: Market, at: Instant): SessionCheck {
    const date = toZoned(this.rules[market].timeZone, at).date;
    let day: SessionDay;
    try {
      day = this.sessionOn(market, date);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'CALENDAR_DATE_UNSUPPORTED') {
        return { open: false, market, date, code: 'CALENDAR_DATE_UNSUPPORTED', detail: e.message };
      }
      throw e;
    }
    if (day.sessionType === 'HOLIDAY') return { open: false, market, date, code: 'MARKET_HOLIDAY', detail: 'synthetic holiday' };
    if (day.sessionType === 'NON_TRADING_DAY' || day.openAt === null || day.closeAt === null) {
      return { open: false, market, date, code: 'MARKET_CLOSED_OUTSIDE_SESSION', detail: 'not a trading day' };
    }
    if (at < day.openAt) return { open: false, market, date, code: 'MARKET_CLOSED_OUTSIDE_SESSION', detail: 'before open' };
    if (at >= day.closeAt) {
      const early = day.sessionType === 'EARLY_CLOSE';
      return { open: false, market, date, code: early ? 'MARKET_CLOSED_EARLY_CLOSE' : 'MARKET_CLOSED_OUTSIDE_SESSION', detail: early ? 'at or after early close' : 'at or after close' };
    }
    return { open: true, market, date, sessionType: day.sessionType, openAt: day.openAt, closeAt: day.closeAt };
  }

  /** 열려 있지 않으면 이유 코드로 던진다(제출 거부용). */
  assertOpen(market: Market, at: Instant): Extract<SessionCheck, { open: true }> {
    const c = this.check(market, at);
    if (c.open) return c;
    throw new DomainError(c.code, `${market} closed at ${formatInstant(at)}: ${c.detail}`, { market, date: c.date });
  }

  /** `at`의 현지 날짜 다음 합성 거래일의 개장 시각(결제 시점, FR-14 기획 답). */
  nextSessionOpen(market: Market, at: Instant): Instant {
    const r = this.rules[market];
    let date = addDays(toZoned(r.timeZone, at).date, 1);
    while (date <= r.lastDate) {
      const day = this.sessionOn(market, date);
      if (day.openAt !== null) return day.openAt;
      date = addDays(date, 1);
    }
    throw new DomainError('CALENDAR_DATE_UNSUPPORTED', `no trading day after ${formatInstant(at)} in calendar ${this.version}`, { market });
  }

  /** 후보 만료 = min(생성 + ttl, 그날 정규장 종료). 정규장 밖에서는 후보를 만들 수 없다. */
  candidateExpiresAt(market: Market, createdAt: Instant, ttlMinutes: number): Instant {
    const open = this.assertOpen(market, createdAt);
    return Math.min(createdAt + ttlMinutes * 60_000, open.closeAt);
  }
}
