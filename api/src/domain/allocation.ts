// 비중 · 편차 · 편도 turnover · 정수 lot 수량 · 잔여 현금(FR-12, PF-09·PF-10, AC-13·AC-14, ADR-10).
// 규칙: 비중 분모는 현금을 포함한 총자산이다. 경계 판정은 나눗셈 없이 정확한 곱셈 비교로 한다(5%p 경계가 반올림에 흔들리지 않는다).
// 수량은 lot 단위로 내림만 한다. 돈이 모자랄 때 수량을 줄여 맞추지 않는다(자동 축소 없음) — 모자라면 BLOCKED이고 살 수 있는 최대 수량만 알려 준다.
import { Decimal } from './decimal.ts';

/** 표시·저장용 비중의 소수 자리(ADR-10). 판정은 이 값이 아니라 정확한 값으로 한다. */
export const EXACT_WEIGHT_SCALE = 10;
const ZERO = Decimal.ZERO;
const TWO = Decimal.of(2n, 0);

const abs = (d: Decimal): Decimal => (d.sign() < 0 ? d.neg() : d);

export interface WeightInput {
  /** instrument_id 또는 CASH. */
  readonly key: string;
  /** 평가액(현금은 결제 + 미결제). */
  readonly value: Decimal;
  /** 목표 비중. 정책에 없는 보유 종목은 null(청산하지 않고 비교에서도 뺀다). */
  readonly target: Decimal | null;
}

export interface WeightRow {
  readonly key: string;
  readonly value: Decimal;
  readonly actual: Decimal;
  readonly target: Decimal | null;
  /** actual − target(비중 단위, 0.05 = 5%p). 목표가 없으면 null. */
  readonly deviation: Decimal | null;
  /** target × 총자산 − 평가액. 양수면 사야 하는 금액, 음수면 팔아야 하는 금액. 목표가 없으면 null. */
  readonly gap: Decimal | null;
}

/** 총자산(현금 포함)이 양수일 때만 호출한다. 목표와 실제가 같으면 deviation은 정확히 0이다. */
export function compareWeights(total: Decimal, items: readonly WeightInput[]): WeightRow[] {
  if (total.sign() <= 0) throw new RangeError('total assets must be positive');
  return items.map((i) => {
    const hasTarget = i.target !== null;
    const gap = i.target === null ? null : i.target.mul(total).sub(i.value);
    return {
      key: i.key,
      value: i.value,
      actual: i.value.div(total, EXACT_WEIGHT_SCALE, 'HALF_EVEN'),
      target: i.target,
      deviation: hasTarget && gap !== null ? gap.neg().div(total, EXACT_WEIGHT_SCALE, 'HALF_EVEN') : null,
      gap,
    };
  });
}

function withTargets(rows: readonly WeightRow[]): (WeightRow & { gap: Decimal })[] {
  return rows.filter((r): r is WeightRow & { gap: Decimal } => r.gap !== null);
}

/** 가장 큰 |편차|(표시용 scale 10). 목표가 있는 행이 없으면 null. */
export function maxAbsDeviation(rows: readonly WeightRow[]): Decimal | null {
  let max: Decimal | null = null;
  for (const r of rows) {
    if (r.deviation === null) continue;
    const a = abs(r.deviation);
    if (max === null || a.cmp(max) > 0) max = a;
  }
  return max;
}

/** 어느 목표 행이든 |편차| > band 인가. 정확히 같으면 false(경계는 초과가 아니다). band는 비중 단위. */
export function exceedsBand(rows: readonly WeightRow[], band: Decimal, total: Decimal): boolean {
  const limit = band.mul(total);
  return withTargets(rows).some((r) => abs(r.gap).cmp(limit) > 0);
}

/** 편도 turnover = 0.5 × Σ|target − actual| (현금 포함, 표시용 scale 10). */
export function oneWayTurnover(rows: readonly WeightRow[], total: Decimal): Decimal {
  const sum = withTargets(rows).reduce((s, r) => s.add(abs(r.gap)), ZERO);
  return sum.div(total.mul(TWO), EXACT_WEIGHT_SCALE, 'HALF_EVEN');
}

