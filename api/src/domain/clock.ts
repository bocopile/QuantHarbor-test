// 가상 시계 · UTC↔현지 변환 · 시간 설정(FR-05, AC-5, ADR-06).
// 시세 신선도 한도(quote_freshness_seconds)와 15분 분석 slot(analysis_slot_minutes)은 서로 다른 설정이다.
import { DomainError } from './errors.ts';
import { assertExactKeys } from './validate.ts';

/** UTC epoch 밀리초. 금액이 아니므로 JS number를 쓴다. */
export type Instant = number;

const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTE = 60_000;

function invalidInstant(msg: string): never {
  throw new DomainError('CLOCK_INVALID_INSTANT', msg);
}

/** `YYYY-MM-DDTHH:mm:ss[.sss]Z`(UTC)만 받는다. 오프셋 표기·존재하지 않는 날짜는 거부한다. */
export function parseInstant(iso: unknown): Instant {
  if (typeof iso !== 'string' || !INSTANT_RE.test(iso)) return invalidInstant('instant must be UTC ISO-8601 with Z');
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return invalidInstant('instant is not a real date');
  const fixed = iso.includes('.') ? iso.padEnd(24, '0').replace(/(\.\d{3})\d*Z$/, '$1Z') : iso.replace('Z', '.000Z');
  if (new Date(ms).toISOString() !== fixed) return invalidInstant('instant is not a real date');
  return ms;
}

export function formatInstant(ms: Instant): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

export interface LocalDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export function parseLocalDate(s: unknown): LocalDate {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (m === null) return invalidInstant('local date must be YYYY-MM-DD');
  const year = parseInt(m[1] ?? '', 10);
  const month = parseInt(m[2] ?? '', 10);
  const day = parseInt(m[3] ?? '', 10);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return invalidInstant('local date does not exist');
  }
  return { year, month, day };
}

export function formatLocalDate(d: LocalDate): string {
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

/** 달력 날짜에 일수를 더한다(시간대와 무관). */
export function addDays(date: string, days: number): string {
  const d = parseLocalDate(date);
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + days));
  return formatLocalDate({ year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() });
}

/** 0=일요일 … 6=토요일 */
export function weekdayOf(date: string): number {
  const d = parseLocalDate(date);
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export interface ZonedTime {
  readonly date: string; // 현지 YYYY-MM-DD
  readonly time: string; // 현지 HH:mm:ss
  readonly offsetMinutes: number; // UTC 대비 현지 오프셋(분)
}

export function toZoned(timeZone: string, at: Instant): ZonedTime {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(at))) {
    if (p.type !== 'literal') parts[p.type] = parseInt(p.value, 10);
  }
  const { year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0 } = parts;
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const secondFloor = Math.floor(at / 1000) * 1000;
  return {
    date: formatLocalDate({ year, month, day }),
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`,
    offsetMinutes: (wallAsUtc - secondFloor) / MINUTE,
  };
}

/** 현지 날짜·시각을 UTC 순간으로 바꾼다. 존재하지 않거나 두 번 나타나는 현지 시각은 거부한다. */
export function zonedToInstant(timeZone: string, date: string, time: string): Instant {
  const d = parseLocalDate(date);
  const t = TIME_RE.exec(time);
  if (t === null) return invalidInstant('local time must be HH:mm');
  const wall = Date.UTC(d.year, d.month - 1, d.day, parseInt(t[1] ?? '', 10), parseInt(t[2] ?? '', 10));
  const DAY = 24 * 60 * MINUTE;
  const offsets = new Set([toZoned(timeZone, wall - DAY).offsetMinutes, toZoned(timeZone, wall + DAY).offsetMinutes]);
  const valid = new Set<number>();
  for (const off of offsets) {
    const candidate = wall - off * MINUTE;
    if (toZoned(timeZone, candidate).offsetMinutes === off) valid.add(candidate);
  }
  if (valid.size === 0) return invalidInstant(`local time ${date} ${time} does not exist in ${timeZone} (DST gap)`);
  if (valid.size > 1) return invalidInstant(`local time ${date} ${time} is ambiguous in ${timeZone} (DST overlap)`);
  return [...valid][0] ?? invalidInstant('unreachable');
}

// ------------------------------------------------------------------ 가상 시계

/** 앞으로만 가는 가상 시계. 시험과 CLI는 시스템 시각을 읽지 않고 이 시계를 쓴다. */
export class VirtualClock {
  private current: Instant;
  constructor(initialIso: string) {
    this.current = parseInstant(initialIso);
  }
  now(): Instant {
    return this.current;
  }
  nowIso(): string {
    return formatInstant(this.current);
  }
  /** 뒤로 가는 설정은 거부한다. 과거 결과를 다시 쓰는 일을 막는다. */
  set(iso: string): void {
    const next = parseInstant(iso);
    if (next < this.current) invalidInstant('virtual clock cannot move backward');
    this.current = next;
  }
  advance(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) invalidInstant('advance must be a non-negative integer of ms');
    this.current += ms;
  }
}

// ------------------------------------------------------------------ 시간 설정

export interface TimeSettings {
  readonly quoteFreshnessSeconds: number;
  readonly analysisSlotMinutes: number;
  readonly candidateTtlMinutes: number;
}

function positiveInt(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
    throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', `${field} must be a positive integer`, { field });
  }
  return v;
}

export function parseTimeSettings(raw: unknown): TimeSettings {
  const o = assertExactKeys(raw, ['quote_freshness_seconds', 'analysis_slot_minutes', 'candidate_ttl_minutes']);
  const analysisSlotMinutes = positiveInt(o['analysis_slot_minutes'], 'analysis_slot_minutes');
  if (60 % analysisSlotMinutes !== 0) {
    throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'analysis_slot_minutes must divide 60', { field: 'analysis_slot_minutes' });
  }
  return {
    quoteFreshnessSeconds: positiveInt(o['quote_freshness_seconds'], 'quote_freshness_seconds'),
    analysisSlotMinutes,
    candidateTtlMinutes: positiveInt(o['candidate_ttl_minutes'], 'candidate_ttl_minutes'),
  };
}

/** 분석 slot 시작: UTC epoch를 slot 분 단위로 내림 정렬. 신선도 설정과 무관하다. */
export function analysisSlotStart(at: Instant, s: TimeSettings): Instant {
  const slot = s.analysisSlotMinutes * MINUTE;
  return Math.floor(at / slot) * slot;
}

/** 시세가 신선한가. 경과 시간이 한도 이하여야 한다. 미래 시각 시세는 신선하지 않다. 분석 slot과 무관하다. */
export function isQuoteFresh(asOf: Instant, now: Instant, s: TimeSettings): boolean {
  const age = now - asOf;
  return age >= 0 && age <= s.quoteFreshnessSeconds * 1000;
}
