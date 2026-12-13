// BigInt 고정소수 값 객체: Decimal · Money · Price · Quantity · FxRate (CORE-01, AC-3, ADR-03).
// 입력은 decimal 문자열뿐이다. JS number는 어떤 값이든 거부해 float 우회를 막는다.
import { DomainError } from './errors.ts';
import { assertExactKeys } from './validate.ts';

export type RoundingMode = 'HALF_EVEN' | 'HALF_UP' | 'HALF_DOWN' | 'DOWN' | 'UP' | 'FLOOR' | 'CEILING';

const DECIMAL_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/; // 계약 Decimal 스키마와 같다
const INTEGER_RE = /^-?(0|[1-9][0-9]*)$/;
const NOT_FINITE_RE = /^[+-]?(NaN|Infinity|inf|nan)$/i;
export const MAX_FRACTION_DIGITS = 10; // DB numeric(38,10)
export const MAX_INTEGER_DIGITS = 28;
const MAX_QUANTITY_DIGITS = 18; // DB bigint

function rejectNonString(input: unknown, what: string): string {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new DomainError('DECIMAL_NOT_FINITE', `${what}: NaN/Infinity`);
    throw new DomainError('DECIMAL_NUMBER_INPUT', `${what}: JS number is not accepted; pass a decimal string`);
  }
  if (typeof input !== 'string') throw new DomainError('DECIMAL_INVALID_FORMAT', `${what}: decimal string expected`);
  if (NOT_FINITE_RE.test(input)) throw new DomainError('DECIMAL_NOT_FINITE', `${what}: not finite`);
  return input;
}

const MODES: ReadonlySet<string> = new Set(['HALF_EVEN', 'HALF_UP', 'HALF_DOWN', 'DOWN', 'UP', 'FLOOR', 'CEILING']);
/** JS 호출자가 모드를 빼먹어도 조용히 내림되지 않도록 런타임에서도 거부한다. */
function assertMode(mode: string): void {
  if (!MODES.has(mode)) throw new RangeError(`rounding mode required: ${String(mode)}`);
}

const pow10 =(n: number): bigint => 10n ** BigInt(n);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/** n / d 를 정수로 나누되 명시한 모드로 반올림한다(d != 0). */
function divRound(n: bigint, d: bigint, mode: RoundingMode): bigint {
  if (d === 0n) throw new RangeError('division by zero');
  assertMode(mode);
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  const negative = n < 0n !== d < 0n;
  const twice = 2n * abs(r);
  const dd = abs(d);
  const half = twice < dd ? -1 : twice === dd ? 0 : 1;
  let away: boolean;
  switch (mode) {
    case 'DOWN':
      away = false;
      break;
    case 'UP':
      away = true;
      break;
    case 'FLOOR':
      away = negative;
      break;
    case 'CEILING':
      away = !negative;
      break;
    case 'HALF_UP':
      away = half >= 0;
      break;
    case 'HALF_DOWN':
      away = half > 0;
      break;
    case 'HALF_EVEN':
      away = half > 0 || (half === 0 && q % 2n !== 0n);
      break;
  }
  return away ? q + (negative ? -1n : 1n) : q;
}

export class Decimal {
  readonly coef: bigint;
  readonly scale: number;

  private constructor(coef: bigint, scale: number) {
    this.coef = coef;
    this.scale = scale;
  }

  static of(coef: bigint, scale: number): Decimal {
    if (!Number.isSafeInteger(scale) || scale < 0) throw new RangeError('scale must be a non-negative integer');
    return new Decimal(coef, scale);
  }

  static parse(input: unknown): Decimal {
    const s = rejectNonString(input, 'decimal');
    if (!DECIMAL_RE.test(s)) throw new DomainError('DECIMAL_INVALID_FORMAT', 'decimal: invalid format');
    const negative = s.startsWith('-');
    const body = negative ? s.slice(1) : s;
    const dot = body.indexOf('.');
    const intPart = dot < 0 ? body : body.slice(0, dot);
    const frac = dot < 0 ? '' : body.slice(dot + 1);
    if (frac.length > MAX_FRACTION_DIGITS || intPart.length > MAX_INTEGER_DIGITS) {
      throw new DomainError('DECIMAL_SCALE_EXCEEDED', `decimal: more than ${MAX_INTEGER_DIGITS}.${MAX_FRACTION_DIGITS} digits`);
    }
    const mag = BigInt(intPart + frac);
    return new Decimal(negative ? -mag : mag, frac.length);
  }

  static readonly ZERO = new Decimal(0n, 0);

  private align(other: Decimal): [bigint, bigint, number] {
    const scale = Math.max(this.scale, other.scale);
    return [this.coef * pow10(scale - this.scale), other.coef * pow10(scale - other.scale), scale];
  }

