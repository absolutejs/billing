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
