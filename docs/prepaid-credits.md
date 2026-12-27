# Prepaid service credits

Use `@absolutejs/billing/prepaid` for service-credit balances and `@absolutejs/billing/prepaid-postgres` for durable storage. These units are not currency and are not the assistant provider's model tokens. Host commerce permission, authentication, approval, and payment verification remain separate requirements.

`createCreditAccountLedger(store)` exposes `initialize`, `balance`, `receipt`, and `execute`. PostgreSQL stores initial state, current state, immutable operation receipts, and reservation state. Every command locks its account and commits its receipt and balance together. Operation IDs are scoped to the account; reuse with different normalized input fails. Identical retries return the historical receipt, so use `balance` for the current view.

## Accounting rules

- Purchased and promotional balances persist across renewals and subscription cancellation. Period IDs are canonical ISO UTC start timestamps and cannot move backwards. A same-period upgrade grants only the increase; downgrades take effect at the next period.
- Spending uses period credits, then promotional credits, then purchased credits. Reservations remove their allocation from availability immediately. Settlement charges at most the reservation and restores unused funds in reverse order. Unused expired-period credits are not restored into a later period.
- Reversals remove credits from their originating bucket and record any shortfall as debt. Future grants or available funds cover that debt exactly once. A reservation release also pays outstanding reversal debt before restoring spendable funds.
- `debit` is for already-metered usage. `allowDebt: true` is an explicit legacy/postpaid option; do not use it to authorize prepaid execution. Authorize prepaid work with reservations before an external effect.
- All amounts must be nonnegative safe integers. The database adapter supports PostgreSQL-compatible drivers through a parameterized SQL port and real transactions. Never implement its transaction method as independent pooled queries.

## Durable work with a maximum customer charge

Apply `creditAccountPostgresSchemaSql()` followed by `creditWorkPostgresSchemaSql()`. `createPostgresCreditWork(client)` offers:

1. `begin(accountId, workId, requestDigest, budget)` reserves the budget and atomically claims execution. Run the effect only when `fresh` is true. A retry of running work must report pending; a finished retry returns its stored result. Bind the digest to the exact tool and arguments and bind account identity outside model input.
2. `record(accountId, workId, eventId, credits, eventDigest)` records measured usage once. Commit the application's usage row in the same outer transaction. It returns the customer charge; any provider usage beyond the agreed budget is tracked as `absorbed` rather than customer debt. Hosts should also bound provider calls, concurrency, time, and output, and stop starting additional work when the budget is exhausted.
3. After all metering writes complete, `finish(accountId, workId, result, failed)` settles measured charges and releases unused credit. A failed task still charges its measured usage. Persisted result retrieval must check the authenticated account.

A process crash or unknown effect outcome deliberately leaves work running and its reservation held. Do not automatically replay it or release the hold merely because time passed. Reconcile the effect and metering before finishing it. This is an at-most-once execution claim with an explicit uncertain state, not a guarantee that an external provider executes exactly once.

### Holds a stopped server left behind

`findAbandonedReservations(client, { olderThanMs })` lists reservations still held after an age you choose. It only reads. Pick an age no live work reaches, confirm the work ended, then send `release` or `settle` through your usual command path. Do not use it for work whose outcome is unknown.

## Migrating a mixed legacy balance

`migrateLegacyCreditAccount` preserves `max(0, periodAllowance + bonusCredits - consumed)` without inventing historical purchase provenance. It first allocates known current-period consumption against period allowance, carries only the residual bonus balance, and records any deficit. Legacy carryover is classified as promotional because the old mixed column cannot prove which credits were purchased. Keep the original row and its payment/usage history as immutable migration evidence. Future verified purchases go to the purchased bucket.

Dry-run all accounts, compare current availability before and after, and separately review ambiguous historical purchase allocation before changing customer balances or claiming a reconstructed purchase balance. Run under a writer drain or account-level locks; block legacy writers after cutover. Never roll back by re-enabling the old balance formula, which would restore spent permanent credits. An operational rollback should disable new paid work while keeping the new ledger and recovery reads available.

## PostgreSQL driver JSON encoding

Version 0.9.1 binds serialized JSON through `::text::jsonb`. Direct postgres.js infers JSON parameters and otherwise JSON-encodes strings a second time; adapters such as Drizzle override that serializer, which can hide the defect in adapter-only tests. This applies to account state, immutable operation receipts, reservations, work records and checkout quotes.

For a real-driver regression, set `BILLING_TEST_DATABASE_URL` to a test database and run `bun test tests/postgresJson.test.ts`. It creates and removes a unique schema containing only synthetic records. The ordinary suite skips this test when the database is absent. Existing double-encoded rows need a separately reviewed repair; updating the package does not rewrite financial records. Preserve originals and verify semantic value equality before committing any repair.

