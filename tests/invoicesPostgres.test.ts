import { test, expect } from "bun:test";
import { Pool } from "pg";
import {
  createPostgresMeterLedger,
  METER_POSTGRES_SCHEMA,
} from "@absolutejs/metering";
import { createPostgresTransactionRunner } from "@absolutejs/reliability";
import { INVOICE_SCHEMA } from "../src/invoices";
import { request, service, roster } from "./invoiceFixture";
test.skipIf(!process.env.BILLING_TEST_POSTGRES)(
  "Postgres serializes overlapping source claims across accounts and retries",
  async () => {
    const pool = new Pool({
      connectionString: process.env.BILLING_TEST_POSTGRES,
      max: 6,
    });
    const ledger = createPostgresMeterLedger(
      createPostgresTransactionRunner(pool),
    );
    const a = service(ledger),
      b = service(ledger, {
        roster: async (s) => {
          const r = roster(s);
          r.sources.reverse();
          return r;
        },
      });
    try {
      await pool.query(METER_POSTGRES_SCHEMA + INVOICE_SCHEMA);
      await a.seed();
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) =>
          i % 2
            ? a.invoices.finalize(request)
            : b.invoices.finalize({ ...request, tenant: "other" }),
        ),
      );
      const ok = results.flatMap((r) =>
        r.status === "fulfilled" ? [r.value] : [],
      );
      expect(ok).toHaveLength(6);
      expect(ok.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(ok.map((r) => r.record.id)).size).toBe(1);
      for (const r of results)
        if (r.status === "rejected")
          expect(String(r.reason)).toContain("Source already invoiced");
      expect(
        (await pool.query("SELECT * FROM billing_final_invoices")).rows,
      ).toHaveLength(1);
      expect(
        (await pool.query("SELECT * FROM billing_source_periods")).rows,
      ).toHaveLength(3);
      const { tenant } = ok[0]!.record.invoice;
      expect(
        (await b.invoices.reconcile({ ...request, tenant })).record.invoice
          .totalMicros,
      ).toBe(21);
    } finally {
      await a.meter.dispose();
      await b.meter.dispose();
      await pool.end();
    }
  },
  30000,
);
