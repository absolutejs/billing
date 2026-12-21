# Finalizing account invoices in 0.24

## Migration

Freeze legacy issuers at a recorded boundary. Keep old invoices and identify all periods already covered before enabling the new writer. The new tables cannot detect invoices issued elsewhere. Never regenerate paid periods under new rounding rules.

- Supply every priced field explicitly, even when its measured quantity is zero. A missing source is a collection failure. Validate all usage as finite, nonnegative numbers within the safe integer range. Other valid fields do not affect the charge.
- Give the plan its actual three-letter currency. The default is USD. A per-call currency only checks agreement. Select a different plan for another currency.
- Use nonnegative integer sub-units for base and minimum charges. Use a safe positive power of ten for denomination. Rates and quantities may be fractional. Built-in arithmetic uses the decimal spelling of each input, then rounds each flat line or occupied graduated band once. A free tier applies before unit conversion. Tier bounds must increase strictly and end at Infinity. Excess precision in an aggregate that cannot round-trip through a JS number rejects finalization. Choose smaller measurement units upstream.
- Preview callbacks receive the quantity after allowances with unit 1. Their numeric result is validated and rounded. Hosts own callback arithmetic. Prefer declarative rates for simple ratios, including markup via perUnitMicros equal to basis points and unit equal to 10000.

## Shared storage and source ownership

Install @absolutejs/metering 0.10 and use its durable SQLite or PostgreSQL ledger. Apply INVOICE_SCHEMA once before workers start. For PostgreSQL apply METER_POSTGRES_SCHEMA too, use the primary and READ COMMITTED with a single shared schema. Keep SQLite on one persistent host. Separate databases cannot coordinate reservations. Custom transactions must serialize each account, use the same query contract and roll back all writes on rejection.

```ts
import { Database } from "bun:sqlite";
import { createMeter, createSqliteMeterLedger } from "@absolutejs/metering";
import {
  createInvoiceLedger,
  INVOICE_SCHEMA,
} from "@absolutejs/billing/invoices";

const db = new Database("usage.sqlite");
const ledger = createSqliteMeterLedger(db);
db.exec(INVOICE_SCHEMA);
const meter = createMeter({ ledger });
const invoices = createInvoiceLedger({
  ledger,
  meter,
  roster: loadApprovedPeriodRoster,
  verifySupplement: verifyArchivedUsage,
  resolvePrice: loadTrustedHistoricalFunction,
});

const scope = { tenant: "account-7", period: { start, end } };
const { record, created, issues } = await invoices.finalize({
  ...scope,
  revision: "roster-12",
});
const review = await invoices.reconcile(scope);
```

The host must authenticate operators, authorize the account and select a frozen roster revision for the full half-open period. Load it by account, period and revision from an authoritative history. Never echo a customer-supplied list or assume current ownership matches historical ownership. Billing cannot discover omissions in an incorrectly certified roster. A roster might look like this.

```ts
const roster = {
  tenant: "account-7",
  period: { start, end },
  revision: "roster-12",
  complete: true,
  currency: "usd",
  planVersion: "pro-5",
  plan: {
    name: "pro",
    currency: "usd",
    pricedDimensions: {
      requests: { perUnitMicros: 10, freeTier: 1000 },
      messages: { priceVersion: "mail-3" },
    },
  },
  sources: [
    { kind: "meter", id: "project-a", map: { requests: "requests" } },
    { kind: "meter", id: "project-b", map: { requests: "requests" } },
    { kind: "supplement", id: "mail-account-7", map: { count: "messages" } },
  ],
} satisfies import("@absolutejs/billing/invoices").InvoiceRoster;
```

Use stable, globally unique IDs per source kind. Map only additive quantities. Sum across projects before applying account allowances. Never map one underlying event through multiple sources. Each meter must have an exact seal. A trusted supplemental verifier must independently check historical evidence for the requested account, period, source and roster revision. Return tenant, period, source, a stable evidence revision, verified set to true and numeric usage. Supply only the required evidence. Unresolved late events appear in issues and never change a seal.

For custom rates resolve a pure synchronous function by tenant, planVersion, dimension and priceVersion from a trusted historical registry. Retain the exact implementation and inputs. Never execute code from stored records. Missing implementations, changed evidence or pricing drift fail review. Keep historical rosters, supplemental evidence and meter history available for retries and review.

Each account and source can occupy a period once. Matching retries return the original ID and created false. A changed roster, invoice, reservation or plan version binding fails closed. Reconciliation reloads historical evidence, recomputes charges and checks the stored snapshot, totals, plan and reservations. Protect these tables from direct modification and back them up together. This consistency check cannot authenticate a database controlled by an attacker.

Finalization issues a local record only. Use its stable ID for downstream delivery, with a durable delivery queue or scanner and receiver deduplication. A crash can occur after the commit and before the caller sees created. Never use created alone as a payment trigger.

Run `bash scripts/test-invoices-postgres.sh` from the repository for a disposable PostgreSQL race test.
