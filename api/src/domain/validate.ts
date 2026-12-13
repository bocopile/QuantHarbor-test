import { DomainError } from './errors.ts';

export type PlainObject = Record<string, unknown>;

export function isPlainObject(v: unknown): v is PlainObject {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** 허용 목록 밖의 필드는 거부하고(SCHEMA_UNKNOWN_FIELD), 필수 필드가 없으면 거부한다. */
export function assertExactKeys(input: unknown, required: readonly string[], optional: readonly string[] = []): PlainObject {
  if (!isPlainObject(input)) {
    throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'object expected', { field: '$' });
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new DomainError('SCHEMA_UNKNOWN_FIELD', `unknown field: ${key}`, { field: key });
  }
  for (const key of required) {
    if (!(key in input) || input[key] === undefined) {
      throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', `missing field: ${key}`, { field: key });
    }
  }
  return input;
}

/** schema_version이 기대값과 다르면 거부한다(CORE-01). */
export function assertSchemaVersion(input: PlainObject, expected: string): void {
  const v = input['schema_version'];
  if (v === undefined) throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'missing field: schema_version', { field: 'schema_version' });
  if (v !== expected) throw new DomainError('SCHEMA_VERSION_UNSUPPORTED', `unsupported schema_version`, { field: 'schema_version' });
}
