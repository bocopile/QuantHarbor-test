// jsonb에 넣는 값의 부호화. Decimal·bigint는 값의 자릿수가 변하지 않도록 태그가 붙은 문자열로 저장한다(float 경로 없음).
// 정책·후보 근거처럼 이미 문자열만 든 JSON은 그대로 넣고, 판단 결과(BandDecision)처럼 Decimal·bigint가 든 값만 이 부호화를 쓴다.
import { createHash } from 'node:crypto';
import { Decimal } from '../../domain/decimal.ts';

export type Json = null | boolean | string | number | Json[] | { [k: string]: Json };

export function encode(v: unknown): Json {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new RangeError('non-finite number cannot be stored');
    return v;
  }
  if (typeof v === 'bigint') return { $bigint: v.toString() };
  if (v instanceof Decimal) return { $decimal: v.toString() };
  if (Array.isArray(v)) return v.map(encode);
  if (typeof v === 'object') {
    const out: { [k: string]: Json } = {};
    for (const [k, x] of Object.entries(v)) {
      if (x !== undefined) out[k] = encode(x);
    }
    return out;
  }
  throw new TypeError(`cannot store ${typeof v}`);
}

export function decode(j: unknown): unknown {
  if (Array.isArray(j)) return j.map(decode);
  if (j !== null && typeof j === 'object') {
    const o = j as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === '$bigint' && typeof o['$bigint'] === 'string') return BigInt(o['$bigint']);
    if (keys.length === 1 && keys[0] === '$decimal' && typeof o['$decimal'] === 'string') return Decimal.parse(o['$decimal']);
    return Object.fromEntries(keys.map((k) => [k, decode(o[k])]));
  }
  return j;
}

/** 키 순서와 무관한 문자열(내용 hash용). */
export function stableJson(j: Json): string {
  if (j === null || typeof j !== 'object') return JSON.stringify(j);
  if (Array.isArray(j)) return `[${j.map(stableJson).join(',')}]`;
  return `{${Object.keys(j)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(j[k] ?? null)}`)
    .join(',')}}`;
}

export function hashJson(j: Json): string {
  return createHash('sha256').update(stableJson(j), 'utf8').digest('hex');
}