/** turnover > cap 인가. 정확한 비교: Σ|gap| > 2 × cap × 총자산. */
export function turnoverExceeds(rows: readonly WeightRow[], cap: Decimal, total: Decimal): boolean {
  const sum = withTargets(rows).reduce((s, r) => s.add(abs(r.gap)), ZERO);
  return sum.cmp(cap.mul(total).mul(TWO)) > 0;
}

// ------------------------------------------------------------------ 정수 lot

/** 금액 → 수량. lot 배수로 내림한다(가격은 수수료 제외). 금액이 0 이하이면 0. */
export function lotQuantity(amount: Decimal, price: Decimal, lotSize: bigint): bigint {
  if (amount.sign() <= 0 || lotSize < 1n) return 0n;
  const units = amount.div(price, 0, 'DOWN').coef;
  return (units / lotSize) * lotSize;
}

/** 매수 비용 = 수량 × (가격 + 주당 비용). */
export function buyCost(quantity: bigint, price: Decimal, feePerShare: Decimal): Decimal {
  return price.add(feePerShare).mul(Decimal.of(quantity, 0));
}

export interface Affordability {
  readonly quantity: bigint;
  /** 수량 × (가격 + 주당 비용). */
  readonly required: Decimal;
  /** 결제된 현금 − 예약 − 현금 하한. 음수일 수 있다(그때는 아무것도 살 수 없다). */
  readonly available: Decimal;
  readonly ok: boolean;
  /** required − available(모자랄 때만 양수, 아니면 0). */
  readonly shortfall: Decimal;
  /** 지금 가용금으로 살 수 있는 최대 수량(lot 배수). 안내용이며 수량을 대신 바꾸지 않는다. */
  readonly maxAffordableQty: bigint;
  /** 이 수량을 사고 남는 결제 현금(하한 포함). */
  readonly remainingCash: Decimal;
  /** 이 수량을 사고 남는 가용금(하한 제외). */
  readonly availableAfter: Decimal;
}

export interface AffordabilityInput {
  readonly quantity: bigint;
  readonly price: Decimal;
  readonly feePerShare: Decimal;
  readonly lotSize: bigint;
  readonly settledCash: Decimal;
  readonly reserved: Decimal;
  readonly cashFloor: Decimal;
}

/** 결제된 현금만으로 이 수량을 살 수 있는가(AC-16: 미결제 매도대금은 들어가지 않는다). */
export function affordability(i: AffordabilityInput): Affordability {
  const required = buyCost(i.quantity, i.price, i.feePerShare);
  const available = i.settledCash.sub(i.reserved).sub(i.cashFloor);
  const ok = required.cmp(available) <= 0;
  const unit = i.price.add(i.feePerShare);
  const maxUnits = available.sign() <= 0 ? 0n : available.div(unit, 0, 'DOWN').coef;
  return {
    quantity: i.quantity,
    required,
    available,
    ok,
    shortfall: ok ? ZERO : required.sub(available),
    maxAffordableQty: i.lotSize < 1n ? 0n : (maxUnits / i.lotSize) * i.lotSize,
    remainingCash: i.settledCash.sub(required),
    availableAfter: available.sub(required),
  };
}

export interface LotPlan extends Affordability {
  /** 목표 금액을 lot 단위로 내림한 수량(= quantity). */
  readonly targetAmount: Decimal;
}

/** 목표 매수 금액 → 정수 lot 수량 + 비용·잔여 현금·가용. 모자라도 수량을 줄이지 않는다(ok=false로 알린다). */
export function planBuyFromAmount(targetAmount: Decimal, i: Omit<AffordabilityInput, 'quantity'>): LotPlan {
  const quantity = lotQuantity(targetAmount, i.price, i.lotSize);
  return { ...affordability({ ...i, quantity }), targetAmount };
}
