# Mandatory provider spending

Apply `spendSchemaSql()` once in PostgreSQL. The default schemas are billing_spend for the shared policy and billing_spend_runs for individual approvals. Use a real transaction client on the primary. Configure the shared period in an administrator path. Require a fresh approval for every run. Host identities, limits, evidence and database access must never come from a model, browser or tool argument.

```ts
import {
  withSpendRun,
  currentSpendPermit,
  paidTool,
} from "@absolutejs/billing/spend";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";

await createProviderBudget(client, "billing_spend").configure({
  scope,
  period,
  maxMicros: 1000000,
  maxRequests: 100,
});
await withSpendRun(
  {
    client,
    scope,
    period,
    runId,
    authorizationId,
    maxMicros: 100000,
    maxRequests: 8,
    approve: gateway.installSingleUseCap,
    lookup: gateway.readFinalReceipt,
  },
  async () => {
    // Construct the iterator AND consume it inside the authorization.
    for await (const chunk of provider.stream(params)) await deliver(chunk);
  },
);
```

The gateway methods in this example are trusted host callbacks. The approval callback receives the private action and attempt identity. Check the authenticated grant, payer, route, immutable request, pricing version and adapter settings. Install an expiring one-use upper bound and return enforced true, maximumMicros and requestDigest. Reject unsupported calls. Never start the provider inside approval. The transport must check currentSpendPermit() against those exact inputs before dispatch. Include hidden retries, reconnects, provider tools, input and output, cache, reasoning and all session costs in the bound. Disable automatic retries outside the guard. Keep credentials behind the gateway. Only use bounded transports with independent final evidence. Billing cannot police direct network access, host side effects or a dishonest adapter.

The lookup callback receives the permit. Fetch fresh final evidence from trusted storage, check identity and digest, then return the exact permit fields plus evidence (an opaque receipt ID), outcome and actualMicros. Rejection requires confirmed zero effect. Missing, mismatched and provisional results must fail. Never infer price from an estimate or model-generated tokens. Bound callbacks and underlying driver timeouts at the host. For streams, verify before delivering the terminal chunk. For asynchronous media, require final evidence at the guarded boundary or retain the hold for review. Always close voice sessions within the run. Authorize a gateway-enforced total for the whole session, including sends, before opening it.

Use paidTool(name, handler) for external paid effects. Local handlers that call an already protected provider can use that provider directly. Use bindSpend(callback) when an event source loses async context. Await all pending work before returning. Run and authorization identifiers are single use. Do not use an outer transaction that can roll back after a provider call.

After interruption, stop the old worker and revoke its gateway capability first. Alert on abandoned active runs, review status and reserved or unknown attempts. Join runs and attempts by run_id. Verify all pending permits independently. Call reviewSpendRun(client, runId, {actor, reason, evidence}, results) with the complete set of final evidence. This permanently retires the authorization. Review actual overruns separately with acknowledgeOverrun on the shared budget. Never replay a reviewed attempt. New work requires a new explicit approval. Preserve these records on rollback.

For a trusted offline model or test double use withZeroCostSpend({kind:"local", maxMicros:0, allow}, callback) with an exact route allowlist. The host must guarantee that these routes cannot reach paid services. installSyntheticSpendForTests is for bootstrapping a dedicated offline test process only. Never enable it on request servers. Do not log private action inputs.
