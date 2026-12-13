// 호출자가 분기하는 오류 코드는 docs/api-contract.yaml x-reason-codes를 따른다.
export type DomainErrorCode =
  | 'DECIMAL_NUMBER_INPUT'
  | 'DECIMAL_NOT_FINITE'
  | 'DECIMAL_INVALID_FORMAT'
  | 'DECIMAL_SCALE_EXCEEDED'
  | 'CURRENCY_MISMATCH'
  | 'CURRENCY_UNSUPPORTED'
  | 'QUANTITY_NOT_INTEGER'
  | 'QUANTITY_LOT_VIOLATION'
  | 'PRICE_NOT_POSITIVE'
  | 'SCHEMA_UNKNOWN_FIELD'
  | 'SCHEMA_REQUIRED_FIELD_MISSING'
  | 'SCHEMA_VERSION_UNSUPPORTED'
  | 'INSTRUMENT_EXCLUDED_LEVERAGED'
  | 'INSTRUMENT_UNKNOWN'
  | 'MARKET_CLOSED_OUTSIDE_SESSION'
  | 'MARKET_HOLIDAY'
  | 'MARKET_CLOSED_EARLY_CLOSE'
  | 'CALENDAR_DATE_UNSUPPORTED'
  // 원장·시세 (계약 x-reason-codes ledger·cash 묶음)
  | 'LEDGER_EVENT_CONFLICT'
  | 'LEDGER_EVENT_TYPE_UNSUPPORTED'
  | 'OBSERVATION_INCOMPLETE'
  | 'WITHDRAWAL_EXCEEDS_CASH'
  | 'IMPORT_CONFLICT'
  | 'INSUFFICIENT_AVAILABLE_CASH'
  | 'INSUFFICIENT_POSITION'
  // 정책 (계약 x-reason-codes policy 묶음)
  | 'POLICY_WEIGHT_SUM_INVALID'
  | 'POLICY_REQUIRED_FIELD_MISSING'
  | 'POLICY_MIN_WEIGHT_SUM_EXCEEDS_ONE'
  | 'POLICY_BOUNDS_CONTRADICTION'
  | 'POLICY_CASH_FLOOR_EXCEEDS_CASH'
  | 'POLICY_TRIGGER_MODE_UNSUPPORTED'
  | 'POLICY_QTY_REDUCTION_UNSUPPORTED'
  | 'POLICY_IMPACT_HASH_MISMATCH'
  | 'ACCOUNT_MISMATCH'
  // 아래 둘은 계약 x-reason-codes에 아직 없다 → 계약 다음 버전에 반영 요청(docs/contracts/api.md).
  | 'CANONICAL_UNSUPPORTED_VALUE'
  | 'CLOCK_INVALID_INSTANT';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly detail: Readonly<Record<string, string>>;

  constructor(code: DomainErrorCode, message: string, detail: Record<string, string> = {}) {
    super(`${code}: ${message}`);
    this.name = 'DomainError';
    this.code = code;
    this.detail = detail;
  }
}
