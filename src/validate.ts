import type { InvoicePeriod, Plan } from "./index";
import { integer, quantity } from "./decimal";
export function text(s: unknown): asserts s is string {
  if (
    typeof s !== "string" ||
    !s.trim() ||
    s !== s.trim() ||
    s.length > 512 ||
    /[\x00-\x1F]/.test(s) ||
    !s.isWellFormed()
  )
    throw Error("Invalid billing identifier");
}
export function object(o: unknown) {
  if (
    !o ||
    typeof o !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(o)) ||
    Reflect.ownKeys(o).some(
      (k) =>
        typeof k !== "string" ||
        !Object.getOwnPropertyDescriptor(o, k)?.enumerable ||
        !("value" in Object.getOwnPropertyDescriptor(o, k)!),
    )
  )
    throw Error("Expected billing data object");
}
export function period(p: InvoicePeriod) {
  object(p);
  integer(p.start);
  integer(p.end);
  if (p.start >= p.end) throw Error("Invalid billing period");
}
export function currency(c: string) {
  if (typeof c !== "string" || !/^[a-zA-Z]{3}$/.test(c))
    throw Error("Invalid billing currency");
  return c.toLowerCase();
}
export function validatePlan(plan: Plan) {
  object(plan);
  text(plan.name);
  object(plan.pricedDimensions);
  if (plan.currency !== undefined) currency(plan.currency);
  if (
    plan.rounding !== undefined &&
    !["truncate", "round-half-up"].includes(plan.rounding)
  )
    throw Error("Invalid rounding");
  if (
    plan.denomination !== undefined &&
    (!Number.isSafeInteger(plan.denomination) ||
      !/^10*$/.test(String(plan.denomination)))
  )
    throw Error("Invalid denomination");
  if (plan.metadata !== undefined) {
    object(plan.metadata);
    for (const v of Object.values(plan.metadata))
      if (typeof v !== "string") throw Error("Invalid metadata");
  }
  for (const v of [plan.minimumChargeMicros, plan.basePriceMicros])
    if (v !== undefined) integer(v);
  for (const [key, dim] of Object.entries(plan.pricedDimensions)) {
    text(key);
    object(dim);
    if (
      [
        "base",
        "minimum-charge-adjustment",
        "__proto__",
        "constructor",
        "prototype",
      ].includes(key)
    )
      throw Error("Reserved billing dimension");
    if (dim.unit !== undefined && !quantity(dim.unit))
      throw Error("Invalid billing unit");
    if (dim.freeTier !== undefined) quantity(dim.freeTier);
    if (dim.label !== undefined) text(dim.label);
    if (
      [dim.price, dim.tiers, dim.perUnitMicros].filter((v) => v !== undefined)
        .length !== 1
    )
      throw Error("Require exactly one pricing strategy");
    if (dim.perUnitMicros !== undefined) quantity(dim.perUnitMicros);
    else if (dim.price !== undefined) {
      if (
        typeof dim.price !== "function" ||
        (dim.unit !== undefined && dim.unit !== 1)
      )
        throw Error("Invalid custom price");
    } else {
      const tiers = dim.tiers;
      if (!Array.isArray(tiers) || !tiers.length)
        throw Error("Dimension has no tiers");
      if (tiers.at(-1)?.upTo !== Infinity)
        throw Error("Final tier requires Infinity");
      let prev = 0;
      for (const [i, tier] of tiers.entries()) {
        object(tier);
        quantity(tier.perUnitMicros);
        if (i < tiers.length - 1) quantity(tier.upTo);
        if (tier.upTo <= prev) throw Error("Tier bounds must increase");
        prev = tier.upTo;
      }
    }
  }
  return plan;
}
