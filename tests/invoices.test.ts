import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteMeterLedger } from "@absolutejs/metering";
import { INVOICE_SCHEMA, type InvoiceLedgerOptions } from "../src/invoices";
import { request, handler, service, roster } from "./invoiceFixture";
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "billing-"));
  const handles: Database[] = [],
    services: ReturnType<typeof service>[] = [];
  const open = (o?: Partial<InvoiceLedgerOptions>) => {
    const db = new Database(join(dir, "test.sqlite"));
    handles.push(db);
    const ledger = createSqliteMeterLedger(db);
    db.exec(INVOICE_SCHEMA);
    const s = service(ledger, o);
    services.push(s);
    return { ...s, db };
  };
  return {
    open,
    async [Symbol.asyncDispose]() {
      for (const s of services) await s.meter.dispose();
      for (const h of handles) h.close();
      rmSync(dir, { recursive: true });
    },
  };
}
test("sealed projects plus verified supplement, replay and late issues survive restart", async () => {
  await using f = fixture();
  const a = f.open();
  await a.seed();
  await a.meter.record({ ...handler("a"), eventId: "late" });
  const first = await a.invoices.finalize(request);
  expect(first.created).toBe(true);
  expect(first.record.invoice.totalMicros).toBe(21);
  expect(first.issues).toEqual([{ source: "a", unresolved: 1 }]);
  await a.meter.dispose();
  a.db.close();
  const b = f.open();
  await b.meter.record({ ...handler("b"), eventId: "late" });
  const replay = await b.invoices.finalize(request);
  expect(replay.created).toBe(false);
  expect(replay.record).toEqual(first.record);
  expect(replay.issues).toHaveLength(2);
  expect((await b.invoices.reconcile(request)).record).toEqual(first.record);
  await expect(
    b.invoices.finalize({ ...request, revision: "changed" }),
  ).rejects.toThrow("conflict");
  await expect(
    b.invoices.finalize({ ...request, tenant: "another" }),
  ).rejects.toThrow("Source already");
});
test("unsealed, incomplete, unverified and mismatched sources stop pricing", async () => {
  await using f = fixture();
  const a = f.open();
  await expect(a.invoices.finalize(request)).rejects.toThrow("sealed");
  await a.seed();
  for (const patch of [
    { roster: async (s) => ({ ...roster(s), tenant: "wrong" }) },
    { roster: async (s) => ({ ...roster(s), complete: false as never }) },
    {
      roster: async (s) => {
        const r = roster(s);
        r.sources.pop();
        return r;
      },
    },
    {
      roster: async (s) => {
        const r = roster(s);
        r.sources.push(r.sources[0]!);
        return r;
      },
    },
    { verifySupplement: undefined },
    {
      verifySupplement: async (s) => ({
        ...s,
        source: "other",
        revision: "e1",
        usage: { count: 3 },
        verified: true as const,
      }),
    },
    { resolvePrice: undefined },
  ] as Partial<InvoiceLedgerOptions>[]) {
    await expect(f.open(patch).invoices.finalize(request)).rejects.toThrow();
  }
  expect(a.db.query("SELECT * FROM billing_final_invoices").all()).toHaveLength(
    0,
  );
});
test("rollback, historical drift and missing reservations", async () => {
  await using f = fixture();
  const a = f.open();
  await a.seed();
  a.db.exec(
    "CREATE TRIGGER stop BEFORE INSERT ON billing_source_periods BEGIN SELECT RAISE(ABORT,'blocked');END",
  );
  await expect(a.invoices.finalize(request)).rejects.toThrow("blocked");
  expect(a.db.query("SELECT * FROM billing_final_invoices").all()).toHaveLength(
    0,
  );
  a.db.exec("DROP TRIGGER stop");
  await a.invoices.finalize(request);
  for (const patch of [
    { resolvePrice: () => (n) => n + 10 },
    {
      roster: async (s) => {
        const r = roster(s);
        r.plan.name = "changed";
        return r;
      },
    },
    {
      verifySupplement: async (s) => ({
        ...s,
        revision: "changed",
        verified: true as const,
        usage: { count: 3 },
      }),
    },
  ] as Partial<InvoiceLedgerOptions>[])
    await expect(f.open(patch).invoices.reconcile(request)).rejects.toThrow(
      "conflict",
    );
  a.db.exec("DELETE FROM billing_source_periods WHERE source='meter/a'");
  await expect(a.invoices.reconcile(request)).rejects.toThrow(
    "source conflict",
  );
});
test("changing prices requires a new plan version and overlap fails", async () => {
  await using f = fixture();
  const a = f.open();
  await a.seed();
  await a.invoices.finalize(request);
  const next = { ...request, period: { start: 20, end: 40 } };
  for (const id of ["a", "b"]) await a.meter.seal(id, next.period);
  const changed = f.open({
    roster: async (s) => {
      const r = roster(s);
      r.plan.basePriceMicros = 3;
      return r;
    },
  });
  await expect(changed.invoices.finalize(next)).rejects.toThrow("Plan version");
  expect((await a.invoices.finalize(next)).created).toBe(true);
  const overlap = { ...request, period: { start: 15, end: 35 } };
  const other = f.open({
    roster: async (s) => {
      const r = roster(s);
      r.sources = [
        { kind: "meter", id: "c", map: { requests: "requests" } },
        r.sources[2]!,
      ];
      return r;
    },
  });
  await a.meter.seal("c", overlap.period);
  await expect(other.invoices.finalize(overlap)).rejects.toThrow("Overlapping");
  await expect(
    other.invoices.finalize({ ...overlap, tenant: "else" }),
  ).rejects.toThrow("Source already");
});