## Deferred worker handoff

`createPostgresCreditWork` supports `handoff`, `resumeDeferred` and
`finishDeferred`. Bind an account-owned work reservation to the exact durable
`effectId` and immutable `authorizationId`. Call `begin`, `handoff` and the outbox
insert using one application transaction (a transaction-bound SQL client).
Approval must bind the reviewed input and explicit maximum credits before enqueue.
These methods reuse the existing JSON work state; no new DDL is required.

A worker must hold its execution claim and validate account, effect and action
identity before `resumeDeferred`. Restore the saved budget and charged amount in
its metering context. Reattachment grants no provider authorization, lease or
retry permission. Drain every usage write before finishing. Settle only a durable
`succeeded` or definite terminal `failed` outcome. `unknown`, metering uncertainty,
and nonterminal retries retain the reservation. Recovery of a completed effect
may retry settlement, never execution. `finish` refuses transferred work;
`finishDeferred` validates its binding even for repeated terminal calls.

Charges remain capped at the approved budget; overruns are absorbed. Unused
credits are released only on definite settlement. An unknown external outcome
requires the application's audited reconciliation process before settlement or
any replacement action. No automatic expiry release is safe for an uncertain send.

### Minimum-budget admission

Pass a trusted async fifth argument to `begin` returning `{ minimumCredits,
policy }`. It runs under the account lock only for a new work ID, before any
reservation. Rejecting or unavailable pricing rolls back without a claim. Exact
replays still validate the original input and budget, but never call admission.
Keep admission local and quick; do not call a provider while holding this lock.

The policy is persisted in `work.admission`. Workers can use
`canAffordCreditStep(budget, charged, minimumCredits)` after draining usage and
before marking a new provider step in flight. Use a conservative current estimate
and the persisted floor; stop with saved partial results when it no longer fits.
An estimate is not an authorization, guaranteed price, or provider-spend ceiling.
The explicit charge cap and absorbed overrun accounting still apply.

## Funding pauses and continuation

A trusted worker may call `pauseDeferred(accountId, workId, binding,
checkpointRevision, "funding")` only after checkpointing known provider results
and all metering, with no in-flight provider operation. This settles the segment,
releases unused credits, and preserves its checkpoint and charges. An outcome
marked unknown cannot be converted to a funding pause.

After verified funding, call `continueDeferred(accountId, previousWorkId,
previousBinding, checkpointRevision, nextWorkId, nextBinding, budget, admit)`
inside the same database transaction as the successor's durable outbox enqueue.
The next binding uses a new effect ID and the same immutable authorization ID.
Exactly one successor may claim a pause. Same-ID retries return that successor;
different IDs, revisions, owners, or budgets cannot create duplicate work.
Progress is copied, while the successor has its own reservation and usage ledger.
The host follows `pause.continuationId` to the active segment and sums charges
across the chain for reporting. Never start the original plan from step zero.

These methods do not grant an execution lease or approve an external action.
The host must validate ownership and the immutable plan, acquire the execution
lease, explicitly resume the saved pause, and reconcile uncertain outcomes.

### Metered reservations versus explicit caps

`begin(accountId, workId, request, estimate, admit, funding, { maxCredits })`
opts member-funded work into metered settlement. `estimate` reserves the expected
cost; `maxCredits` is the separately authorized ceiling. Omit this policy for a
hard-budget reservation, including promotional sponsorships. Never derive an
explicit customer authorization from an estimate or from wallet balance alone.

`record` atomically consumes the original reservation and debits available
additional credits. It never consumes another reservation or creates debt.
Known cost above the cap or available funds is recorded in `absorbed`; it is not
an unknown provider outcome. `overageCharged` identifies the already-debited
portion, so `finish` settles only the original hold. Usage retries and finalization
remain idempotent. All financial paths lock the account before the work row.

A host sharing a cap across concurrent child work must reserve shared headroom
before recording extra usage and pass the optional per-event `chargeLimit` to
`record`. Keep that headroom claimed until the child finishes. The limit may only
narrow the persisted authorization. Save provider results before recording usage;
an accounting outage must not force a second paid provider call.

## Subscription allowances

Use one initialized account per verified membership scope with zero initial allowance, an earlier UTC seed and no outstanding reservations. Pass Commerce subscription commands through ledger.execute with a stable operation ID per membership and revision. Never accept commands from clients. Use ledger.balance or availableCredits for current availability. Receipts are historical snapshots. Period credit expires at the exclusive end even without a webhook. Revocation discards unused period funds and blocks late releases from restoring them. Purchased and promotional balances retain their existing rules. Existing period commands keep their behavior on unmanaged accounts.