  add(o: Decimal): Decimal {
    const [a, b, s] = this.align(o);
    return new Decimal(a + b, s);
  }
  sub(o: Decimal): Decimal {
    const [a, b, s] = this.align(o);
    return new Decimal(a - b, s);
  }
  mul(o: Decimal): Decimal {
    return new Decimal(this.coef * o.coef, this.scale + o.scale);
  }
  neg(): Decimal {
    return new Decimal(-this.coef, this.scale);
  }
  cmp(o: Decimal): -1 | 0 | 1 {
    const [a, b] = this.align(o);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  eq(o: Decimal): boolean {
    return this.cmp(o) === 0;
  }
  isZero(): boolean {
    return this.coef === 0n;
  }
  sign(): -1 | 0 | 1 {
    return this.coef < 0n ? -1 : this.coef > 0n ? 1 : 0;
  }

  /** 소수 자리를 scale로 맞춘다. 줄일 때는 모드가 필수다(기본 모드 없음). */
  rescale(scale: number, mode: RoundingMode): Decimal {
    if (!Number.isSafeInteger(scale) || scale < 0) throw new RangeError('scale must be a non-negative integer');
    assertMode(mode);
    if (scale >= this.scale) return new Decimal(this.coef * pow10(scale - this.scale), scale);
    return new Decimal(divRound(this.coef, pow10(this.scale - scale), mode), scale);
  }

  /** this / o 를 scale 자리로, 명시 모드로 나눈다. */
  div(o: Decimal, scale: number, mode: RoundingMode): Decimal {
    if (o.isZero()) throw new RangeError('division by zero');
    // this.coef/10^a ÷ o.coef/10^b = this.coef*10^b / (o.coef*10^a); 결과를 10^scale로 환산
    const n = this.coef * pow10(o.scale + scale);
    const d = o.coef * pow10(this.scale);
    return new Decimal(divRound(n, d, mode), scale);
  }

  /** scale을 그대로 둔 정확한 문자열(예: "1.50"). */
  toString(): string {
    const negative = this.coef < 0n;
    let digits = abs(this.coef).toString();
    if (this.scale > 0) {
      digits = digits.padStart(this.scale + 1, '0');
      digits = `${digits.slice(0, -this.scale)}.${digits.slice(-this.scale)}`;
    }
    return negative ? `-${digits}` : digits;
  }

  /** 경제적으로 같은 값이면 같은 문자열(뒤 0 제거). canonical JSON이 쓴다. */
  normalized(): string {
    const s = this.toString();
    if (!s.includes('.')) return s;
    return s.replace(/0+$/, '').replace(/\.$/, '');
  }

  toJSON(): string {
    return this.toString();
  }
}

// ------------------------------------------------------------------ 통화

export type CurrencyCode = 'USD' | 'KRW';
/** 표시 자릿수. 합성 fixture core-v1: USD 2자리, KRW 0자리. */
export const CURRENCY_EXPONENT: Readonly<Record<CurrencyCode, number>> = { USD: 2, KRW: 0 };

export function parseCurrency(input: unknown): CurrencyCode {
  if (typeof input === 'string' && Object.hasOwn(CURRENCY_EXPONENT, input)) return input as CurrencyCode;
  throw new DomainError('CURRENCY_UNSUPPORTED', 'currency: unsupported');
}

function sameCurrency(a: CurrencyCode, b: CurrencyCode): void {
  if (a !== b) throw new DomainError('CURRENCY_MISMATCH', `currency mismatch: ${a} vs ${b}`, { left: a, right: b });
}

// ------------------------------------------------------------------ Quantity

export class Quantity {
  readonly units: bigint;
  private constructor(units: bigint) {
    this.units = units;
  }

  static of(units: bigint): Quantity {
    return new Quantity(units);
  }

  /** 정수 문자열만. 소수 문자열은 QUANTITY_NOT_INTEGER, lotSize의 배수가 아니면 QUANTITY_LOT_VIOLATION. */
  static parse(input: unknown, lotSize: bigint = 1n): Quantity {
    const s = rejectNonString(input, 'quantity');
    if (!INTEGER_RE.test(s)) {
      if (DECIMAL_RE.test(s)) throw new DomainError('QUANTITY_NOT_INTEGER', 'quantity: integer lots only');
      throw new DomainError('DECIMAL_INVALID_FORMAT', 'quantity: invalid format');
    }
    if (s.replace('-', '').length > MAX_QUANTITY_DIGITS) throw new DomainError('DECIMAL_SCALE_EXCEEDED', 'quantity: too many digits');
    const units = BigInt(s);
    if (lotSize < 1n) throw new RangeError('lotSize must be >= 1');
    if (units % lotSize !== 0n) throw new DomainError('QUANTITY_LOT_VIOLATION', `quantity: not a multiple of lot ${lotSize}`);
    return new Quantity(units);
  }