import type {
  CollectionApproval,
  InvoiceDestination,
  InvoiceBinding,
} from "../src/invoices";
const tenant = request.tenant;
const reporting = (
  submit: InvoiceDestination["submit"],
  mode: InvoiceDestination["mode"] = "review",
): InvoiceDestination => ({
  id: "report",
  kind: "report",
  mode,
  account: "bookkeeper",
  binding: "reports/v1",
  submit,
  lookup: async () => {
    throw Error("offline");
  },
});
const approved = (invoiceId: string): CollectionApproval => ({
  tenant,
  invoiceId,
  actor: "staff",
  customer: "customer1",
  account: "merchant",
  currency: "usd",
  totalMicros: 21,
  denomination: 1_000_000,
  minorDigits: 6,
  amountMinor: 21,
  approvalId: "grant",
  destination: "collect",
});
const ack = async ({ body }: { body: string }) => ({
  ...JSON.parse(body).binding,
  externalId: "external",
});
const audit = { actor: "reviewer", reason: "receiver log checked" };
test("report rows roll back with finalization and audited backfill never collects", async () => {
  await using f = fixture();
  const opts = { delivery: { destinations: [reporting(ack)] } };
  const a = f.open(opts);
  await a.seed();
  a.db.exec(
    "CREATE TRIGGER stop BEFORE INSERT ON billing_delivery BEGIN SELECT RAISE(ABORT,'queue failed');END",
  );
  await expect(a.invoices.finalize(request)).rejects.toThrow("queue failed");
  expect(a.db.query("SELECT * FROM billing_final_invoices").all()).toHaveLength(
    0,
  );
  a.db.exec("DROP TRIGGER stop");
  const { record } = await f.open().invoices.finalize(request);
  await a.invoices.finalize(request);
  const scope = { tenant, invoiceId: record.id };
  expect(await a.invoices.invoiceDeliveries(scope)).toEqual([]);
  const input = { ...scope, destination: "report", ...audit };
  const key = await a.invoices.backfillReport(input);
  expect(await a.invoices.backfillReport(input)).toBe(key);
  expect(await a.invoices.deliveryHistory({ tenant, key })).toMatchObject([
    { action: "backfill", ...audit },
  ]);
  await expect(
    a.invoices.backfillReport({ ...input, tenant: "other" }),
  ).rejects.toThrow();
  expect(await a.invoices.drainInvoices(tenant)).toEqual([
    { key, status: "accepted" },
  ]);
});
test("durable retries use identical key and bytes after lost confirmation and restart", async () => {
  await using f = fixture();
  let now = Date.now() + 10000;
  const sent: string[] = [];
  const d = reporting(async (msg) => {
    sent.push(msg.key + msg.body);
    return ack(msg);
  }, "durable-idempotency");
  const options = { delivery: { destinations: [d] }, clock: () => now };
  const a = f.open(options);
  await a.seed();
  await a.invoices.finalize(request);
  a.db.exec(
    "CREATE TRIGGER stop BEFORE UPDATE ON billing_delivery WHEN NEW.state='accepted' BEGIN SELECT RAISE(ABORT,'lost'); END",
  );
  const [r] = await a.invoices.drainInvoices(tenant);
  expect(r?.status).toBe("retry");
  a.db.exec("DROP TRIGGER stop");
  await a.meter.dispose();
  a.db.close();
  const b = f.open(options);
  expect(await b.invoices.drainInvoices(tenant)).toEqual([]);
  now += 1100;
  await expect(
    f
      .open({
        ...options,
        delivery: { destinations: [{ ...d, binding: "other" }] },
      })
      .invoices.deliverInvoice({ tenant, key: r!.key }),
  ).rejects.toThrow("configuration");
  await Promise.all([
    b.invoices.drainInvoices(tenant),
    b.invoices.drainInvoices(tenant),
  ]);
  expect(sent.length).toBe(2);
  expect(sent[0]).toBe(sent[1]);
  expect(await b.invoices.drainInvoices(tenant)).toEqual([]);
});
test("expired claims require review and a late worker cannot overwrite a newer decision", async () => {
  await using f = fixture();
  let now = Date.now() + 10000;
  const gate = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>();
  let attempts = 0;
  const d = reporting(async (msg) => {
    if (++attempts === 1) {
      started.resolve();
      await gate.promise;
    }
    return ack(msg);
  });
  const a = f.open({ clock: () => now, delivery: { destinations: [d] } });
  await a.seed();
  await a.invoices.finalize(request);
  const old = a.invoices.drainInvoices(tenant);
  await started.promise;
  expect(await a.invoices.deliveryWork({ tenant, task: "review" })).toEqual([]);
  now += 20001;
  const [held] = await a.invoices.deliveryWork({ tenant, task: "review" });
  expect(await a.invoices.drainInvoices(tenant)).toEqual([]);
  const review = {
    tenant,
    key: held!.key,
    token: held!.token,
    decision: "replay" as const,
    confirmedNoEffect: true as const,
    ...audit,
  };
  await a.invoices.reviewDelivery(review);
  await expect(a.invoices.reviewDelivery(review)).rejects.toThrow("Stale");
  expect((await a.invoices.drainInvoices(tenant))[0]?.status).toBe("accepted");
  gate.resolve();
  expect((await old)[0]?.status).toBe("blocked");
  expect(
    (
      await a.invoices.invoiceDeliveries({ tenant, invoiceId: held!.invoiceId })
    )[0]?.state,
  ).toBe("accepted");
});
test("collection requires exact units, owner, amount and one approval across destinations", async () => {
  await using f = fixture();
  const d: InvoiceDestination = {
    id: "collect",
    kind: "collect",
    account: "merchant",
    binding: "live",
    mode: "review",
    minorDigits: { usd: 6 },
    submit: ack,
    lookup: async () => null,
  };
  let grant: CollectionApproval;
  const approval = async () => grant;
  const opts = {
    delivery: { destinations: [d, { ...d, id: "other" }], approval },
  };
  const a = f.open(opts);
  await a.seed();
  const { record } = await a.invoices.finalize(request);
  const input = { tenant, approvalId: "grant" };
  grant = approved(record.id);
  expect(
    await a.invoices.invoiceDeliveries({ tenant, invoiceId: record.id }),
  ).toEqual([]);
  const cents = f.open({
    delivery: { destinations: [{ ...d, minorDigits: { usd: 2 } }], approval },
  });
  await expect(cents.invoices.authorizeCollection(input)).rejects.toThrow(
    "representable",
  );
  for (const patch of [
    { tenant: "other" },
    { amountMinor: 20 },
    { currency: "eur" },
    { account: "wrong" },
    { customer: "" },
    { approvalId: "other" },
    { denomination: 100 },
    { totalMicros: 20 },
  ]) {
    grant = { ...approved(record.id), ...patch };
    await expect(a.invoices.authorizeCollection(input)).rejects.toThrow();
  }
  grant = approved(record.id);
  const key = await a.invoices.authorizeCollection(input);
  expect(await a.invoices.authorizeCollection(input)).toBe(key);
  grant = { ...grant, destination: "other", approvalId: "another" };
  await expect(
    a.invoices.authorizeCollection({ ...input, approvalId: "another" }),
  ).rejects.toThrow();
  expect(
    await a.invoices.invoiceDeliveries({ tenant, invoiceId: record.id }),
  ).toHaveLength(1);
});
test("only a bound fresh lookup updates money, payment retries never resubmit", async () => {
  await using f = fixture();
  let binding: InvoiceBinding,
    grant: CollectionApproval,
    n = 0,
    result: Record<string, unknown> = {};
  const d: InvoiceDestination = {
    id: "collect",
    kind: "collect",
    account: "merchant",
    binding: "provider",
    mode: "review",
    minorDigits: { usd: 6 },
    async submit(msg) {
      n++;
      binding = JSON.parse(msg.body).binding;
      return { ...binding, externalId: "id", status: "paid" };
    },
    async lookup() {
      return { ...binding, externalId: "id", ...result };
    },
  };
  const a = f.open({
    delivery: { destinations: [d], approval: async () => grant },
  });
  await a.seed();
  const { record } = await a.invoices.finalize(request);
  grant = approved(record.id);
  const ref = {
    tenant,
    key: await a.invoices.authorizeCollection({ tenant, approvalId: "grant" }),
  };
  await a.invoices.drainInvoices(tenant);
  const view = async () =>
    (await a.invoices.invoiceDeliveries({ tenant, invoiceId: record.id }))[0]!;
  expect((await view()).settlement).toBeNull();
  let version = 0;
  for (const [status, paidMinor, refundedMinor, disputedMinor] of [
    ["pending", 0, 0, 0],
    ["failed", 0, 0, 0],
    ["partial", 5, 0, 0],
    ["paid", 21, 0, 0],
    ["disputed", 21, 0, 6],
    ["refunded", 21, 3, 0],
  ] as const) {
    result = {
      version: ++version,
      status,
      paidMinor,
      refundedMinor,
      disputedMinor,
    };
    expect(await a.invoices.refreshSettlement(ref)).toBe("verified");
    expect((await view()).settlement?.status).toBe(status);
    expect(await a.invoices.drainInvoices(tenant)).toEqual([]);
  }
  expect(await a.invoices.refreshSettlement(ref)).toBe("unchanged");
  for (const patch of [
    { version: 1 },
    { customer: "different" },
    { paidMinor: 22 },
    { refundedMinor: 2 },
    { externalId: "other" },
    { currency: "eur" },
  ]) {
    const good = result;
    result = { ...good, ...patch };
    expect(await a.invoices.refreshSettlement(ref)).toBe("review");
    const held = await view();
    expect(held.settlement?.version).toBe(version);
    await expect(
      a.invoices.reviewDelivery({
        ...ref,
        token: held.token,
        ...audit,
        decision: "replay",
        confirmedNoEffect: true,
      }),
    ).rejects.toThrow();
    result = good;
    expect(
      await a.invoices.reviewDelivery({
        ...ref,
        token: held.token,
        ...audit,
        decision: "confirm",
      }),
    ).toBe("verified");
  }
  expect(n).toBe(1);
});
test("zero totals are report only and a timed out send never discloses provider text", async () => {
  await using f = fixture();
  const d: InvoiceDestination = {
    id: "collect",
    kind: "collect",
    account: "merchant",
    binding: "provider",
    mode: "review",
    minorDigits: { usd: 6 },
    submit: ack,
    lookup: async () => null,
  };
  let grant: CollectionApproval,
    aborted = false;
  const a = f.open({
    roster: async (s) => {
      const r = roster(s);
      r.plan.pricedDimensions = {
        requests: { perUnitMicros: 0 },
        messages: { perUnitMicros: 0 },
      };
      return r;
    },
    delivery: {
      timeoutMs: 30,
      destinations: [
        d,
        reporting(
          async ({ signal }) =>
            new Promise(
              (_, reject) =>
                (signal.onabort = () => {
                  aborted = true;
                  reject(Error("PRIVATE_MARKER"));
                }),
            ),
        ),
      ],
      approval: async () => grant,
    },
  });
  await a.seed();
  const { record } = await a.invoices.finalize(request);
  grant = { ...approved(record.id), amountMinor: 0, totalMicros: 0 };
  await expect(
    a.invoices.authorizeCollection({ tenant, approvalId: "grant" }),
  ).rejects.toThrow("Zero");
  const [result] = await a.invoices.drainInvoices(tenant);
  expect(result?.status).toBe("review");
  expect(aborted).toBe(true);
  expect(
    JSON.stringify(
      await a.invoices.deliveryHistory({ tenant, key: result!.key }),
    ),
  ).not.toContain("PRIVATE_MARKER");
});
test("worker rechecks approval and requires verified review of a malformed receipt", async () => {
  await using f = fixture();
  let calls = 0,
    grant: CollectionApproval,
    binding: InvoiceBinding;
  const d: InvoiceDestination = {
    kind: "collect",
    account: "merchant",
    id: "collect",
    binding: "live",
    mode: "durable-idempotency",
    minorDigits: { usd: 6 },
    async submit({ body }) {
      calls++;
      binding = JSON.parse(body).binding;
      return { ...binding, customer: "wrong", externalId: "id" };
    },
    async lookup() {
      return {
        ...binding,
        externalId: "id",
        version: 1,
        status: "pending",
        paidMinor: 0,
        disputedMinor: 0,
        refundedMinor: 0,
      };
    },
  };
  const a = f.open({
    delivery: { destinations: [d], approval: async () => grant },
  });
  await a.seed();
  const { record } = await a.invoices.finalize(request);
  grant = approved(record.id);
  const key = await a.invoices.authorizeCollection({
    tenant,
    approvalId: "grant",
  });
  for (const patch of [
    { customer: "other" },
    { actor: "unknown" },
    { currency: "cad" },
  ]) {
    grant = { ...approved(record.id), ...patch };
    expect(await a.invoices.drainInvoices(tenant)).toEqual([
      { key, status: "blocked" },
    ]);
  }
  expect(calls).toBe(0);
  grant = approved(record.id);
  expect(await a.invoices.drainInvoices(tenant)).toEqual([
    { key, status: "review" },
  ]);
  const [pending] = await a.invoices.deliveryWork({ tenant, task: "review" });
  expect(
    await a.invoices.reviewDelivery({
      tenant,
      key,
      token: pending!.token,
      ...audit,
      decision: "confirm",
    }),
  ).toBe("verified");
  expect(
    (await a.invoices.deliveryWork({ tenant, task: "settlement" }))[0]
      ?.settlement?.status,
  ).toBe("pending");
  expect(calls).toBe(1);
});
