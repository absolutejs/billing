// Exact rational arithmetic over the decimal spelling of each input number.
// Round only at the pricing boundary, once per flat line or graduated band.
export function quantity(n: number) {
  if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER)
    throw Error("Invalid billing quantity");
  return n;
}
export function integer(n: number) {
  if (!Number.isSafeInteger(n) || n < 0)
    throw Error("Invalid or unsafe billing amount");
  return n;
}
export function decimal(n: number) {
  const [mantissa, exp] = String(quantity(n)).split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const power = Number(exp ?? 0) - fraction.length;
  return {
    n: BigInt(whole! + fraction) * 10n ** BigInt(Math.max(0, power)),
    d: 10n ** BigInt(Math.max(0, -power)),
  };
}
type Ratio = ReturnType<typeof decimal>;
export function subtract(a: Ratio, b: Ratio) {
  const n = a.n * b.d - b.n * a.d;
  return { n: n > 0n ? n : 0n, d: a.d * b.d };
}
export function divide(a: Ratio, b: Ratio) {
  if (!b.n) throw Error("Invalid billing unit");
  return { n: a.n * b.d, d: a.d * b.n };
}
export function value(a: Ratio) {
  if (!a.n) return 0;
  const x = String(a.n),
    y = String(a.d);
  const offset = y.length - x.length + 22;
  const scale = Math.max(0, offset);
  const result = quantity(
    Number(String((a.n * 10n ** BigInt(scale)) / a.d) + "e-" + scale),
  );
  if (!result) throw Error("Billing quantity underflow");
  return result;
}
export function charge(units: Ratio, rate: number, rounding: string) {
  const r = decimal(rate),
    d = units.d * r.d;
  return integer(
    Number((units.n * r.n + (rounding === "round-half-up" ? d / 2n : 0n)) / d),
  );
}
export function sum(numbers: number[]) {
  let n = 0n,
    d = 1n;
  for (const v of numbers) {
    const a = decimal(v);
    if (a.d > d) {
      n *= a.d / d;
      d = a.d;
    }
    n += a.n * (d / a.d);
  }
  const result = value({ n, d }),
    exact = decimal(result);
  if (exact.n * d !== n * exact.d)
    throw Error("Usage aggregation loses precision");
  return result;
}
