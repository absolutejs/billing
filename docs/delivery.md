# Invoice delivery and settlement in Billing 0.25

## Enable reporting

Use [the durable invoice ledger](invoices.md) with the same configuration on every writer and worker. Reapply INVOICE_SCHEMA on the shared primary before enabling delivery. The additional tables preserve queue state and audit history. Stop old senders and reconcile in-flight work before switching. The feature is opt-in. No network calls occur during finalization.

```ts
import {
  createInvoiceLedger,
  createHttpsInvoiceDestination,
} from "@absolutejs/billing/invoices";

const books = createHttpsInvoiceDestination({
  kind: "report",
  id: "books",
  account: "account-1",
  mode: "review",
  endpoint: "https://books.example.org/invoices",
  token: readReportingToken,
});
const payments = createHttpsInvoiceDestination({
  kind: "collect",
  id: "payments",
  account: "merchant-1",
  mode: "review",
  endpoint: "https://pay.example.org/invoices",
  minorDigits: { usd: 2, jpy: 0 },
  token: readPaymentToken,
});
const bills = createInvoiceLedger({
  ledger,
  meter,
  roster,
  verifySupplement,
  resolvePrice,
  delivery: {
    destinations: [books, payments],
    approval: loadAuthorizedCollection,
    timeoutMs: 10000,
  },
});
const { record } = await bills.finalize({ tenant, period, revision });
```

All configured report destinations receive each new invoice in the same transaction as its source reservations. Use an isolated configuration for each set of authorized recipients. Do not configure a recipient that cannot receive all invoices finalized by that writer. Reporting receivers must have no authority to collect. A repeat finalization never adds a destination.

For an existing invoice, check earlier deliveries independently and explicitly call `backfillReport({tenant,invoiceId,destination,actor,reason})` once per approved reporting destination. Never backfill an uncertain external send. Reusing an existing destination returns its existing key. Changing destination IDs may send a second report.

## Authorize exactly one collection

Authenticate every host operation. The host records approval separately and returns an immutable CollectionApproval only if still authorized. Derive actor, tenant, provider account, customer and approved terms from trusted records. Never approve by echoing submitted data. Store opaque IDs only. Do not use credentials as identifiers.

```ts
// Example approved USD 12.34, with one million sub-units per dollar.
const approval = {
  tenant,
  invoiceId: record.id,
  approvalId,
  actor,
  customer,
  destination: "payments",
  account: "merchant-1",
  currency: "usd",
  totalMicros: 12340000,
  denomination: 1000000,
  minorDigits: 2,
  amountMinor: 1234,
};
const key = await bills.authorizeCollection({ tenant, approvalId });
```

Approval is reloaded before each submission. Keep approval IDs unique per tenant. Never repoint a destination ID, binding or account. A zero total, unsupported currency, unsafe integer or fractional provider unit blocks collection. Resolve unrepresentable amounts through an approved accounting process. The ledger never rounds a collection. One collection row is allowed per invoice across all destinations. The provider manages payment retries for the accepted object.

## Run a worker

Schedule bounded passes for each authorized tenant. Drain returns outcomes per key. Alert on blocked or review outcomes. Page past blocked keys and start the next sweep at the beginning. Use the same approach for settlement and review queues. Never treat a webhook body as settlement. A verified event can trigger a lookup by the stored key.

```ts
const sent = await bills.drainInvoices(tenant, 50, afterSendKey);
const page = await bills.deliveryWork({
  tenant,
  task: "settlement",
  after: afterKey,
  limit: 50,
});
for (const { key } of page) {
  await bills.refreshSettlement({ tenant, key });
}
const rows = await bills.invoiceDeliveries({ tenant, invoiceId: record.id });
```

Task can be send, review or settlement. The cursor is the last returned key. Limit is 1 through 200. Poll accepted collections even after payment for later refunds or disputes. Provide host-side backoff on read failures. Inspect deliveryHistory({tenant,key}, afterSequence) for up to 100 decisions at a time. Protect queue payloads, reviewer identities, keys and settlement details as private financial data.

## Receiver protocol

The built-in adapter uses Egress for a fixed public HTTPS endpoint on port 443, pinned DNS, no redirects, a 1 MiB request limit and a 16 KiB response limit. Supply a rotating bearer token function. Both requests send Idempotency-Key and Cache-Control no-store. Receivers must disable caching, authenticate the caller and scope lookup to the configured account. No actual provider SDK is required. Custom destinations provide a stable binding string, submit({key,body,signal}) and lookup({key,signal}). Honor abort and never retry a submission inside the adapter.

- POST sends JSON containing binding and record. The record includes invoice line items, tenant, usage, revision, plan version, invoice ID and finalization time. Plan metadata and underlying source evidence are omitted. Validate the entire command and keep the exact original bytes with the key.
- A 2xx acknowledgement must echo all binding fields at the top level with a stable externalId. The binding contains key, tenant, invoiceId, destination, kind, account, currency, totalMicros, denomination, customer, minorDigits and amountMinor. The last three fields are null for reports. The acknowledgement establishes acceptance only.
- GET on the same endpoint reads the current state by key. For reports, return the acknowledgement. For collections, return the acknowledgement plus positive increasing integer version, status, cumulative paidMinor, cumulative refundedMinor and current disputedMinor. All amounts are nonnegative integers. An unchanged version must carry identical data. Never subtract a refund from gross paid. Supply pending or failed for zero paid, partial for positive underpayment and paid for the exact amount. A positive open dispute takes precedence as disputed, then a positive refund as refunded. Do not double-count overlapping amounts. A lookup cannot itself initiate a payment.
- The ledger rejects changed identity, contradictory status, overpayment and regressing amounts or versions. The prior snapshot remains available during review. Treat a row as currently verified paid only when accepted with a paid settlement. A failed lookup is unavailable evidence. Query freshly before sensitive actions. There is no automatic fulfillment, refund or new charge.

## Recovery

Use review mode unless the receiver durably retains keys, rejects changed payloads and enforces one effect per key indefinitely. Only durable-idempotency mode resubmits uncertain sends on a future worker pass, with the original key and bytes. Retry delays grow from one second to one hour. Claims expire after twice the submission timeout. A late worker cannot complete another worker's attempt.

For review work, independently verify the receiver and ensure any earlier attempt has stopped. Pass the current token, authenticated actor and reason to reviewDelivery({tenant,key,token,actor,reason,decision:"confirm"}) to perform a fresh lookup. An operator can request decision "replay" with confirmedNoEffect true only after proving no effect occurred and none is pending. Accepted objects and existing settlement evidence prohibit replay. A timeout alone proves neither success nor failure. If the provider cannot establish the result, leave the record under review.
