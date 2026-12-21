import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  availableCredits,
  inspectCreditReceipt,
  createCreditAccountLedger,
  migrateLegacyCreditAccount,
  type CreditAccount,
} from "../src/prepaid";
import {
  createPostgresCreditAccountStore,
  creditAccountPostgresSchemaSql,
  type CreditSqlClient,
} from "../src/prepaidPostgres";
const db = new PGlite();
const client: CreditSqlClient = {
  query: (query, parameters) => db.query(query, [...parameters]),
  transaction: (run) =>
    db.transaction((tx) =>
      run({ query: (query, parameters) => tx.query(query, [...parameters]) }),
    ),
};
const store = createPostgresCreditAccountStore(client);
const ledger = createCreditAccountLedger(store);
const period = "2026-09-01T00:00:00.000Z";
const next = "2026-10-01T00:00:00.000Z";
const seed = (purchased = 100): CreditAccount => ({
  periodId: period,
  periodEnd: null,
  periodAllowance: 0,
  periodRemaining: 0,
  purchasedRemaining: purchased,
  promotionalRemaining: 0,
  debt: 0,
  consumed: 0,
  reserved: 0,
});
beforeAll(async () => {
  await db.exec(creditAccountPostgresSchemaSql());
});
afterAll(async () => {
  await db.close();
});
test("spent purchased credits never return at renewal or cancellation", async () => {
  await ledger.initialize("renew", seed(1000));
  await ledger.execute("renew", "spend", { kind: "debit", credits: 400 });
  await ledger.execute("renew", "renewal", {
    kind: "period",
    periodEnd: null,
    periodId: next,
    allowance: 100,
  });
  expect(availableCredits((await ledger.balance("renew"))!)).toBe(700);
  await ledger.execute("renew", "cancelled", {
    kind: "period",
    periodEnd: null,
    periodId: "2026-11-01T00:00:00.000Z",
    allowance: 0,
  });
  expect((await ledger.balance("renew"))!.purchasedRemaining).toBe(600);
});
test("concurrent last-credit reservations serialize; retries charge once", async () => {
  await ledger.initialize("race", seed());
  const results = await Promise.allSettled(
    ["a", "b"].map((id) =>
      ledger.execute("race", id, {
        kind: "reserve",
        reservationId: id,
        credits: 80,
      }),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const winner = results[0]?.status === "fulfilled" ? "a" : "b";
  const command = {
    kind: "settle",
    reservationId: winner,
    credits: 60,
  } as const;
  const receipts = await Promise.all([
    ledger.execute("race", "settled", command),
    ledger.execute("race", "settled", command),
  ]);
  expect(receipts[0]).toEqual(receipts[1]);
  expect((await ledger.balance("race"))!.purchasedRemaining).toBe(40);
  expect((await ledger.balance("race"))!.reserved).toBe(0);
  await expect(
    ledger.execute("race", "settled", { ...command, credits: 61 }),
  ).rejects.toThrow("different input");
  await expect(ledger.execute("race", "other-settle", command)).rejects.toThrow(
    "not active",
  );
});
test("old-period release does not mint a new allowance, but restores permanent funds", async () => {
  await ledger.initialize("roll", {
    ...seed(50),
    periodAllowance: 50,
    periodRemaining: 50,
  });
  await ledger.execute("roll", "hold", {
    kind: "reserve",
    reservationId: "work",
    credits: 80,
  });
  await ledger.execute("roll", "next", {
    kind: "period",
    periodEnd: null,
    periodId: next,
    allowance: 50,
  });
  await ledger.execute("roll", "cancel", {
    kind: "release",
    reservationId: "work",
  });
  expect(await ledger.balance("roll")).toMatchObject({
    periodRemaining: 50,
    purchasedRemaining: 50,
    reserved: 0,
  });
});
test("over-budget settlement rolls back; a later exact settlement succeeds", async () => {
  await ledger.initialize("over", seed());
  await ledger.execute("over", "hold", {
    kind: "reserve",
    reservationId: "work",
    credits: 50,
  });
  await expect(
    ledger.execute("over", "charge", {
      kind: "settle",
      reservationId: "work",
      credits: 51,
    }),
  ).rejects.toThrow("exceeds");
  expect(await ledger.balance("over")).toMatchObject({
    purchasedRemaining: 50,
    reserved: 50,
  });
  await ledger.execute("over", "charge", {
    kind: "settle",
    reservationId: "work",
    credits: 50,
  });
});
test("refund liability is collected once, including against released reservations", async () => {
  await ledger.initialize("refund", seed());
  await ledger.execute("refund", "hold", {
    kind: "reserve",
    reservationId: "work",
    credits: 100,
  });
  await ledger.execute("refund", "reversal", {
    kind: "reverse",
    bucket: "purchased",
    credits: 100,
  });
  await ledger.execute("refund", "release", {
    kind: "release",
    reservationId: "work",
  });
  expect(await ledger.balance("refund")).toMatchObject({
    purchasedRemaining: 0,
    debt: 0,
  });
  await ledger.execute("refund", "period", {
    kind: "period",
    periodEnd: null,
    periodId: next,
    allowance: 100,
  });
  expect(availableCredits((await ledger.balance("refund"))!)).toBe(100);
});
test("migration preserves each observed balance without fabricating purchase provenance", () => {
  for (const allowance of [0, 20, 100])
    for (const consumed of [0, 10, 30, 200])
      for (const bonus of [-100, -10, 0, 50, 200]) {
        const result = migrateLegacyCreditAccount({
          periodId: period,
          periodEnd: null,
          periodAllowance: allowance,
          consumed,
          bonusCredits: bonus,
        });
        expect(availableCredits(result)).toBe(
          Math.max(0, allowance + bonus - consumed),
        );
        expect(result.purchasedRemaining).toBe(0);
      }
});
test("account IDs isolate receipts and reservations; stale periods and unsafe numbers fail", async () => {
  await ledger.initialize("one", seed());
  await ledger.initialize("two", seed());
  await ledger.execute("one", "hold", {
    kind: "reserve",
    reservationId: "work",
    credits: 100,
  });
  await expect(
    ledger.execute("two", "release", {
      kind: "release",
      reservationId: "work",
    }),
  ).rejects.toThrow("not active");
  await expect(
    ledger.execute("two", "invalid", {
      kind: "grant",
      bucket: "purchased",
      credits: NaN,
    }),
  ).rejects.toThrow("safe integers");
  await ledger.execute("two", "next", {
    kind: "period",
    periodEnd: null,
    periodId: next,
    allowance: 50,
  });
  await expect(
    ledger.execute("two", "old", {
      kind: "period",
      periodEnd: null,
      periodId: period,
      allowance: 500,
    }),
  ).rejects.toThrow("backwards");
});
test("initialize cannot overwrite an account and partial settlements spend expiring funds first", async () => {
  await ledger.initialize("order", {
    ...seed(),
    promotionalRemaining: 20,
    periodAllowance: 30,
    periodRemaining: 30,
  });
  await ledger.initialize("order", seed(999));
  await ledger.execute("order", "reserve", {
    kind: "reserve",
    reservationId: "work",
    credits: 100,
  });
  await ledger.execute("order", "settle", {
    kind: "settle",
    reservationId: "work",
    credits: 40,
  });
  expect(await ledger.balance("order")).toMatchObject({
    periodRemaining: 0,
    promotionalRemaining: 10,
    purchasedRemaining: 100,
    consumed: 40,
  });
});

test("durable work claims return saved results and cap user charges while recording overruns", async () => {
  const { createPostgresCreditWork, creditWorkPostgresSchemaSql } =
    await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  const work = createPostgresCreditWork(client);
  await ledger.initialize("work", seed());
  const claims = await Promise.all([
    work.begin("work", "request", "digest", 80),
    work.begin("work", "request", "digest", 80),
  ]);
  expect(claims.filter((claim) => claim.fresh)).toHaveLength(1);
  expect(
    await work.record("work", "request", "event", 100, "event-digest"),
  ).toEqual({ charged: 80, fresh: true });
  expect(
    await work.record("work", "request", "event", 100, "event-digest"),
  ).toEqual({ charged: 80, fresh: false });
  const result = await work.finish("work", "request", "completed result");
  expect(result).toMatchObject({
    charged: 80,
    absorbed: 20,
    status: "completed",
    result: "completed result",
  });
  expect((await work.begin("work", "request", "digest", 80)).work).toEqual(
    result,
  );
  expect(await ledger.balance("work")).toMatchObject({
    purchasedRemaining: 20,
    reserved: 0,
    debt: 0,
  });
  await expect(
    work.begin("work", "request", "different-digest", 80),
  ).rejects.toThrow("different input");
  await expect(
    work.record("work", "request", "late", 1, "event-digest"),
  ).rejects.toThrow("finished");
});
test("failed work charges measured usage and releases only unused credits", async () => {
  const { createPostgresCreditWork, creditWorkPostgresSchemaSql } =
    await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  const work = createPostgresCreditWork(client);
  await ledger.initialize("failed-work", seed());
  await work.begin("failed-work", "request", "digest", 80);
  await work.record("failed-work", "request", "event", 20, "event-digest");
  await work.finish("failed-work", "request", "Work failed", true);
  expect(
    (await work.begin("failed-work", "request", "digest", 80)).work.status,
  ).toBe("failed");
  expect(await ledger.balance("failed-work")).toMatchObject({
    purchasedRemaining: 80,
    reserved: 0,
    consumed: 20,
  });
});

test("a funded non-subscriber gets MCP access without portal access", async () => {
  const { creditEntitlements } = await import("../src/prepaid");
  expect(
    creditEntitlements({
      subscribed: false,
      prepaidEnabled: true,
      account: seed(50),
    }),
  ).toEqual({ portal: false, mcp: "prepaid" });
  expect(
    creditEntitlements({
      subscribed: false,
      prepaidEnabled: false,
      account: seed(50),
    }),
  ).toEqual({ portal: false, mcp: "free" });
  expect(
    creditEntitlements({
      subscribed: false,
      prepaidEnabled: true,
      account: { ...seed(0), periodAllowance: 100, periodRemaining: 100 },
    }).mcp,
  ).toBe("free");
  expect(
    creditEntitlements({
      subscribed: true,
      prepaidEnabled: true,
      account: seed(0),
    }),
  ).toEqual({ portal: true, mcp: "member" });
});

test("deferred reservation survives handoff, restart and unknown outcome with immutable ownership", async () => {
  const { createPostgresCreditWork, creditWorkPostgresSchemaSql } =
    await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  await ledger.initialize("deferred", seed());
  const binding = { effectId: "effect", authorizationId: "approved-version" };
  await expect(
    client.transaction(async (sql) => {
      const work = createPostgresCreditWork({
        ...sql,
        transaction: (run) => run(sql),
      });
      await work.begin("deferred", "job", "review", 40);
      await work.handoff("deferred", "job", binding);
      throw Error("outbox insert failed");
    }),
  ).rejects.toThrow("outbox");
  expect((await ledger.balance("deferred"))?.reserved).toBe(0);
  const work = createPostgresCreditWork(client);
  expect(await work.get("deferred", "job")).toBeNull();
  await client.transaction(async (sql) => {
    const tx = createPostgresCreditWork({
      ...sql,
      transaction: (run) => run(sql),
    });
    await tx.begin("deferred", "job", "review", 40);
    await tx.handoff("deferred", "job", binding);
  });
  await expect(
    work.finish("deferred", "job", "wrong immediate finish"),
  ).rejects.toThrow("bound worker");
  await expect(
    work.handoff("deferred", "job", { ...binding, authorizationId: "other" }),
  ).rejects.toThrow("mismatch");
  await expect(
    work.resumeDeferred("other-account", "job", binding),
  ).rejects.toThrow("does not exist");
  await expect(
    work.resumeDeferred("deferred", "job", { ...binding, effectId: "other" }),
  ).rejects.toThrow("mismatch");
  await work.record("deferred", "job", "event", 10, "usage");
  const restarted = createPostgresCreditWork(client);
  expect(
    await restarted.resumeDeferred("deferred", "job", binding),
  ).toMatchObject({ budget: 40, charged: 10, status: "running" });
  await restarted.finishDeferred(
    "deferred",
    "job",
    binding,
    "unknown",
    "uncertain",
  );
  expect((await ledger.balance("deferred"))?.reserved).toBe(40);
  await work.record("deferred", "job", "event", 10, "usage");
  await work.record("deferred", "job", "second", 50, "more");
  expect(
    await restarted.resolveDeferred(
      "deferred",
      "job",
      binding,
      "succeeded",
      "saved result",
      review(40, 20),
    ),
  ).toMatchObject({ charged: 40, absorbed: 20, status: "completed" });
  await restarted.finishDeferred(
    "deferred",
    "job",
    binding,
    "succeeded",
    "saved result",
  );
  expect(await ledger.balance("deferred")).toMatchObject({
    reserved: 0,
    purchasedRemaining: 60,
    debt: 0,
    consumed: 40,
  });
  expect(
    (await restarted.resumeDeferred("deferred", "job", binding)).result,
  ).toBe("saved result");
  await expect(
    restarted.finishDeferred(
      "deferred",
      "job",
      { ...binding, authorizationId: "other" },
      "succeeded",
      "bad",
    ),
  ).rejects.toThrow("mismatch");
});

test("bound checkpoint CAS survives restart without changing the credit reservation", async () => {
  const { createPostgresCreditWork, creditWorkPostgresSchemaSql } =
    await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  await ledger.initialize("checkpoints", seed());
  const work = createPostgresCreditWork(client);
  const binding = { effectId: "research", authorizationId: "immutable-plan" };
  await work.begin("checkpoints", "job", "plan", 20);
  await work.handoff("checkpoints", "job", binding);
  const races = await Promise.allSettled([
    work.checkpointDeferred("checkpoints", "job", binding, 0, "first"),
    work.checkpointDeferred("checkpoints", "job", binding, 0, "second"),
  ]);
  expect(races.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const restarted = createPostgresCreditWork(client);
  expect(
    (await restarted.get("checkpoints", "job"))?.checkpoint?.revision,
  ).toBe(1);
  await expect(
    work.checkpointDeferred("another-account", "job", binding, 1, "bad"),
  ).rejects.toThrow("does not exist");
  await expect(
    work.checkpointDeferred(
      "checkpoints",
      "job",
      { ...binding, effectId: "other" },
      1,
      "bad",
    ),
  ).rejects.toThrow("mismatch");
  await work.record("checkpoints", "job", "usage", 7, "step");
  await work.checkpointDeferred(
    "checkpoints",
    "job",
    binding,
    1,
    "completed first step",
  );
  await work.finishDeferred(
    "checkpoints",
    "job",
    binding,
    "unknown",
    "uncertain",
  );
  expect((await ledger.balance("checkpoints"))?.reserved).toBe(20);
  expect((await work.get("checkpoints", "job"))?.charged).toBe(7);
  await work.resolveDeferred(
    "checkpoints",
    "job",
    binding,
    "succeeded",
    "result",
    review(7, 0),
  );
  await expect(
    work.checkpointDeferred("checkpoints", "job", binding, 2, "late writer"),
  ).rejects.toThrow("already finished");
  expect((await work.get("checkpoints", "job"))?.checkpoint).toEqual({
    revision: 2,
    value: "completed first step",
  });
  expect(await ledger.balance("checkpoints")).toMatchObject({
    reserved: 0,
    consumed: 7,
    purchasedRemaining: 93,
  });
});

test("new work admission is atomic and exact recovery never reevaluates policy", async () => {
  const {
    createPostgresCreditWork,
    creditWorkPostgresSchemaSql,
    canAffordCreditStep,
  } = await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  await ledger.initialize("admission", seed());
  const work = createPostgresCreditWork(client);
  let evaluations = 0;
  const admit = async () => {
    evaluations++;
    return { minimumCredits: 20, policy: "test-v1" };
  };
  await expect(
    work.begin("admission", "small", "plan", 1, admit),
  ).rejects.toThrow("at least 20");
  expect(await work.get("admission", "small")).toBeNull();
  expect((await ledger.balance("admission"))!.reserved).toBe(0);
  const first = await work.begin("admission", "fits", "plan", 20, admit);
  expect(first.work.admission).toEqual({
    minimumCredits: 20,
    policy: "test-v1",
  });
  const unavailable = async (): Promise<never> => {
    throw new Error("pricing unavailable");
  };
  expect(
    (await work.begin("admission", "fits", "plan", 20, unavailable)).fresh,
  ).toBe(false);
  await expect(
    work.begin("admission", "fits", "changed", 20, unavailable),
  ).rejects.toThrow("different input");
  expect(evaluations).toBe(2);
  expect(canAffordCreditStep(40, 20, 20)).toBe(true);
  expect(canAffordCreditStep(40, 21, 20)).toBe(false);
  expect(() => canAffordCreditStep(40, 0, NaN)).toThrow();
  await expect(
    work.begin("admission", "missing", "plan", 20, unavailable),
  ).rejects.toThrow("pricing unavailable");
  expect((await ledger.balance("admission"))!.reserved).toBe(20);
});

test("run-only promotional funding never becomes spendable, including release, rollover and replay", async () => {
  const { createPostgresCreditWork, creditWorkPostgresSchemaSql } =
    await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  await ledger.initialize("sponsored", { ...seed(3), debt: 2 });
  const work = createPostgresCreditWork(client);
  const funding = {
    kind: "promotional",
    actorId: "admin",
    beneficiaryId: "sponsored",
  } as const;
  const binding = { effectId: "asset:1", authorizationId: "approval:1" };
  await work.begin("sponsored", "job", "request", 100, undefined, funding);
  expect(availableCredits((await ledger.balance("sponsored"))!)).toBe(1);
  await work.handoff("sponsored", "job", binding);
  await expect(work.begin("sponsored", "job", "request", 100)).rejects.toThrow(
    "different input",
  );
  expect(() =>
    work.begin("other", "bad", "request", 100, undefined, funding),
  ).toThrow("beneficiary");
  await work.record("sponsored", "job", "usage", 7, "provider");
  const pending = await work.finishDeferred(
    "sponsored",
    "job",
    binding,
    "unknown",
    "unknown",
  );
  expect(pending.status).toBe("running");
  expect((await ledger.balance("sponsored"))!.reserved).toBe(100);
  await work.resolveDeferred(
    "sponsored",
    "job",
    binding,
    "succeeded",
    "ready",
    review(7, 0),
  );
  await work.finishDeferred("sponsored", "job", binding, "succeeded", "ready");
  const balance = (await ledger.balance("sponsored"))!;
  expect(balance).toMatchObject({
    promotionalRemaining: 0,
    purchasedRemaining: 3,
    debt: 2,
    consumed: 7,
    reserved: 0,
  });
  const receipt = await ledger.receipt("sponsored", "work-settle:job");
  expect(receipt?.reservation).toMatchObject({
    charged: 7,
    promotionalSponsor: "admin",
  });
  await work.begin("sponsored", "cancel", "request", 100, undefined, funding);
  await work.finish("sponsored", "cancel", "cancelled", true);
  expect(availableCredits((await ledger.balance("sponsored"))!)).toBe(1);
  expect((await ledger.balance("sponsored"))!.promotionalRemaining).toBe(0);
});

test("top-up continuation preserves settled spend, copies progress, and has one successor", async () => {
  const { createPostgresCreditWork, creditWorkPostgresSchemaSql } =
    await import("../src/creditWork");
  await db.exec(creditWorkPostgresSchemaSql());
  await ledger.initialize("continuation", seed(10));
  const work = createPostgresCreditWork(client);
  const binding = {
    effectId: "segment-one",
    authorizationId: "immutable-plan",
  };
  const nextBinding = { ...binding, effectId: "segment-two" };
  await work.begin("continuation", "one", "immutable-plan", 10);
  await work.handoff("continuation", "one", binding);
  await work.record("continuation", "one", "usage-one", 7, "provider");
  const checkpoint = await work.checkpointDeferred(
    "continuation",
    "one",
    binding,
    0,
    JSON.stringify({ completed: ["first"], inFlight: null }),
  );
  await work.pauseDeferred(
    "continuation",
    "one",
    binding,
    checkpoint.revision,
    "funding",
  );
  expect((await ledger.balance("continuation"))?.consumed).toBe(7);
  await expect(
    work.continueDeferred(
      "continuation",
      "one",
      binding,
      1,
      "two",
      nextBinding,
      10,
    ),
  ).rejects.toThrow();
  expect(
    (await work.get("continuation", "one"))?.pause?.continuationId,
  ).toBeUndefined();
  await ledger.execute("continuation", "topup", {
    kind: "grant",
    bucket: "purchased",
    credits: 20,
  });
  const results = await Promise.all([
    work.continueDeferred(
      "continuation",
      "one",
      binding,
      1,
      "two",
      nextBinding,
      10,
    ),
    work.continueDeferred(
      "continuation",
      "one",
      binding,
      1,
      "two",
      nextBinding,
      10,
    ),
  ]);
  expect(results.filter((result) => result.fresh)).toHaveLength(1);
  expect(results[0]!.work.checkpoint).toEqual(checkpoint);
  expect((await ledger.balance("continuation"))?.reserved).toBe(10);
  await expect(
    work.continueDeferred(
      "continuation",
      "one",
      binding,
      1,
      "other",
      { ...binding, effectId: "other" },
      10,
    ),
  ).rejects.toThrow("already has");
  await expect(
    work.continueDeferred("other", "one", binding, 1, "two", nextBinding, 10),
  ).rejects.toThrow();
  await expect(
    work.continueDeferred(
      "continuation",
      "one",
      binding,
      2,
      "two",
      nextBinding,
      10,
    ),
  ).rejects.toThrow();
  await work.record("continuation", "two", "usage-two", 5, "provider");
  await work.finishDeferred(
    "continuation",
    "two",
    nextBinding,
    "succeeded",
    "done",
  );
  expect((await ledger.balance("continuation"))?.consumed).toBe(12);
  expect((await work.get("continuation", "one"))?.charged).toBe(7);
  expect((await ledger.balance("continuation"))?.reserved).toBe(0);
});

test("unknown provider outcome cannot become a resumable funding pause", async () => {
  const { createPostgresCreditWork } = await import("../src/creditWork");
  const work = createPostgresCreditWork(client);
  await ledger.initialize("uncertain-pause", seed());
  const binding = { effectId: "effect", authorizationId: "plan" };
  await work.begin("uncertain-pause", "job", "plan", 10);
  await work.handoff("uncertain-pause", "job", binding);
  await work.checkpointDeferred(
    "uncertain-pause",
    "job",
    binding,
    0,
    "checkpoint",
  );
  await work.finishDeferred(
    "uncertain-pause",
    "job",
    binding,
    "unknown",
    "unknown",
  );
  await expect(
    work.pauseDeferred("uncertain-pause", "job", binding, 1, "funding"),
  ).rejects.toThrow();
  expect((await ledger.balance("uncertain-pause"))?.reserved).toBe(10);
});

test("inspect persisted operations without issuing credits or disclosing the account", async () => {
  const id = "PRIVATE_MARKER";
  await ledger.initialize(id, seed(0));
  const command = { kind: "grant", bucket: "purchased", credits: 400 } as const;
  const inspect = (credits = 400) =>
    inspectCreditReceipt(store, id, "grant-1", { ...command, credits });
  expect((await inspect()).outcome).toBe("missing");
  await ledger.execute(id, "grant-1", command);
  await ledger.execute(id, "later", { kind: "debit", credits: 20 });
  const result = await inspect();
  expect(result.outcome).toBe("matched");
  expect(JSON.stringify(result)).not.toContain(id);
  expect((await inspect(401)).outcome).toBe("conflict");
  expect((await inspect(-1)).outcome).toBe("invalid");
  expect((await ledger.balance(id))?.purchasedRemaining).toBe(380);
  expect(
    (await inspectCreditReceipt(store, "absent", "grant-1", command)).outcome,
  ).toBe("unavailable");
});

test("subscription allowance expires even on release and fences delayed grants", async () => {
  const id = "member";
  await ledger.initialize(id, {
    ...seed(12),
    periodId: "2000-01-01T00:00:00.000Z",
    promotionalRemaining: 3,
  });
  const cmd = {
    kind: "subscription",
    membershipId: "m",
    revision: 1,
    periodId: new Date(Date.now() - 10000).toISOString(),
    periodEnd: new Date(Date.now() + 60000).toISOString(),
    allowance: 20,
    revoked: false,
  } as const;
  await ledger.execute(id, "1", cmd);
  await ledger.execute(id, "2", {
    kind: "reserve",
    reservationId: "r",
    credits: 4,
  });
  await ledger.execute(id, "3", { ...cmd, revision: 2 });
  expect((await ledger.balance(id))?.periodRemaining).toBe(16);
  await ledger.execute(id, "4", { ...cmd, revision: 3, revoked: true });
  await ledger.execute(id, "5", { kind: "release", reservationId: "r" });
  await ledger.execute(id, "1", cmd);
  expect(availableCredits((await ledger.balance(id))!)).toBe(15);
  await expect(ledger.execute(id, "6", cmd)).rejects.toThrow();
  await expect(
    ledger.execute(id, "7", { ...cmd, revision: 4 }),
  ).rejects.toThrow();
  const expired = {
    ...cmd,
    revision: 5,
    periodId: new Date(Date.now() - 5000).toISOString(),
    periodEnd: new Date(Date.now() - 1000).toISOString(),
  };
  await ledger.execute(id, "8", expired);
  expect(availableCredits((await ledger.balance(id))!)).toBe(15);
  expect(
    availableCredits({
      ...seed(12),
      periodEnd: expired.periodEnd,
      periodAllowance: 10,
      periodRemaining: 10,
      subscription: { id: "m", revision: 5, revoked: false },
    }),
  ).toBe(12);
});

test("verified upgrades grant only the delta while preserving reservations and spend", async () => {
  const id = "upgrade";
  await ledger.initialize(id, {
    ...seed(30),
    periodId: "2000-01-01T00:00:00.000Z",
  });
  const cmd = {
    kind: "subscription",
    membershipId: id,
    revision: 1,
    periodId: new Date(Date.now() - 10000).toISOString(),
    periodEnd: new Date(Date.now() + 100000).toISOString(),
    allowance: 100,
    revoked: false,
  } as const;
  await ledger.execute(id, "old", cmd);
  await ledger.execute(id, "d", { kind: "debit", credits: 20 });
  await ledger.execute(id, "r", {
    kind: "reserve",
    reservationId: "hold",
    credits: 30,
  });
  const next = { ...cmd, revision: 2, increasedFrom: 100, allowance: 125 };
  await expect(
    ledger.execute(id, "bad", { ...next, increasedFrom: 99 }),
  ).rejects.toThrow();
  await Promise.all([
    ledger.execute(id, "new", next),
    ledger.execute(id, "new", next),
  ]);
  await ledger.execute(id, "retry", { ...next, revision: 3 });
  expect(await ledger.balance(id)).toMatchObject({
    periodRemaining: 75,
    reserved: 30,
    consumed: 20,
    purchasedRemaining: 30,
  });
  await ledger.execute(id, "done", {
    kind: "settle",
    reservationId: "hold",
    credits: 10,
  });
  expect((await ledger.balance(id))?.periodRemaining).toBe(95);
  await expect(
    ledger.execute(id, "down", {
      ...next,
      revision: 4,
      increasedFrom: 125,
      allowance: 100,
    }),
  ).rejects.toThrow();
});

function review(charged: number, absorbed: number) {
  return {
    actor: "operator",
    reason: "provider confirmed",
    evidence: "receipt",
    charged,
    absorbed,
  };
}
import { createCreditReconciliation } from "../src/prepaidPostgres";
import {
  createPostgresCreditWork as worker,
  creditWorkPostgresSchemaSql as workSchema,
} from "../src/creditWork";
test("reviewed opening, replay and drift detection preserve originals", async () => {
  const a = "opening",
    audit = createCreditReconciliation(client);
  await ledger.initialize(a, seed());
  await db.query(
    "UPDATE billing_credits.accounts SET opening=NULL WHERE account_id=$1",
    [a],
  );
  expect((await audit.reconcile(a)).status).toBe("opening-required");
  const reserve = () =>
    ledger.execute(a, "hold", {
      kind: "reserve",
      credits: 12,
      reservationId: "r",
    });
  await expect(reserve()).rejects.toThrow("opening");
  await expect(
    audit.reviewOpening(
      a,
      { account: seed(9), reservations: [] },
      review(0, 0),
    ),
  ).rejects.toThrow("mismatch");
  await audit.reviewOpening(
    a,
    { account: seed(), reservations: [] },
    review(0, 0),
  );
  await reserve();
  await reserve();
  await ledger.execute(a, "end", {
    kind: "settle",
    credits: 3,
    reservationId: "r",
  });
  expect(await audit.reconcile(a)).toEqual({ status: "matched", checked: 2 });
  await db.query(
    "UPDATE billing_credits.accounts SET state=initial_state WHERE account_id=$1",
    [a],
  );
  expect(await audit.reconcile(a)).toMatchObject({
    status: "drift",
    reason: "balance",
  });
  expect((await ledger.balance(a))?.purchasedRemaining).toBe(100);
  await db.query(
    "DELETE FROM billing_credits.operations WHERE account_id=$1 AND revision=1",
    [a],
  );
  expect(await audit.reconcile(a)).toMatchObject({
    status: "drift",
    reason: "sequence",
  });
});
test("revoked hold does not repay reversal debt and replay uses original effective time", async () => {
  const a = "expired",
    start = new Date(Date.now() - 5000).toISOString(),
    end = new Date(Date.now() + 60000).toISOString();
  await ledger.initialize(a, {
    ...seed(0),
    periodId: "2000-01-01T00:00:00.000Z",
  });
  const sub = {
    kind: "subscription" as const,
    membershipId: "m",
    periodId: start,
    periodEnd: end,
    allowance: 10,
    revoked: false,
    revision: 1,
  };
  await ledger.execute(a, "subscription", sub);
  await ledger.execute(a, "hold", {
    kind: "reserve",
    credits: 10,
    reservationId: "r",
  });
  await ledger.execute(a, "reverse", {
    kind: "reverse",
    bucket: "purchased",
    credits: 10,
  });
  await ledger.execute(a, "cancel", { ...sub, revoked: true, revision: 2 });
  await ledger.execute(a, "release", { kind: "release", reservationId: "r" });
  expect((await ledger.balance(a))?.debt).toBe(10);
  expect(await createCreditReconciliation(client).reconcile(a)).toEqual({
    status: "matched",
    checked: 5,
  });
});
test("account events, limits, reviewed totals and terminal outcomes are immutable", async () => {
  const a = "fenced",
    w = worker(client),
    binding = { effectId: "e", authorizationId: "approval" };
  await db.exec(workSchema());
  await ledger.initialize(a, seed());
  for (const id of ["one", "two"]) await w.begin(a, id, "digest", 20);
  await w.handoff(a, "one", binding);
  await w.record(a, "one", "event", 6, "digest", 4);
  await expect(w.record(a, "two", "event", 6, "digest", 4)).rejects.toThrow(
    "different",
  );
  await expect(w.record(a, "one", "event", 6, "digest", 5)).rejects.toThrow(
    "different",
  );
  await w.finishDeferred(a, "one", binding, "unknown", "lost");
  await expect(
    w.finishDeferred(a, "one", binding, "failed", "result"),
  ).rejects.toThrow("review");
  await expect(
    w.resolveDeferred(a, "one", binding, "failed", "result", review(4, 0)),
  ).rejects.toThrow("totals");
  expect((await ledger.balance(a))?.reserved).toBe(40);
  const resolve = () =>
    w.resolveDeferred(a, "one", binding, "failed", "result", review(4, 2));
  await resolve();
  await resolve();
  await expect(
    w.finishDeferred(a, "one", binding, "succeeded", "result"),
  ).rejects.toThrow("Conflicting");
  expect((await ledger.balance(a))?.reserved).toBe(20);
  expect((await createCreditReconciliation(client).reconcile(a)).status).toBe(
    "matched",
  );
});