### Paid plan changes

Only a trusted server may set increasedFrom. Pass the prior period allowance and the new cumulative allowance from Commerce. The ledger checks the prior amount, preserves reservations and consumption and applies only the positive difference. A duplicate target cannot refill spent credit. Use ordinary subscription commands for renewal. Keep the same membership ID and account after a plan change.

## 0.26 migration

Fence old writers, preserve a backup and test on an isolated copy. Apply both credit schema functions in one PostgreSQL transaction. Check work_usage grouped by account_id and event_id with HAVING count(\*) > 1. The new unique index blocks conflicting history. Preserve the originals and verify each event against provider evidence before a reviewed migration. Never discard rows to pass the index. Old rows lack charge_limit. Their retries fail closed until an operator independently verifies the original limit and backfills it. Use a stable provider and event namespace across all work and continuation segments of one account.

For existing accounts use createCreditReconciliation(client, schema) from the prepaid-postgres entry point. Call reviewOpening(accountId, {account,reservations}, {actor,reason,evidence}) with the independently verified stored state and all reservation states ordered by reservation_id in database order. Check historical receipts, grants, reversals and provider evidence first. This records a baseline once under lock and rejects mismatches. New accounts start with a zero-hold seed. Keep historical rows intact. Every subsequent command stores a per-account revision and its effective time atomically with the receipt. Schedule reconcile(accountId) off the request path. It holds the account lock, pages through ordered operations and checks each transition, balance and reservation. It returns matched, opening-required or drift. Stop spending on drift and investigate. Matching attests only to internal consistency from the opening onward. Restrict direct SQL access and retain independent evidence.

A changed charge limit, work ID, amount or reference conflicts on event replay. The authenticated requester, deferred payer and funded work must agree. A conflicting terminal result fails. After an unknown outcome, persist all measured events, independently establish the final outcome and call resolveDeferred(accountId, workId, binding, outcome, result, {actor,reason,evidence,charged,absorbed}) from an authenticated operator path. Both totals must match the work and event rows. The decision settles once without replaying the effect. Never use an unverified caller as the operator.

### Provider costs

Start on a clean period after reconciling old holds and closing the legacy journal. The new schema does not import old costs. For a mid-period cutover subtract all existing liabilities from both limits, preserve the old deduplication fence and resolve prior attempts in their original journal. Never start a fresh full allowance mid-period.

```ts
import {
  createProviderBudget,
  providerBudgetPostgresSchemaSql,
} from "@absolutejs/billing/provider-budget";
// Apply providerBudgetPostgresSchemaSql() once through your migration runner.
const budget = createProviderBudget(client);
const scope = { scope: merchantProviderId, period: utcMonth };
await budget.configure({ ...scope, maxRequests: 500, maxMicros: 5_000_000 });
const call = { ...scope, id: attemptId, requestDigest, maximumMicros: 20_000 };
if (await budget.reserve(call)) {
  // The provider adapter must enforce the approved maximum, including retries.
  let cost: number;
  try {
    cost = await runBoundedCall(call);
  } catch (error) {
    await budget.settle(call, "unknown", null);
    throw error;
  }
  await budget.settle(call, "fulfilled", cost);
}
```

Only administrators configure policies. Derive scope, period and the digest of exact provider inputs on the server. Use unique attempt IDs across periods in a scope. Commit reservation before sending. A duplicate never authorizes another call. Use rejected with zero only for a definite no-effect outcome. A crash leaves a reservation held. Mark it unknown after fencing the worker. Only resolve(call, finalStatus, actualMicros, {actor,reason,evidence}) can settle unknown calls. An overrun freezes the entire period until acknowledgeOverrun(call, actualMicros, review) for each breach. This preserves costs. Use inspect(scope) for outstanding counts and freeze status. Monitor the requests table for stale reservations. Budget admission cannot constrain unbounded external calls or prevent direct provider access. Reject adapters that cannot enforce the maximum. Stop workers on rollback and preserve holds, reviews and event identities.

### Stripe test exercise

Run BILLING_STRIPE_TEST=1 bun scripts/test-stripe-invoice.ts with the Stripe CLI default test profile. The opt-in exercise creates a synthetic customer, collects a one-dollar test invoice, checks fresh payment and refund lookups, refunds the payment and deletes the customer. Test events can reach connected test webhooks. The exercise uses a test-only destination and ephemeral SQLite storage. Production receivers still need durable identity mapping and monotonic settlement versions.
