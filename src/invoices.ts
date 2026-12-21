import {
  computeInvoice,
  createPlan,
  type Invoice,
  type InvoicePeriod,
  type Plan,
  type PricedDimension,
} from "./index";
import { integer, quantity, sum } from "./decimal";
import { text, object, period, currency } from "./validate";

export type Query = (
  sql: string,
  ...values: (string | number | null)[]
) => Promise<Record<string, string | number | null>[]>;
export type InvoiceScope = { tenant: string; period: InvoicePeriod };
export type InvoiceRequest = InvoiceScope & { revision: string };
export type InvoiceSource = {
  kind: "meter" | "supplement";
  id: string;
  /** Source field to plan dimension. */ map: Record<string, string>;
};
type StoredDimension =
  | Exclude<PricedDimension, { price: Function }>
  | { label?: string; freeTier?: number; priceVersion: string };
export type InvoiceRoster = InvoiceRequest & {
  complete: true;
  currency: string;
  planVersion: string;
  plan: Omit<Plan, "pricedDimensions"> & {
    pricedDimensions: Record<string, StoredDimension>;
  };
  sources: InvoiceSource[];
};
type Evidence = InvoiceScope & { usage: Record<string, number> };
type Seal = Evidence & { events: number; sealedAt: number };
export type SupplementalUsage = Evidence & {
  source: string;
  revision: string;
  verified: true;
};
import {
  deliverySchema,
  deliveryEngine,
  type InvoiceDeliveryOptions,
} from "./delivery";
export type {
  InvoiceRoute,
  InvoiceDestination,
  CollectionApproval,
  InvoiceDeliveryOptions,
  DeliveryReview,
  InvoiceBinding,
  InvoiceAcknowledgement,
  InvoiceSettlement,
} from "./delivery";
export {
  createHttpsInvoiceDestination,
  type HttpsInvoiceOptions,
} from "./invoiceHttps";
export type InvoiceLedgerOptions = {
  delivery?: InvoiceDeliveryOptions;
  ledger: {
    transaction<T>(tenant: string, run: (q: Query) => Promise<T>): Promise<T>;
  };
  meter: {
    reconcile(
      tenant: string,
      period: InvoicePeriod,
    ): Promise<{ sealed: boolean; receipt: Seal; unresolved: number }>;
  };
  roster: (scope: InvoiceRequest) => Promise<InvoiceRoster>;
  verifySupplement?: (
    scope: InvoiceRequest & { source: string },
  ) => Promise<SupplementalUsage>;
  resolvePrice?: (key: {
    tenant: string;
    planVersion: string;
    dimension: string;
    priceVersion: string;
  }) => (chargedQuantity: number) => number;
  clock?: () => number;
};
export const INVOICE_SCHEMA =
  [
    "CREATE TABLE IF NOT EXISTS billing_final_invoices(tenant TEXT NOT NULL,lo BIGINT NOT NULL,hi BIGINT NOT NULL,invoice_id TEXT NOT NULL UNIQUE,stamp BIGINT NOT NULL,revision TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tenant,lo))",
    "CREATE TABLE IF NOT EXISTS billing_source_locks(source TEXT PRIMARY KEY)",
    "CREATE TABLE IF NOT EXISTS billing_source_periods(source TEXT NOT NULL,lo BIGINT NOT NULL,hi BIGINT NOT NULL,invoice_id TEXT NOT NULL REFERENCES billing_final_invoices(invoice_id),PRIMARY KEY(source,lo))",
    "CREATE INDEX IF NOT EXISTS billing_sources_by_invoice ON billing_source_periods(invoice_id)",
    "CREATE TABLE IF NOT EXISTS billing_plan_versions(tenant TEXT NOT NULL,version TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tenant,version))",
    ...deliverySchema,
  ].join(";\n") + ";";

