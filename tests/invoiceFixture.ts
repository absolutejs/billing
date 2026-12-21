import { createMeter, type MeterLedger } from "@absolutejs/metering";
import {
  createInvoiceLedger,
  type InvoiceLedgerOptions,
  type InvoiceRequest,
  type InvoiceRoster,
} from "../src/invoices";
export const request = {
  tenant: "account",
  period: { start: 1, end: 20 },
  revision: "v1",
};
export const handler = (tenant: string) => ({
  tenant,
  eventId: "r1",
  source: "host",
  type: "handler" as const,
  at: 10,
  cpuMs: 0,
  durationMs: 1,
  ok: true,
});
export function roster(scope: InvoiceRequest): InvoiceRoster {
  return {
    ...scope,
    complete: true,
    currency: "usd",
    planVersion: "rate1",
    plan: {
      currency: "usd",
      name: "monthly",
      pricedDimensions: {
        requests: {
          tiers: [
            { upTo: 1, perUnitMicros: 10 },
            { upTo: Infinity, perUnitMicros: 5 },
          ],
        },
        messages: { priceVersion: "v3" },
      },
    },
    sources: [
      { kind: "meter", id: "a", map: { requests: "requests" } },
      { kind: "meter", id: "b", map: { requests: "requests" } },
      { kind: "supplement", id: "mail", map: { count: "messages" } },
    ],
  };
}
export function service(
  ledger: MeterLedger,
  options: Partial<InvoiceLedgerOptions> = {},
) {
  const meter = createMeter({ ledger });
  const invoices = createInvoiceLedger({
    ledger,
    meter,
    roster: async (s) => roster(s),
    resolvePrice: (key) => {
      if (key.priceVersion !== "v3") throw Error("unknown version");
      return (n) => n * 2;
    },
    verifySupplement: async (s) => ({
      ...s,
      revision: "e1",
      usage: { count: 3 },
      verified: true,
    }),
    ...options,
  });
  async function seed() {
    for (const id of ["a", "b"]) {
      await meter.record(handler(id));
      await meter.seal(id, request.period);
    }
  }
  return { meter, invoices, seed };
}
