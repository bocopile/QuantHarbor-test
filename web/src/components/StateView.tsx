import type { ReactNode } from 'react';

export type StateKind = 'loading' | 'empty' | 'error' | 'stale' | 'unknown';

const KIND_LABEL: Record<StateKind, { label: string; glyph: string }> = {
  loading: { label: '불러오는 중', glyph: '…' },
  empty: { label: '비어 있음', glyph: '○' },
  error: { label: '오류', glyph: '✕' },
  stale: { label: 'STALE · 오래된 데이터', glyph: '!' },
  unknown: { label: 'UNKNOWN · 확인되지 않음', glyph: '?' },
};

export interface StateViewProps {
  kind: StateKind;
  title: string;
  /** 왜 이 상태인지 */
  reason?: string;
  /** 사용자가 무엇을 하면 되는지 */
  nextAction?: string;
  /** 재시도 가능 시점. undefined면 표시하지 않고, null이면 '없음'으로 표시한다. */
  retryAfter?: string | null;
  onRetry?: () => void;
  retryLabel?: string;
  region?: string;
  children?: ReactNode;
}

/** 로딩 · 빈 목록 · 오류 · STALE · UNKNOWN을 같은 모양으로 보여 준다(이유와 다음 행동 문구 포함). */
export function StateView({ kind, title, reason, nextAction, retryAfter, onRetry, retryLabel, region, children }: StateViewProps) {
  const { label, glyph } = KIND_LABEL[kind];
  return (
    <section
      className={`stateview stateview--${kind}`}
      role={kind === 'error' ? 'alert' : 'status'}
      aria-busy={kind === 'loading' ? true : undefined}
      data-region={region}
      data-kind={kind}
    >
      <p className="stateview__kind">
        <span aria-hidden="true" className="stateview__glyph">
          {glyph}
        </span>
        <span>{label}</span>
      </p>
      <h3 className="stateview__title">{title}</h3>
      {kind === 'loading' ? <div className="skeleton" aria-hidden="true" /> : null}
      {reason || nextAction || retryAfter !== undefined ? (
        <dl className="stateview__facts">
          {reason ? (
            <div>
              <dt>이유</dt>
              <dd>{reason}</dd>
            </div>
          ) : null}
          {nextAction ? (
            <div>
              <dt>다음 행동</dt>
              <dd>{nextAction}</dd>
            </div>
          ) : null}
          {retryAfter !== undefined ? (
            <div>
              <dt>재시도 가능 시점</dt>
              <dd>{retryAfter ?? '없음'}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {children}
      {onRetry ? (
        <button type="button" className="button" onClick={onRetry}>
          {retryLabel ?? '다시 시도'}
        </button>
      ) : null}
    </section>
  );
}