function scoped(a: InvoiceScope, b: InvoiceScope) {
  if (
    a.tenant !== b.tenant ||
    a.period.start !== b.period.start ||
    a.period.end !== b.period.end
  )
    throw Error("Invoice scope mismatch");
}
function fields(o: object, allowed: string[]) {
  object(o);
  if (Object.keys(o).some((k) => !allowed.includes(k)))
    throw Error("Unknown invoice field");
}
function normalize(scope: InvoiceScope) {
  text(scope.tenant);
  period(scope.period);
  return {
    tenant: scope.tenant,
    period: { start: scope.period.start, end: scope.period.end },
  };
}
// Stable order, including dimension order in computed line items. The one
// infinite tier boundary has a distinct representation from any finite value.
function canonical(data: unknown) {
  return JSON.stringify(data, (_, v) => {
    if (typeof v === "number" && !Number.isFinite(v))
      throw Error("Nonfinite invoice data");
    if (v && typeof v === "object" && !Array.isArray(v)) {
      object(v);
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, v[k]]),
      );
    }
    return v;
  });
}
function materialize(
  r: InvoiceRoster,
  resolve: InvoiceLedgerOptions["resolvePrice"],
) {
  const p = r.plan;
  fields(p, [
    "name",
    "currency",
    "denomination",
    "minimumChargeMicros",
    "basePriceMicros",
    "rounding",
    "metadata",
    "pricedDimensions",
  ]);
  object(p.pricedDimensions);
  text(r.planVersion);
  if (currency(r.currency) !== currency(p.currency ?? "usd"))
    throw Error("Currency mismatch");
  const dimensions = Object.keys(p.pricedDimensions)
    .sort()
    .map((key) => {
      const d = p.pricedDimensions[key]!;
      fields(d, [
        "priceVersion",
        "perUnitMicros",
        "tiers",
        "freeTier",
        "label",
        "unit",
      ]);
      if ("priceVersion" in d) {
        fields(d, ["priceVersion", "freeTier", "label"]);
        text(d.priceVersion);
        if (!resolve) throw Error("Missing historical price resolver");
        const price = resolve({
          tenant: r.tenant,
          planVersion: r.planVersion,
          dimension: key,
          priceVersion: d.priceVersion,
        });
        if (typeof price !== "function") throw Error("Unknown price version");
        return [key, { label: d.label, freeTier: d.freeTier, price }] as const;
      }
      if (d.tiers)
        for (const t of d.tiers) fields(t, ["upTo", "perUnitMicros"]);
      return [key, d] as const;
    });
  const plan = createPlan({
    ...p,
    pricedDimensions: Object.fromEntries(dimensions),
  });
  // Only validated terminal Infinity is serialized as an unbounded band.
  const snapshot = structuredClone(p);
  for (const d of Object.values(snapshot.pricedDimensions))
    if ("tiers" in d && d.tiers)
      Reflect.set(d.tiers.at(-1)!, "upTo", "unbounded");
  return { plan, snapshot };
}
export type FinalInvoice = {
  id: string;
  finalizedAt: number;
  invoice: Invoice;
  revision: string;
  planVersion: string;
  usage: Record<string, number>;
};
export function createInvoiceLedger({
  ledger,
  delivery,
  meter,
  roster,
  verifySupplement,
  resolvePrice,
  clock = Date.now,
}: InvoiceLedgerOptions) {
  if (
    typeof ledger?.transaction !== "function" ||
    typeof meter?.reconcile !== "function" ||
    typeof roster !== "function" ||
    typeof clock !== "function"
  )
    throw Error(
      "Require durable invoice storage, Metering and a trusted roster",
    );
  for (const fn of [verifySupplement, resolvePrice])
    if (fn !== undefined && typeof fn !== "function")
      throw Error("Invalid invoice callback");
  async function prepare(input: InvoiceRequest) {
    const scope = normalize(input);
    const revision = input.revision;
    text(revision);
    const now = integer(clock());
    if (scope.period.end > now) throw Error("Billing period still open");
    const request = { ...scope, revision };
    const r = structuredClone(await roster(structuredClone(request)));
    scoped(r, scope);
    if (
      r.revision !== revision ||
      r.complete !== true ||
      !Array.isArray(r.sources) ||
      !r.sources.length
    )
      throw Error("Incomplete invoice roster");
    const { plan, snapshot } = materialize(r, resolvePrice);
    const ids = new Set<string>(),
      totals = new Map<string, number[]>();
    const evidence: unknown[] = [],
      issues: { source: string; unresolved: number }[] = [];
    const key = (s: InvoiceSource) => s.kind + "/" + s.id;
    for (const s of r.sources) {
      fields(s, ["kind", "id", "map"]);
      text(s.id);
      object(s.map);
      if (
        !["meter", "supplement"].includes(s.kind) ||
        ids.has(key(s)) ||
        !Object.keys(s.map).length
      )
        throw Error("Invalid or duplicate invoice source");
      ids.add(key(s));
    }
    if (!r.sources.some((s) => s.kind === "meter"))
      throw Error("Missing Metering source");
    r.sources.sort((a, b) => (key(a) < key(b) ? -1 : 1));
    for (const source of r.sources) {
      const { id, map } = source;
      let usage: Record<string, number>;
      if (source.kind === "meter") {
        const result = structuredClone(
          await meter.reconcile(id, { ...scope.period }),
        );
        const receipt = result.receipt;
        scoped(receipt, { tenant: id, period: scope.period });
        if (
          result.sealed !== true ||
          integer(receipt.sealedAt) < scope.period.end ||
          receipt.sealedAt > integer(clock())
        )
          throw Error("Require sealed usage");
        integer(receipt.events);
        integer(result.unresolved);
        if (result.unresolved)
          issues.push({ source: id, unresolved: result.unresolved });
        usage = receipt.usage;
        evidence.push({
          source,
          events: receipt.events,
          sealedAt: receipt.sealedAt,
          usage,
        });
      } else {
        if (!verifySupplement) throw Error("Missing supplemental verifier");
        const extra = structuredClone(
          await verifySupplement({ ...structuredClone(request), source: id }),
        );
        scoped(extra, scope);
        text(extra.revision);
        if (extra.verified !== true || extra.source !== id)
          throw Error("Unverified supplement");
        usage = extra.usage;
        evidence.push({ source, revision: extra.revision, usage });
      }
      object(usage);
      for (const v of Object.values(usage)) quantity(v);
      for (const [field, dimension] of Object.entries(map)) {
        text(field);
        text(dimension);
        if (
          !Object.hasOwn(usage, field) ||
          !Object.hasOwn(plan.pricedDimensions, dimension)
        )
          throw Error("Invalid invoice mapping");
        const values = totals.get(dimension) ?? [];
        values.push(usage[field]!);
        totals.set(dimension, values);
      }
    }
    const usage = Object.fromEntries([...totals].map(([k, v]) => [k, sum(v)]));
    const invoice = computeInvoice({
      ...scope,
      plan,
      usage,
      currency: r.currency,
    });
    const data = {
      invoice,
      usage,
      revision,
      planVersion: r.planVersion,
      plan: snapshot,
      evidence,
    };
    return { scope, data, issues, keys: [...ids].sort() };
  }
  type Prepared = Awaited<ReturnType<typeof prepare>>;
  function output(p: Prepared, id: string, finalizedAt: number): FinalInvoice {
    const { invoice, revision, planVersion, usage } = p.data;
    return { id, finalizedAt, invoice, revision, planVersion, usage };
  }
  async function compare(
    q: Query,
    p: Prepared,
    row: Record<string, string | number | null>,
  ) {
    const { tenant, period } = p.scope;
    const id = row.invoice_id;
    text(id);
    const stamp = integer(Number(row.stamp));
    if (
      stamp < period.end ||
      row.body !== canonical({ id, stamp, data: p.data }) ||
      Number(row.lo) !== period.start ||
      Number(row.hi) !== period.end ||
      row.revision !== p.data.revision
    )
      throw Error("Invoice history conflict");
    const links = await q(
      "SELECT source,lo,hi FROM billing_source_periods WHERE invoice_id=?",
      id,
    );
    const expected = new Set(p.keys);
    if (
      links.length !== expected.size ||
      links.some(
        (l) =>
          !expected.delete(String(l.source)) ||
          Number(l.lo) !== period.start ||
          Number(l.hi) !== period.end,
      )
    )
      throw Error("Invoice source conflict");
    const [plan] = await q(
      "SELECT body FROM billing_plan_versions WHERE tenant=? AND version=?",
      tenant,
      p.data.planVersion,
    );
    if (plan?.body !== canonical(p.data.plan))
      throw Error("Plan version conflict");
    return output(p, id, stamp);
  }
  async function finalize(input: InvoiceRequest) {
    const prepared = await prepare(input);
    const {
      scope: {
        tenant,
        period: { start, end },
      },
      data,
      keys,
      issues,
    } = prepared;
    return ledger.transaction(tenant, async (q) => {
      const rows = await q(
        "SELECT * FROM billing_final_invoices WHERE tenant=? AND lo<? AND hi>?",
        tenant,
        end,
        start,
      );
      if (rows.length > 1) throw Error("Overlapping invoice history");
      if (rows[0])
        return {
          record: await compare(q, prepared, rows[0]),
          issues,
          created: false,
        };
      // Sort shared source locks consistently across accounts. PostgreSQL's
      // upsert takes a row lock. SQLite already holds the writer transaction.
      for (const source of keys) {
        await q(
          "INSERT INTO billing_source_locks(source) VALUES(?) ON CONFLICT(source) DO UPDATE SET source=excluded.source",
          source,
        );
        if (
          (
            await q(
              "SELECT invoice_id FROM billing_source_periods WHERE source=? AND lo<? AND hi>?",
              source,
              end,
              start,
            )
          ).length
        )
          throw Error("Source already invoiced");
      }
      await q(
        "INSERT INTO billing_plan_versions(tenant,version,body) VALUES(?,?,?) ON CONFLICT DO NOTHING",
        tenant,
        data.planVersion,
        canonical(data.plan),
      );
      const [plan] = await q(
        "SELECT body FROM billing_plan_versions WHERE tenant=? AND version=?",
        tenant,
        data.planVersion,
      );
      if (plan?.body !== canonical(data.plan))
        throw Error("Plan version conflict");
      const id = crypto.randomUUID(),
        stamp = integer(clock());
      if (stamp < end) throw Error("Clock moved before period end");
      await q(
        "INSERT INTO billing_final_invoices(tenant,lo,hi,invoice_id,stamp,revision,body) VALUES(?,?,?,?,?,?,?)",
        tenant,
        start,
        end,
        id,
        stamp,
        data.revision,
        canonical({ id, stamp, data }),
      );
      for (const source of keys)
        await q(
          "INSERT INTO billing_source_periods(source,lo,hi,invoice_id) VALUES(?,?,?,?)",
          source,
          start,
          end,
          id,
        );
      const record = output(prepared, id, stamp);
      await engine.reports(q, record);
      return { record, issues, created: true };
    });
  }
  async function reconcile(input: InvoiceScope) {
    const scope = normalize(input);
    const {
      tenant,
      period: { start, end },
    } = scope;
    const lookup =
      "SELECT * FROM billing_final_invoices WHERE tenant=? AND lo=? AND hi=?";
    const [prior] = await ledger.transaction(tenant, (q) =>
      q(lookup, tenant, start, end),
    );
    if (!prior) throw Error("Invoice not found");
    const prepared = await prepare({
      ...scope,
      revision: String(prior.revision),
    });
    return ledger.transaction(tenant, async (q) => {
      const [row] = await q(lookup, tenant, start, end);
      if (!row || row.invoice_id !== prior.invoice_id)
        throw Error("Invoice changed");
      return {
        record: await compare(q, prepared, row),
        issues: prepared.issues,
      };
    });
  }
  const engine = deliveryEngine(ledger, delivery, clock, reconcile);
  return { finalize, reconcile, ...engine.api };
}
