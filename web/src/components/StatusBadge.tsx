// 상태는 색만으로 전달하지 않는다: 기호 + 영문 상태값 + 한국어 설명을 항상 함께 쓴다.

type Tone = 'ok' | 'warn' | 'bad' | 'unknown' | 'info';

const LABELS: Record<string, { text: string; tone: Tone; glyph: string }> = {
  READY: { text: '정상', tone: 'ok', glyph: '✓' },
  ACTIVE: { text: '가동 중', tone: 'ok', glyph: '✓' },
  MATCH: { text: '일치', tone: 'ok', glyph: '✓' },
  PROVISIONAL: { text: '잠정', tone: 'warn', glyph: '!' },
  STALE: { text: '오래된 데이터', tone: 'warn', glyph: '!' },
  PARTIAL: { text: '일부만 확인', tone: 'warn', glyph: '!' },
  RECONCILING: { text: '대사 중', tone: 'warn', glyph: '!' },
  READY_TO_RESUME: { text: '재개 가능', tone: 'warn', glyph: '!' },
  UNKNOWN: { text: '알 수 없음', tone: 'unknown', glyph: '?' },
  MISSING: { text: '누락', tone: 'unknown', glyph: '?' },
  EMPTY: { text: '비어 있음', tone: 'info', glyph: '○' },
  ZERO: { text: '0 값', tone: 'info', glyph: '○' },
  STOPPED: { text: '중지됨', tone: 'warn', glyph: '■' },
  BLOCKED: { text: '차단', tone: 'bad', glyph: '✕' },
  FAILED: { text: '실패', tone: 'bad', glyph: '✕' },
  MISMATCH: { text: '불일치', tone: 'bad', glyph: '✕' },
  RECOVERY_REQUIRED: { text: '복구 필요', tone: 'bad', glyph: '✕' },
  PENDING: { text: '승인 대기(결정 없음)', tone: 'warn', glyph: '…' },
  APPROVED: { text: '승인됨', tone: 'ok', glyph: '✓' },
  DENIED: { text: '거절됨', tone: 'bad', glyph: '✕' },
  REVOKED: { text: '철회됨', tone: 'bad', glyph: '✕' },
  EXPIRED: { text: '만료됨', tone: 'warn', glyph: '■' },
  INVALIDATED: { text: '무효화됨', tone: 'bad', glyph: '✕' },
  CONSUMED: { text: '소비됨(주문에 사용)', tone: 'info', glyph: '●' },
  CANDIDATE: { text: '후보', tone: 'ok', glyph: '✓' },
  NO_TRADE: { text: '거래 없음', tone: 'info', glyph: '○' },
  'N/A': { text: '표시할 데이터 없음', tone: 'info', glyph: '–' },
  LOADING: { text: '불러오는 중', tone: 'info', glyph: '…' },
  RESERVED: { text: '예약됨(미제출)', tone: 'info', glyph: '●' },
  SUBMITTING: { text: '제출 중', tone: 'warn', glyph: '…' },
  ACCEPTED: { text: '브로커 접수', tone: 'ok', glyph: '✓' },
  PARTIALLY_FILLED: { text: '일부 체결', tone: 'warn', glyph: '◐' },
  FILLED: { text: '전량 체결', tone: 'ok', glyph: '✓' },
  CANCEL_PENDING: { text: '취소 요청됨(미완료)', tone: 'warn', glyph: '…' },
  CANCELED: { text: '취소 완료', tone: 'info', glyph: '■' },
  REJECTED: { text: '거절됨', tone: 'bad', glyph: '✕' },
  NOT_RECEIVED: { text: '브로커 미수신', tone: 'bad', glyph: '✕' },
  REQUESTED: { text: '요청됨', tone: 'warn', glyph: '…' },
  CONFIRMED: { text: '확정됨', tone: 'ok', glyph: '✓' },
  PREPARED: { text: '준비됨', tone: 'info', glyph: '●' },
  COMPLETE: { text: '조회 완료', tone: 'ok', glyph: '✓' },
  ERROR: { text: '오류', tone: 'bad', glyph: '✕' },
};

export function StatusBadge({ value }: { value: string }) {
  const known = LABELS[value];
  const text = known?.text ?? '확인 필요';
  const tone: Tone = known?.tone ?? 'unknown';
  const glyph = known?.glyph ?? '?';
  return (
    <span className={`badge badge--${tone}`} data-state={value}>
      <span aria-hidden="true" className="badge__glyph">
        {glyph}
      </span>
      <span className="badge__value">{value}</span>
      <span className="badge__text">{text}</span>
    </span>
  );
}
