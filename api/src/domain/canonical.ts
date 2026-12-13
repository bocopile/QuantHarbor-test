// canonical JSON + SHA-256 (ADR-04, AC-3, NFR-02).
// 규칙: 키는 UTF-16 코드 단위 순, 공백 없음, Decimal은 뒤 0을 뗀 문자열, number는 안전 정수만,
// undefined·float·bigint·Date·클래스 인스턴스는 거부한다.
import { createHash } from 'node:crypto';
import { Decimal, FxRate, Money, Price, Quantity } from './decimal.ts';
import { DomainError } from './errors.ts';
import { isPlainObject } from './validate.ts';

/** 경제 값이 아닌 메타. economicHash는 이 키를 어느 깊이에서든 뺀다. */
export const NON_ECONOMIC_KEYS: readonly string[] = ['request_id', 'recorded_at', 'correlation_id'];

function unsupported(what: string): never {
  throw new DomainError('CANONICAL_UNSUPPORTED_VALUE', `canonical: ${what}`);
}

function toCanonicalValue(v: unknown): unknown {
  if (v instanceof Decimal) return v.normalized();
  if (v instanceof Quantity) return v.toString();
  if (v instanceof Money || v instanceof Price) return { amount: v.amount.normalized(), currency: v.currency };
  if (v instanceof FxRate) return { base: v.base, quote: v.quote, rate: v.rate.normalized() };
  return v;
}

function write(v: unknown, omit: ReadonlySet<string>): string {
  const value = toCanonicalValue(v);
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) return unsupported('only safe integers allowed as JSON numbers; use decimal strings');
      return value.toString();
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((x) => write(x, omit)).join(',')}]`;
      if (!isPlainObject(value)) return unsupported('class instance');
      const keys = Object.keys(value)
        .filter((k) => !omit.has(k))
        .sort(); // 기본 정렬 = UTF-16 코드 단위 순
      return `{${keys
        .map((k) => {
          if (value[k] === undefined) return unsupported(`undefined at key ${k}`);
          return `${JSON.stringify(k)}:${write(value[k], omit)}`;
        })
        .join(',')}}`;
    }
    default:
      return unsupported(typeof value);
  }
}

export function canonicalize(value: unknown, omitKeys: readonly string[] = []): string {
  return write(value, new Set(omitKeys));
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 비경제 메타를 뺀 canonical JSON의 SHA-256. 같은 경제 입력이면 키 순서·메타와 무관하게 같다. */
export function economicHash(value: unknown): string {
  return sha256Hex(canonicalize(value, NON_ECONOMIC_KEYS));
}
