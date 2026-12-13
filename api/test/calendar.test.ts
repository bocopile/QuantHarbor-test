import { describe, expect, it } from 'vitest';
import { analysisSlotStart, formatInstant, isQuoteFresh, parseInstant, parseTimeSettings, toZoned, VirtualClock, zonedToInstant } from '../src/domain/clock.ts';
import { DomainError } from '../src/domain/errors.ts';
import { loadCoreV1 } from '../src/fixtures/core-v1.ts';

const { calendar, settings, initialClock } = loadCoreV1();
const at = (iso: string) => parseInstant(iso);

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof DomainError ? e.code : 'OTHER';
  }
  return 'NO_ERROR';
}

describe('US 합성 정규장 [09:30, 16:00) ET (AC-5)', () => {
  it('개장 정각(03-10 14:30Z, DST 전 EST)은 허용한다', () => {
    const r = calendar.check('US', at('2027-03-10T14:30:00Z'));
    expect(r).toMatchObject({ open: true, sessionType: 'REGULAR', date: '2027-03-10' });
  });

  it('개장 1초 전은 MARKET_CLOSED_OUTSIDE_SESSION으로 거부한다', () => {
    expect(calendar.check('US', at('2027-03-10T14:29:59Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_OUTSIDE_SESSION' });
  });

  it('종료 1분 전은 허용하고 종료 정각(16:00 ET = 21:00Z)은 불허한다(경계 [open, close))', () => {
    expect(calendar.check('US', at('2027-03-10T20:59:00Z')).open).toBe(true);
    expect(calendar.check('US', at('2027-03-10T20:59:59Z')).open).toBe(true);
    expect(calendar.check('US', at('2027-03-10T21:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_OUTSIDE_SESSION' });
  });

  it('조기종료일(03-11) 13:00 ET = 18:00Z: 직전은 허용, 정각 이후는 MARKET_CLOSED_EARLY_CLOSE', () => {
    expect(calendar.check('US', at('2027-03-11T17:59:59Z'))).toMatchObject({ open: true, sessionType: 'EARLY_CLOSE' });
    expect(calendar.check('US', at('2027-03-11T18:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_EARLY_CLOSE' });
    expect(calendar.check('US', at('2027-03-11T19:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_EARLY_CLOSE' });
  });

  it('휴장일(03-12)은 정규장 시각이어도 MARKET_HOLIDAY로 거부한다', () => {
    expect(calendar.check('US', at('2027-03-12T15:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_HOLIDAY', date: '2027-03-12' });
  });

  it('주말(03-13 토, 03-14 일)은 거래일이 아니라 거부한다', () => {
    expect(calendar.check('US', at('2027-03-13T15:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_OUTSIDE_SESSION' });
    expect(calendar.check('US', at('2027-03-14T15:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_OUTSIDE_SESSION' });
  });

  it('DST 전환(03-14) 뒤 첫 거래일 03-15는 개장이 13:30Z로 한 시간 당겨진다(14:30Z 고정이 아니다)', () => {
    expect(calendar.check('US', at('2027-03-15T13:29:59Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_OUTSIDE_SESSION' });
    expect(calendar.check('US', at('2027-03-15T13:30:00Z'))).toMatchObject({ open: true, openAt: at('2027-03-15T13:30:00Z'), closeAt: at('2027-03-15T20:00:00Z') });
    expect(calendar.check('US', at('2027-03-15T19:59:59Z')).open).toBe(true);
    expect(calendar.check('US', at('2027-03-15T20:00:00Z')).open).toBe(false);
  });

  it('달력 범위(03-08~03-19) 밖은 CALENDAR_DATE_UNSUPPORTED로 거부한다', () => {
    expect(calendar.check('US', at('2027-03-07T15:00:00Z'))).toMatchObject({ open: false, code: 'CALENDAR_DATE_UNSUPPORTED' });
    expect(calendar.check('US', at('2027-03-20T15:00:00Z'))).toMatchObject({ open: false, code: 'CALENDAR_DATE_UNSUPPORTED' });
    expect(codeOf(() => calendar.assertOpen('US', at('2027-04-01T15:00:00Z')))).toBe('CALENDAR_DATE_UNSUPPORTED');
  });
});

describe('KR 합성 정규장 [09:00, 15:30) KST', () => {
  it('개장 정각 03-10 00:00Z 허용, 종료 정각 06:30Z 불허, 휴장일 03-09 거부', () => {
    expect(calendar.check('KR', at('2027-03-10T00:00:00Z')).open).toBe(true);
    expect(calendar.check('KR', at('2027-03-09T23:59:59Z')).open).toBe(false);
    expect(calendar.check('KR', at('2027-03-10T06:29:00Z')).open).toBe(true);
    expect(calendar.check('KR', at('2027-03-10T06:30:00Z'))).toMatchObject({ open: false, code: 'MARKET_CLOSED_OUTSIDE_SESSION' });
    expect(calendar.check('KR', at('2027-03-09T01:00:00Z'))).toMatchObject({ open: false, code: 'MARKET_HOLIDAY' });
  });

  it('KR에는 조기종료가 없어 03-11 13:00 KST도 정규장 안이고 DST도 없다', () => {
    expect(calendar.check('KR', at('2027-03-11T04:00:00Z'))).toMatchObject({ open: true, sessionType: 'REGULAR' });
    expect(calendar.check('KR', at('2027-03-15T00:00:00Z')).open).toBe(true);
  });

  it('assertOpen은 닫힌 시각에 이유 코드로 던지고 열린 시각에는 세션을 돌려준다', () => {
    expect(codeOf(() => calendar.assertOpen('KR', at('2027-03-09T01:00:00Z')))).toBe('MARKET_HOLIDAY');
    expect(calendar.assertOpen('KR', at('2027-03-10T01:00:00Z')).sessionType).toBe('REGULAR');
  });
});

describe('UTC ↔ America/New_York 변환 (DST 전환일)', () => {
  it('2027-03-14 서머타임 시작: 06:59:59Z는 01:59:59 EST(-05:00), 07:00:00Z는 03:00:00 EDT(-04:00)', () => {
    expect(toZoned('America/New_York', at('2027-03-14T06:59:59Z'))).toEqual({ date: '2027-03-14', time: '01:59:59', offsetMinutes: -300 });
    expect(toZoned('America/New_York', at('2027-03-14T07:00:00Z'))).toEqual({ date: '2027-03-14', time: '03:00:00', offsetMinutes: -240 });
  });

  it('현지 개장 시각을 UTC로: 03-10 09:30 ET = 14:30Z, 03-15 09:30 ET = 13:30Z, 서울 09:00 = 00:00Z', () => {
    expect(formatInstant(zonedToInstant('America/New_York', '2027-03-10', '09:30'))).toBe('2027-03-10T14:30:00Z');
    expect(formatInstant(zonedToInstant('America/New_York', '2027-03-15', '09:30'))).toBe('2027-03-15T13:30:00Z');
    expect(formatInstant(zonedToInstant('Asia/Seoul', '2027-03-10', '09:00'))).toBe('2027-03-10T00:00:00Z');
  });

  it('서머타임 공백(03-14 02:30)과 겹침(11-07 01:30)의 현지 시각은 거부한다', () => {
    expect(codeOf(() => zonedToInstant('America/New_York', '2027-03-14', '02:30'))).toBe('CLOCK_INVALID_INSTANT');
    expect(codeOf(() => zonedToInstant('America/New_York', '2027-11-07', '01:30'))).toBe('CLOCK_INVALID_INSTANT');
  });

  it('UTC 순간 표기는 Z 접미 ISO만 받고 존재하지 않는 날짜·오프셋 표기는 거부한다', () => {
    expect(formatInstant(at('2027-03-10T14:30:00.000Z'))).toBe('2027-03-10T14:30:00Z');
    for (const bad of ['2027-03-10T14:30:00+09:00', '2027-02-30T00:00:00Z', '2027-03-10 14:30:00Z', '2027-03-10T14:30:00', 1_700_000_000]) {
      expect(codeOf(() => parseInstant(bad))).toBe('CLOCK_INVALID_INSTANT');
    }
  });
});

describe('후보 만료와 결제 시점(기획 답, 제안 값)', () => {
  it('후보 만료 = 생성+15분. 종료가 더 가까우면 그날 정규장 종료', () => {
    expect(formatInstant(calendar.candidateExpiresAt('US', at('2027-03-10T14:30:00Z'), 15))).toBe('2027-03-10T14:45:00Z');
    expect(formatInstant(calendar.candidateExpiresAt('US', at('2027-03-10T20:50:00Z'), 15))).toBe('2027-03-10T21:00:00Z');
    expect(formatInstant(calendar.candidateExpiresAt('US', at('2027-03-11T17:55:00Z'), 15))).toBe('2027-03-11T18:00:00Z');
  });

  it('정규장 밖에서는 후보 만료를 만들지 못하고 이유 코드로 거부한다', () => {
    expect(codeOf(() => calendar.candidateExpiresAt('US', at('2027-03-10T21:00:00Z'), 15))).toBe('MARKET_CLOSED_OUTSIDE_SESSION');
  });

  it('결제 = 체결 다음 합성 거래일 개장: 03-11 US 매도 → 휴장·주말을 건너 03-15 13:30Z', () => {
    expect(formatInstant(calendar.nextSessionOpen('US', at('2027-03-11T17:00:00Z')))).toBe('2027-03-15T13:30:00Z');
  });

  it('KR 03-08 매도의 결제는 03-09 휴장을 건너 03-10 00:00Z이고, 마지막 거래일 뒤는 CALENDAR_DATE_UNSUPPORTED', () => {
    expect(formatInstant(calendar.nextSessionOpen('KR', at('2027-03-08T03:00:00Z')))).toBe('2027-03-10T00:00:00Z');
    expect(codeOf(() => calendar.nextSessionOpen('US', at('2027-03-19T15:00:00Z')))).toBe('CALENDAR_DATE_UNSUPPORTED');
  });
});

describe('시세 신선도와 15분 분석 slot은 서로 다른 설정이다(AC-5)', () => {
  it('fixture에 두 값이 따로 있다: 신선도 60초, slot 15분', () => {
    expect(settings.quoteFreshnessSeconds).toBe(60);
    expect(settings.analysisSlotMinutes).toBe(15);
    expect(settings.candidateTtlMinutes).toBe(15);
  });

  it('slot 시작은 UTC epoch 15분 정렬이고 신선도 값을 바꿔도 변하지 않는다', () => {
    const now = at('2027-03-10T14:37:20Z');
    expect(formatInstant(analysisSlotStart(now, settings))).toBe('2027-03-10T14:30:00Z');
    expect(analysisSlotStart(now, { ...settings, quoteFreshnessSeconds: 300 })).toBe(analysisSlotStart(now, settings));
    expect(formatInstant(analysisSlotStart(at('2027-03-10T14:45:00Z'), settings))).toBe('2027-03-10T14:45:00Z');
    expect(formatInstant(analysisSlotStart(at('2027-03-10T14:44:59Z'), settings))).toBe('2027-03-10T14:30:00Z');
  });

  it('시세 경과 60초는 신선, 61초는 낡음이고 slot 길이를 바꿔도 결과가 같다. 미래 시각 시세는 신선하지 않다', () => {
    const now = at('2027-03-10T14:37:20Z');
    expect(isQuoteFresh(now - 60_000, now, settings)).toBe(true);
    expect(isQuoteFresh(now - 61_000, now, settings)).toBe(false);
    expect(isQuoteFresh(now - 61_000, now, { ...settings, analysisSlotMinutes: 5 })).toBe(false);
    expect(isQuoteFresh(now + 1_000, now, settings)).toBe(false);
  });

  it('시간 설정 입력은 미지원 필드·누락·60을 나누지 않는 slot을 거부한다', () => {
    const ok = { quote_freshness_seconds: 60, analysis_slot_minutes: 15, candidate_ttl_minutes: 15 };
    expect(parseTimeSettings(ok).analysisSlotMinutes).toBe(15);
    expect(codeOf(() => parseTimeSettings({ ...ok, extra: 1 }))).toBe('SCHEMA_UNKNOWN_FIELD');
    expect(codeOf(() => parseTimeSettings({ quote_freshness_seconds: 60, analysis_slot_minutes: 15 }))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
    expect(codeOf(() => parseTimeSettings({ ...ok, analysis_slot_minutes: 7 }))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
    expect(codeOf(() => parseTimeSettings({ ...ok, quote_freshness_seconds: '60' }))).toBe('SCHEMA_REQUIRED_FIELD_MISSING');
  });
});

describe('가상 시계', () => {
  it('fixture 초기 시각 2027-03-10T14:30:00Z에서 시작하고 앞으로만 간다', () => {
    const clock = new VirtualClock('2027-03-10T14:30:00Z');
    expect(clock.now()).toBe(initialClock);
    clock.advance(15 * 60_000);
    expect(clock.nowIso()).toBe('2027-03-10T14:45:00Z');
    clock.set('2027-03-11T13:00:00Z');
    expect(clock.nowIso()).toBe('2027-03-11T13:00:00Z');
  });

  it('뒤로 가는 set·음수 advance는 거부하고 시각은 그대로다', () => {
    const clock = new VirtualClock('2027-03-10T14:30:00Z');
    expect(codeOf(() => clock.set('2027-03-10T14:29:59Z'))).toBe('CLOCK_INVALID_INSTANT');
    expect(codeOf(() => clock.advance(-1))).toBe('CLOCK_INVALID_INSTANT');
    expect(codeOf(() => clock.advance(0.5))).toBe('CLOCK_INVALID_INSTANT');
    expect(clock.nowIso()).toBe('2027-03-10T14:30:00Z');
  });
});
