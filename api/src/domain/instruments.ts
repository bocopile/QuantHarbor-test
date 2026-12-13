// 종목 카탈로그(FR-03, AC-4). 합성 허용 목록의 주식·일반 ETF만 SUPPORTED다.
import { parseCurrency, type CurrencyCode } from './decimal.ts';
import { DomainError, type DomainErrorCode } from './errors.ts';
import { assertExactKeys } from './validate.ts';

export type InstrumentMarket = 'US' | 'KR' | 'UNKNOWN';
export type ProductType = 'STOCK' | 'ETF' | 'LEVERAGED_ETF' | 'UNKNOWN';
export type SupportStatus = 'SUPPORTED' | 'EXCLUDED' | 'UNKNOWN';
export type InstrumentReason = 'INSTRUMENT_EXCLUDED_LEVERAGED' | 'INSTRUMENT_UNKNOWN';

export interface Instrument {
  readonly instrumentId: string;
  readonly market: InstrumentMarket;
  readonly exchange: string;
  readonly currency: CurrencyCode | null;
  readonly productType: ProductType;
  readonly supportStatus: SupportStatus;
  readonly statusReason: InstrumentReason | null;
  readonly lotSize: bigint;
}

export type Eligibility =
  | { readonly eligible: true; readonly instrument: Instrument }
  | { readonly eligible: false; readonly instrumentId: string; readonly code: InstrumentReason };

const MARKETS: readonly string[] = ['US', 'KR', 'UNKNOWN'];
const PRODUCTS: readonly string[] = ['STOCK', 'ETF', 'LEVERAGED_ETF', 'UNKNOWN'];
const STATUSES: readonly string[] = ['SUPPORTED', 'EXCLUDED', 'UNKNOWN'];

function oneOf<T extends string>(v: unknown, allowed: readonly string[], field: string): T {
  if (typeof v === 'string' && allowed.includes(v)) return v as T;
  throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', `invalid ${field}`, { field });
}

function parseInstrument(raw: unknown): Instrument {
  const o = assertExactKeys(
    raw,
    ['instrument_id', 'market', 'exchange', 'currency', 'product_type', 'support_status', 'status_reason', 'lot_size'],
  );
  const id = o['instrument_id'];
  const lot = o['lot_size'];
  if (typeof id !== 'string' || id === '') throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'invalid instrument_id', { field: 'instrument_id' });
  if (typeof o['exchange'] !== 'string') throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'invalid exchange', { field: 'exchange' });
  if (typeof lot !== 'number' || !Number.isSafeInteger(lot) || lot < 1) {
    throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'invalid lot_size', { field: 'lot_size' });
  }
  const market = oneOf<InstrumentMarket>(o['market'], MARKETS, 'market');
  const productType = oneOf<ProductType>(o['product_type'], PRODUCTS, 'product_type');
  const supportStatus = oneOf<SupportStatus>(o['support_status'], STATUSES, 'support_status');
  const currency = o['currency'] === null ? null : parseCurrency(o['currency']);
  const expectedReason: InstrumentReason | null =
    supportStatus === 'EXCLUDED' ? 'INSTRUMENT_EXCLUDED_LEVERAGED' : supportStatus === 'UNKNOWN' ? 'INSTRUMENT_UNKNOWN' : null;
  if (o['status_reason'] !== expectedReason) {
    throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'status_reason does not match support_status', { field: 'status_reason' });
  }
  // DB CHECK와 같은 규칙: SUPPORTED는 통화가 있고, 시장이 알려졌고, 주식·일반 ETF여야 한다.
  if (supportStatus === 'SUPPORTED' && (currency === null || market === 'UNKNOWN' || (productType !== 'STOCK' && productType !== 'ETF'))) {
    throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'SUPPORTED requires known market/currency and STOCK|ETF', { field: 'support_status' });
  }
  return { instrumentId: id, market, exchange: o['exchange'], currency, productType, supportStatus, statusReason: expectedReason, lotSize: BigInt(lot) };
}

export class InstrumentCatalog {
  private readonly byId: ReadonlyMap<string, Instrument>;

  private constructor(items: readonly Instrument[]) {
    const map = new Map<string, Instrument>();
    for (const i of items) {
      if (map.has(i.instrumentId)) throw new RangeError(`duplicate instrument ${i.instrumentId}`);
      map.set(i.instrumentId, i);
    }
    this.byId = map;
  }

  static fromJson(raw: unknown): InstrumentCatalog {
    if (!Array.isArray(raw)) throw new DomainError('SCHEMA_REQUIRED_FIELD_MISSING', 'instruments array expected', { field: 'instruments' });
    return new InstrumentCatalog(raw.map(parseInstrument));
  }

  list(): readonly Instrument[] {
    return [...this.byId.values()];
  }

  get(id: string): Instrument | undefined {
    return this.byId.get(id);
  }

  /** 후보 대상이 될 수 있는가. 목록에 없는 종목도 막는다(fail-closed). */
  candidateEligibility(id: string): Eligibility {
    const instrument = this.byId.get(id);
    if (instrument === undefined) return { eligible: false, instrumentId: id, code: 'INSTRUMENT_UNKNOWN' };
    if (instrument.supportStatus === 'SUPPORTED') return { eligible: true, instrument };
    return { eligible: false, instrumentId: id, code: instrument.statusReason ?? 'INSTRUMENT_UNKNOWN' };
  }

  /** 후보 대상이 될 수 없으면 오류 코드를 던진다. */
  requireEligible(id: string): Instrument {
    const e = this.candidateEligibility(id);
    if (e.eligible) return e.instrument;
    const code: DomainErrorCode = e.code;
    throw new DomainError(code, `instrument ${id} cannot be a candidate target`, { instrument_id: id });
  }
}