  add(o: Quantity): Quantity {
    return new Quantity(this.units + o.units);
  }
  sub(o: Quantity): Quantity {
    return new Quantity(this.units - o.units);
  }
  cmp(o: Quantity): -1 | 0 | 1 {
    return this.units < o.units ? -1 : this.units > o.units ? 1 : 0;
  }
  isZero(): boolean {
    return this.units === 0n;
  }
  isNegative(): boolean {
    return this.units < 0n;
  }
  toDecimal(): Decimal {
    return Decimal.of(this.units, 0);
  }
  toString(): string {
    return this.units.toString();
  }
  toJSON(): string {
    return this.toString();
  }
}

// ------------------------------------------------------------------ Money · Price

export class Money {
  readonly amount: Decimal;
  readonly currency: CurrencyCode;
  private constructor(amount: Decimal, currency: CurrencyCode) {
    this.amount = amount;
    this.currency = currency;
  }

  static of(amount: Decimal, currency: CurrencyCode): Money {
    return new Money(amount, currency);
  }

  /** `{ amount: "<decimal string>", currency: "USD"|"KRW" }`만 받는다. 다른 필드는 SCHEMA_UNKNOWN_FIELD. */
  static parse(input: unknown): Money {
    const o = assertExactKeys(input, ['amount', 'currency']);
    return new Money(Decimal.parse(o['amount']), parseCurrency(o['currency']));
  }

  add(o: Money): Money {
    sameCurrency(this.currency, o.currency);
    return new Money(this.amount.add(o.amount), this.currency);
  }
  sub(o: Money): Money {
    sameCurrency(this.currency, o.currency);
    return new Money(this.amount.sub(o.amount), this.currency);
  }
  cmp(o: Money): -1 | 0 | 1 {
    sameCurrency(this.currency, o.currency);
    return this.amount.cmp(o.amount);
  }
  neg(): Money {
    return new Money(this.amount.neg(), this.currency);
  }
  isZero(): boolean {
    return this.amount.isZero();
  }
  times(q: Quantity): Money {
    return new Money(this.amount.mul(q.toDecimal()), this.currency);
  }
  /** 통화 표시 자릿수(USD 2, KRW 0)로 반올림한다. 모드는 호출자가 정한다. */
  toCurrencyPrecision(mode: RoundingMode): Money {
    return new Money(this.amount.rescale(CURRENCY_EXPONENT[this.currency], mode), this.currency);
  }
  toJSON(): { amount: string; currency: CurrencyCode } {
    return { amount: this.amount.toString(), currency: this.currency };
  }
}

export class Price {
  readonly amount: Decimal;
  readonly currency: CurrencyCode;
  private constructor(amount: Decimal, currency: CurrencyCode) {
    this.amount = amount;
    this.currency = currency;
  }

  /** 가격은 0보다 커야 한다(0은 거래 판단에 쓰지 않는 ZERO 상태, 계약 QuoteStatus). */
  static parse(input: unknown): Price {
    const o = assertExactKeys(input, ['amount', 'currency']);
    const amount = Decimal.parse(o['amount']);
    if (amount.sign() <= 0) throw new DomainError('PRICE_NOT_POSITIVE', 'price must be > 0');
    return new Price(amount, parseCurrency(o['currency']));
  }

  /** 가격 × 수량 = 금액(정확값, 반올림 없음). */
  times(q: Quantity): Money {
    return Money.of(this.amount.mul(q.toDecimal()), this.currency);
  }
  toJSON(): { amount: string; currency: CurrencyCode } {
    return { amount: this.amount.toString(), currency: this.currency };
  }
}

// ------------------------------------------------------------------ FxRate

/** `rate` = base 1단위당 quote 금액. 통화 합산은 검증된 FxRate로 convert한 뒤에만 한다. */
export class FxRate {
  readonly base: CurrencyCode;
  readonly quote: CurrencyCode;
  readonly rate: Decimal;
  private constructor(base: CurrencyCode, quote: CurrencyCode, rate: Decimal) {
    this.base = base;
    this.quote = quote;
    this.rate = rate;
  }

  static parse(input: unknown): FxRate {
    const o = assertExactKeys(input, ['base', 'quote', 'rate']);
    const base = parseCurrency(o['base']);
    const quote = parseCurrency(o['quote']);
    if (base === quote) throw new DomainError('CURRENCY_UNSUPPORTED', 'fx: base and quote must differ');
    const rate = Decimal.parse(o['rate']);
    if (rate.sign() <= 0) throw new DomainError('PRICE_NOT_POSITIVE', 'fx rate must be > 0');
    return new FxRate(base, quote, rate);
  }

  /** base 통화 금액을 quote 통화로 바꾼다. 결과는 quote 표시 자릿수로, 명시 모드로 반올림한다. */
  convert(m: Money, mode: RoundingMode): Money {
    sameCurrency(m.currency, this.base);
    return Money.of(m.amount.mul(this.rate), this.quote).toCurrencyPrecision(mode);
  }
  toJSON(): { base: CurrencyCode; quote: CurrencyCode; rate: string } {
    return { base: this.base, quote: this.quote, rate: this.rate.toString() };
  }
}
