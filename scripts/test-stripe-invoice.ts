import { mkdtempSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createSqliteMeterLedger } from "@absolutejs/metering";
import { strict as assert } from "node:assert";
import {
  INVOICE_SCHEMA,
  type InvoiceDestination,
  type CollectionApproval,
  type InvoiceBinding,
} from "../src/invoices";
import { request, roster, service } from "../tests/invoiceFixture";
if (process.env.BILLING_STRIPE_TEST !== "1")
  throw Error(
    "Set BILLING_STRIPE_TEST=1 to create synthetic Stripe test objects",
  );
const run = crypto.randomUUID();
async function api(
  method: "get" | "post" | "delete",
  path: string,
  args: Record<string, string> = {},
  key?: string,
) {
  const cmd = [
    "stripe",
    method,
    "/v1/" + path,
    ...(method === "get" ? [] : ["--confirm"]),
    ...(key ? ["-i", key] : []),
    ...Object.entries(args).flatMap(([k, v]) => ["-d", k + "=" + v]),
  ];
  const child = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "ignore",
    timeout: 45000,
  });
  const result = await new Response(child.stdout).json();
  if (
    (await child.exited) ||
    result.error ||
    (!result.deleted &&
      result.livemode !== false &&
      !(
        path === "refunds" &&
        result.object === "refund" &&
        result.payment_intent === args.payment_intent &&
        result.livemode === undefined
      ))
  )
    throw Error("Stripe test request failed " + (result.error?.code ?? method));
  return result;
}
await api("get", "balance");
const dir = mkdtempSync("/tmp/billing-stripe-");
const db = new Database(dir + "/ledger.sqlite");
const ledger = createSqliteMeterLedger(db);
db.exec(INVOICE_SCHEMA);
let approval: CollectionApproval,
  customer = "",
  intent = "",
  binding: InvoiceBinding,
  submissions = 0,
  refunded = false;
const destination: InvoiceDestination = {
  kind: "collect",
  id: "stripe",
  account: "test",
  binding: "stripe-test-" + run,
  mode: "review",
  minorDigits: { usd: 2 },
  async submit({ body, key }) {
    submissions++;
    binding = JSON.parse(body).binding;
    assert.equal(binding.customer, customer);
    assert.equal(binding.amountMinor, 100);
    assert.equal(binding.currency, "usd");
    const result = await api(
      "post",
      "payment_intents",
      {
        amount: String(binding.amountMinor),
        currency: binding.currency,
        customer,
        payment_method: "pm_card_visa",
        "payment_method_types[]": "card",
        "metadata[billing_key]": key,
        "metadata[invoice]": binding.invoiceId,
      },
      run + "-create",
    );
    intent = result.id;
    await api(
      "post",
      "payment_intents/" + intent + "/confirm",
      {},
      run + "-confirm",
    );
    return { ...binding, externalId: intent };
  },
  async lookup({ key }) {
    const pi = await api("get", "payment_intents/" + intent);
    const charge = await api("get", "charges/" + pi.latest_charge);
    assert.equal(pi.metadata.billing_key, key);
    assert.equal(pi.metadata.invoice, binding.invoiceId);
    assert.equal(pi.customer, customer);
    assert.equal(pi.status, "succeeded");
    assert.equal(charge.payment_intent, intent);
    assert.equal(charge.disputed, false);
    return {
      ...binding,
      externalId: pi.id,
      amountMinor: pi.amount,
      currency: pi.currency,
      customer: pi.customer,
      version: charge.amount_refunded ? 2 : 1,
      status: charge.amount_refunded ? "refunded" : "paid",
      paidMinor: pi.amount_received,
      refundedMinor: charge.amount_refunded,
      disputedMinor: 0,
    };
  },
};
const app = service(ledger, {
  roster: async (s) => {
    const r = roster(s);
    r.plan.minimumChargeMicros = 1000000;
    return r;
  },
  delivery: {
    approval: async () => approval,
    destinations: [destination],
    timeoutMs: 150000,
  },
});
const refund = async () => {
  const r = await api(
    "post",
    "refunds",
    { payment_intent: intent },
    run + "-refund",
  );
  assert.equal(r.status, "succeeded");
  refunded = true;
};
try {
  await app.seed();
  const { record } = await app.invoices.finalize(request);
  assert.equal(record.invoice.totalMicros, 1000000);
  customer = (
    await api(
      "post",
      "customers",
      { "metadata[test_run]": run },
      run + "-customer",
    )
  ).id;
  approval = {
    actor: "operator",
    tenant: request.tenant,
    invoiceId: record.id,
    customer,
    account: "test",
    currency: "usd",
    totalMicros: 1000000,
    denomination: 1000000,
    minorDigits: 2,
    amountMinor: 100,
    approvalId: run,
    destination: "stripe",
  };
  const tenant = request.tenant,
    key = await app.invoices.authorizeCollection({ tenant, approvalId: run });
  await app.invoices.drainInvoices(tenant);
  const view = async () =>
    (
      await app.invoices.invoiceDeliveries({ tenant, invoiceId: record.id })
    )[0]!;
  assert.equal((await view()).settlement, null);
  assert.equal(
    await app.invoices.refreshSettlement({ tenant, key }),
    "verified",
  );
  assert.equal((await view()).settlement?.status, "paid");
  await refund();
  assert.equal(
    await app.invoices.refreshSettlement({ tenant, key }),
    "verified",
  );
  assert.equal((await view()).settlement?.status, "refunded");
  await app.invoices.drainInvoices(tenant);
  assert.equal(submissions, 1);
  console.log(
    "Stripe test invoice verified paid then refunded with one submission",
  );
} finally {
  try {
    if (intent && !refunded) {
      const pi = await api("get", "payment_intents/" + intent);
      if (pi.status === "succeeded") await refund();
      else if (pi.status !== "canceled")
        await api("post", "payment_intents/" + intent + "/cancel");
    }
  } finally {
    if (customer) {
      assert.equal(
        (await api("delete", "customers/" + customer)).deleted,
        true,
      );
      console.log("Synthetic customer deleted");
    }
    await app.meter.dispose();
    db.close();
    rmSync(dir, { recursive: true });
  }
}
