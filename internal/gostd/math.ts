// Go math package subset (PORTING.md section 2). Keep signed zero
// through rounding and use bigint for the full IEEE 754 bit pattern.

export const maxFloat64 = Number.MAX_VALUE;
export const smallestNonzeroFloat64 = Number.MIN_VALUE;
export const maxInt64 = (1n << 63n) - 1n;
export const maxUint64 = (1n << 64n) - 1n;

function roundMagnitude(x: number, even: boolean): number {
  if (!Number.isFinite(x) || x === 0) return x;
  const magnitude = Math.abs(x);
  const whole = Math.trunc(magnitude);
  // Adding 0.5 first would round the predecessor of 0.5 up to 1.
  const fraction = magnitude - whole;
  const up = fraction > 0.5 || (fraction === 0.5 && (!even || whole % 2 === 1));
  const rounded = up ? whole + 1 : whole;
  return x < 0 ? -rounded : rounded;
}

export function round(x: number): number {
  return roundMagnitude(x, false);
}

export function roundToEven(x: number): number {
  return roundMagnitude(x, true);
}

export function trunc(x: number): number {
  return Math.trunc(x);
}

export function floor(x: number): number {
  return Math.floor(x);
}

export function ceil(x: number): number {
  return Math.ceil(x);
}

export function abs(x: number): number {
  return Math.abs(x);
}

export function copysign(x: number, y: number): number {
  const sign = 1n << 63n;
  return float64fromBits((float64bits(x) & (sign - 1n)) | (float64bits(y) & sign));
}

// Go math.Max/Min check the absorbing infinity before NaN, unlike
// JS Math.max/min (and Go's builtin max/min): Max(+Inf, NaN) is
// +Inf and Min(-Inf, NaN) is -Inf, while the opposite infinities
// still propagate NaN.
export function max(x: number, y: number): number {
  if (x === Infinity || y === Infinity) return Infinity;
  return Math.max(x, y);
}

export function min(x: number, y: number): number {
  if (x === -Infinity || y === -Infinity) return -Infinity;
  return Math.min(x, y);
}

export function mathIsNaN(x: number): boolean {
  return Number.isNaN(x);
}

export function mathIsInf(x: number, sign: number): boolean {
  return (sign >= 0 && x === Infinity) || (sign <= 0 && x === -Infinity);
}

export function inf(sign: number): number {
  return sign < 0 ? -Infinity : Infinity;
}

export function nan(): number {
  return float64fromBits(0x7ff8000000000001n);
}

export function fround(x: number): number {
  return Math.fround(x);
}

export function float64bits(x: number): bigint {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  return view.getBigUint64(0);
}

export function float64fromBits(b: bigint): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, b);
  return view.getFloat64(0);
}
