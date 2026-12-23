import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { readProviderBalances } from "../src/balances";
import {
  checkoutHandoffPostgresSchemaSql,
  createPostgresCheckoutHandoffs,
} from "../src/checkoutHandoff";
import { quoteCreditAmount } from "../src/creditPurchase";
import {
  createPostgresCreditWork,
  creditWorkPostgresSchemaSql,
} from "../src/creditWork";
import {
  clearBillingHealthLog,
  createBillingHealthChecks,
  recordPayment,
  type BillingHealthCheckName,
  type BillingHealthOptions,
} from "../src/health";
import {
  billingFailureKind,
  recordBillingProblem,
  recordBillingSuccess,
  startBillingWait,
} from "../src/healthLog";
import { computeInvoice, createPlan } from "../src/index";
import { createUsageLedger, type LedgerCommit } from "../src/ledger";
import { createPaidWorkPolicy } from "../src/paidWorkPolicy";
import {
  createCreditAccountLedger,
  migrateLegacyCreditAccount,
  type CreditAccountStore,
} from "../src/prepaid";
import {
  createPostgresCreditAccountStore,
  creditAccountPostgresSchemaSql,
  type CreditSqlClient,
} from "../src/prepaidPostgres";
import {
  createProviderBudget,
  providerBudgetPostgresSchemaSql,
} from "../src/providerBudget";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const db = new PGlite();
const client: CreditSqlClient = {
  query: (query, parameters) => db.query(query, [...parameters]),
  transaction: (run) =>
    db.transaction((tx) =>
      run({ query: (query, parameters) => tx.query(query, [...parameters]) }),
    ),
};
const down = () => Object.assign(new Error("no"), { code: "ECONNREFUSED" });
const broken = (error: () => unknown = down): CreditSqlClient => ({
  query: async () => {
    throw error();
  },
  transaction: async () => {
    throw error();
  },
});
/** Connects and starts the transaction, then fails on its first query. */
const halfBroken = (error: () => unknown): CreditSqlClient => ({
  ...broken(error),
  transaction: (run) => run(broken(error)),
});
const accounts = createPostgresCreditAccountStore(client);
const ledger = createCreditAccountLedger(accounts);
const work = createPostgresCreditWork(client);
const open = async (credits = 100) => {
  const id = crypto.randomUUID();
  await ledger.initialize(
    id,
    migrateLegacyCreditAccount({
      bonusCredits: credits,
      consumed: 0,
      periodAllowance: 0,
      periodId: "2026-11-01T00:00:00.000Z",
    }),
  );

  return id;
};
const run = async (
  name: BillingHealthCheckName,
  options: BillingHealthOptions = {},
) => {
  const check = createBillingHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const status = async (
  name: BillingHealthCheckName,
  options?: BillingHealthOptions,
) => (await run(name, options)).status;
const times = async (count: number, step: () => unknown) => {
  for (let index = 0; index < count; index += 1)
    await Promise.resolve()
      .then(step)
      .catch(() => undefined);
};

beforeAll(async () => {
  await db.exec(
    `${creditAccountPostgresSchemaSql()}${creditWorkPostgresSchemaSql()}${checkoutHandoffPostgresSchemaSql()}
     ${providerBudgetPostgresSchemaSql()}`,
  );
});
afterAll(() => db.close());
beforeEach(clearBillingHealthLog);

describe("billing health checks", () => {
  test("pass when nothing has happened", async () => {
    for (const check of createBillingHealthChecks({ graceMs: 0, work }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, with a group on public ones only", () => {
    const checks = createBillingHealthChecks({
      describe: { billing_credits: { title: "Balance" } },
      exclude: ["billing_approvals"],
      group: "Payments",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));
    expect(described.has("billing_approvals")).toBe(false);
    expect(described.get("billing_credits")).toMatchObject({
      group: "Payments",
      source: "@absolutejs/billing",
      title: "Balance",
    });
    expect(described.get("billing_charges")).not.toHaveProperty("group");
  });

  test("pass during the grace period, saying what they would be", async () => {
    await times(3, () => createPostgresCreditAccountStore(broken()).read("a"));
    const result = await run("billing_credits", { graceMs: MINUTE });
    expect(result.status).toBe("pass");
    expect(result.observed).toMatchObject({ wouldBe: "fail" });
  });

  test("forget what is outside the window", async () => {
    for (let index = 0; index < 3; index += 1)
      recordBillingProblem(
        "credits",
        "storage",
        "down",
        Date.now() - 6 * MINUTE,
      );
    expect(await status("billing_credits")).toBe("pass");
  });
});

describe("credits", () => {
  test("fail after three storage failures in a row, and recover", async () => {
    const dead = createCreditAccountLedger(
      createPostgresCreditAccountStore(broken()),
    );
    await times(2, () => dead.balance("a"));
    expect(await status("billing_credits")).toBe("warn");
    await times(1, () => dead.balance("a"));
    const result = await run("billing_credits");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("can't be reached");
    const id = await open();
    for (let index = 0; index < 3; index += 1) await ledger.balance(id);
    expect(await status("billing_credits")).toBe("warn");
  });

  test("fail at once when the tables are missing or the password is refused", async () => {
    await times(1, () =>
      createPostgresCreditAccountStore(client, "nowhere").read("a"),
    );
    const missing = await run("billing_credits");
    expect(missing.status).toBe("fail");
    expect(missing.message).toContain("tables are missing");
    clearBillingHealthLog();
    await times(1, () =>
      createPostgresCreditAccountStore(
        broken(() => Object.assign(new Error("x"), { code: "28P01" })),
      ).read("a"),
    );
    expect(await status("billing_credits")).toBe("fail");
  });

  test("count a transaction once, and rules at work never", async () => {
    const id = await open(1);
    clearBillingHealthLog();
    await times(5, () =>
      ledger.execute(id, crypto.randomUUID(), {
        allowDebt: false,
        credits: 50,
        kind: "debit",
      }),
    );
    expect((await run("billing_credits")).observed).toMatchObject({
      failures: 0,
      successes: 5,
    });
    expect(await status("billing_charges")).toBe("pass");
    const half = createCreditAccountLedger(
      createPostgresCreditAccountStore(halfBroken(down)),
    );
    await times(1, () => half.receipt(id, "op"));
    expect((await run("billing_credits")).observed).toMatchObject({
      failures: 1,
    });
  });

  test("see failures of a custom store, but not its rules", async () => {
    const state = migrateLegacyCreditAccount({
      bonusCredits: 1,
      consumed: 0,
      periodAllowance: 0,
      periodId: "2026-11-01T00:00:00.000Z",
    });
    const custom = (save: () => Promise<void>): CreditAccountStore => ({
      initialize: async () => undefined,
      read: async () => state,
      transaction: (_, body) =>
        body({
          account: state,
          receipt: async () => null,
          reservation: async () => null,
          save,
        }),
    });
    const spend = (store: CreditAccountStore, credits: number) =>
      createCreditAccountLedger(store).execute("a", "op", {
        credits,
        kind: "debit",
      });
    await times(4, () =>
      spend(
        custom(async () => undefined),
        9,
      ),
    );
    expect(await status("billing_credits")).toBe("pass");
    await times(3, () =>
      spend(
        custom(async () => {
          throw down();
        }),
        1,
      ),
    );
    expect(await status("billing_credits")).toBe("fail");
    expect(await status("billing_charges")).toBe("fail");
  });

  test("warn about a stuck transaction", async () => {
    const done = startBillingWait("credits");
    const later = { now: () => Date.now() + 2 * MINUTE };
    expect(await status("billing_credits", later)).toBe("warn");
    done();
    expect(await status("billing_credits", later)).toBe("pass");
  });

  test("warn when a stored balance doesn't add up", async () => {
    const id = await open();
    await db.query(
      `UPDATE billing_credits.accounts SET state = jsonb_set(state, '{debt}', '-1') WHERE account_id = $1`,
      [id],
    );
    await times(1, () => ledger.balance(id));
    expect(await status("billing_records")).toBe("warn");
  });
});

describe("purchased credits", () => {
  const renewal = (revision: number, membershipId = "m") =>
    ({
      allowance: 10,
      kind: "subscription",
      membershipId,
      periodEnd: "2099-01-01T00:00:00.000Z",
      periodId: "2026-12-01T00:00:00.000Z",
      revision,
      revoked: false,
    }) as const;

  test("warn when one renewal is refused, but not for a late update", async () => {
    const id = await open(0);
    await ledger.execute(id, "one", renewal(2));
    await times(3, () => ledger.execute(id, "late", renewal(1)));
    expect(await status("billing_purchased_credits")).toBe("pass");
    await times(1, () => ledger.execute(id, "other", renewal(3, "other")));
    expect(await status("billing_purchased_credits")).toBe("warn");
    // Another purchase working doesn't give that customer their credits.
    await ledger.execute(id, "grant", {
      bucket: "purchased",
      credits: 1,
      kind: "grant",
    });
    await ledger.execute(id, "two", renewal(3));
    expect(await status("billing_purchased_credits")).toBe("warn");
  });

  test("fail when storage loses them", async () => {
    const dead = createCreditAccountLedger(
      createPostgresCreditAccountStore(halfBroken(down)),
    );
    await times(3, () =>
      dead.execute("a", "op", {
        bucket: "purchased",
        credits: 5,
        kind: "grant",
      }),
    );
    const result = await run("billing_purchased_credits");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("can't be reached");
  });
});

describe("paid work", () => {
  test("records one outcome per step, and fails with the database", async () => {
    const id = await open();
    clearBillingHealthLog();
    await work.begin(id, "w", "request", 10);
    await work.record(id, "w", "e", 4, "llm");
    await work.finish(id, "w", "done");
    expect((await run("billing_paid_work")).observed).toMatchObject({
      failures: 0,
      successes: 3,
    });
    await times(3, () =>
      createPostgresCreditWork(broken()).begin(id, "x", "request", 10),
    );
    expect(await status("billing_paid_work")).toBe("fail");
  });

  test("warn when the app pays for work over customers' budgets", async () => {
    const id = await open();
    await work.begin(id, "over", "request", 20);
    await work.record(id, "over", "e1", 20, "llm");
    expect(await status("billing_absorbed_cost")).toBe("pass");
    // A limit the app sets itself is a discount, not a loss.
    await work.record(id, "over", "e2", 100, "llm", 0);
    expect(await status("billing_absorbed_cost")).toBe("pass");
    await work.record(id, "over", "e3", 20, "llm");
    const result = await run("billing_absorbed_cost");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("50%");
  });

  test("warn about credits held by work nobody finished", async () => {
    const id = await open();
    const binding = { authorizationId: "a", effectId: "e" };
    await work.begin(id, "lost", "request", 5);
    await work.handoff(id, "lost", binding);
    expect(await status("billing_held_credits")).toBe("pass");
    await work.finishDeferred(id, "lost", binding, "unknown", "?");
    await work.finishDeferred(id, "lost", binding, "unknown", "?");
    expect((await run("billing_held_credits")).observed).toEqual({
      uncertain: 1,
    });
    // With the store, work a crash left behind counts too.
    await work.begin(id, "crashed", "request", 5);
    await db.query(
      `UPDATE billing_credits.work SET updated_at = now() - interval '2 days' WHERE account_id = $1 AND work_id = 'crashed'`,
      [id],
    );
    expect((await run("billing_held_credits", { work })).observed).toEqual({
      stale: 1,
      uncertain: 1,
    });
    const unreadable = await run("billing_held_credits", {
      work: createPostgresCreditWork(broken(() => new Error("secret host"))),
    });
    expect(unreadable.status).toBe("warn");
    expect(unreadable.message).not.toContain("secret");
    await work.resolveDeferred(id, "lost", binding, "failed", "no", {
      actor: "operator",
      reason: "no effect",
      evidence: "case",
      charged: 0,
      absorbed: 0,
    });
    await work.finish(id, "crashed", "no", true);
    expect(await status("billing_held_credits", { work })).toBe("pass");
  });

  test("warn when most customers are out of credits, not when one is", async () => {
    const refuse = (id: string) =>
      times(1, () =>
        ledger.execute(id, crypto.randomUUID(), { credits: 5, kind: "debit" }),
      );
    const poor = await open(0);
    for (let index = 0; index < 30; index += 1) await refuse(poor);
    expect(await status("billing_refusals")).toBe("pass");
    for (let index = 0; index < 20; index += 1) await refuse(await open(0));
    expect(await status("billing_refusals")).toBe("warn");
  });

  test("warn when approvals are lost, not when the policy says no", async () => {
    type Work = { closed?: boolean; userSub: string };
    let current: Work | undefined;
    const policy = createPaidWorkPolicy<Work>({
      currentWork: () => current,
      withWork: (_, body) => body(),
    });
    await times(5, () =>
      policy.withPaidRequester("u", "GET", () => policy.authorizePaidWork()),
    );
    expect(await status("billing_approvals")).toBe("pass");
    current = { closed: true, userSub: "u" };
    await times(3, () => policy.authorizePaidWork());
    expect(await status("billing_approvals")).toBe("warn");
  });
});

describe("checkout", () => {
  const quote = {
    amountCents: 500,
    credits: 50,
    currency: "USD",
    productId: "p",
  };

  test("fail with its database, and at once for a broken catalog", async () => {
    const dead = createPostgresCheckoutHandoffs(broken());
    await times(3, () => dead.issue("a", quote));
    expect(await status("billing_checkout")).toBe("fail");
    clearBillingHealthLog();
    const catalog = {
      bonusWindows: [],
      creditsPerCent: 1,
      maximumCents: 1000,
      minimumCents: 100,
      stepCents: 100,
    };
    expect(() => quoteCreditAmount(catalog, 500)).toThrow();
    const result = await run("billing_checkout");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("settings are wrong");
  });

  test("warn when most links no longer work", async () => {
    const handoffs = createPostgresCheckoutHandoffs(client);
    const { code } = await handoffs.issue("a", quote);
    expect(await handoffs.exchange(code)).not.toBeNull();
    await times(18, () => handoffs.exchange(code));
    expect(await status("billing_checkout_links")).toBe("pass");
    await handoffs.exchange(code);
    expect(await status("billing_checkout_links")).toBe("warn");
    expect(await status("billing_checkout")).toBe("pass");
  });

  test("ignore declined cards, and fail at once for a refused key", async () => {
    for (let index = 0; index < 9; index += 1)
      recordPayment(
        "stripe",
        Object.assign(new Error("Your card was declined."), {
          statusCode: 402,
          type: "StripeCardError",
        }),
      );
    expect(await status("billing_payments")).toBe("pass");
    recordPayment("stripe", { message: "Invalid API Key", statusCode: 401 });
    expect(await status("billing_payments")).toBe("fail");
    recordPayment("stripe");
    expect(await status("billing_payments")).not.toBe("fail");
  });
});

describe("usage", () => {
  const event = { amount: 100, operation: "llm", provider: "openai" };
  const store = (extra: Partial<LedgerCommit> = {}): LedgerCommit => ({
    commit: async () => undefined,
    ...extra,
  });

  test("fail when charges are lost", async () => {
    const usage = createUsageLedger({
      store: store({
        commit: async () => {
          throw down();
        },
      }),
    });
    await times(3, () => usage.record(event));
    expect(await status("billing_charges")).toBe("fail");
  });

  test("a broken rollup or its hook never undoes a charge", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => undefined);
    let commits = 0;
    const usage = createUsageLedger({
      onRollupError: () => {
        throw new Error("hook");
      },
      store: store({
        commit: async () => {
          commits += 1;
        },
        // Throws before it returns a promise.
        rollup: () => {
          throw new Error("rollup");
        },
      }),
    });
    for (let index = 0; index < 3; index += 1)
      expect((await usage.record(event)).amount).toBe(100);
    expect(commits).toBe(3);
    expect(quiet).toHaveBeenCalledTimes(3);
    quiet.mockRestore();
    expect(await status("billing_daily_totals")).toBe("fail");
    expect(await status("billing_charges")).toBe("pass");
  });

  test("tell a reached cap from one that can't be read", async () => {
    const cap = (spentSince: () => Promise<number>) =>
      createUsageLedger({ store: store({ spentSince }) }).overCap(
        100,
        new Date(0),
      );
    expect(await cap(async () => 10)).toBe(false);
    expect(await status("billing_spending_cap")).toBe("pass");
    expect(await cap(async () => 100)).toBe(true);
    expect((await run("billing_spending_cap")).message).toContain("reached");
    for (let index = 0; index < 3; index += 1)
      expect(await cap(async () => Number.NaN)).toBe(false);
    const result = await run("billing_spending_cap");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("isn't holding");
  });

  test("warn when pricing rejects a usage snapshot", async () => {
    const plan = createPlan({
      name: "p",
      pricedDimensions: { calls: { perUnitMicros: 1 } },
    });
    const invoice = (calls: number) =>
      computeInvoice({
        period: { end: 1, start: 0 },
        plan,
        tenant: "t",
        usage: { calls },
      });
    invoice(5);
    expect(await status("billing_pricing")).toBe("pass");
    expect(() => invoice(Number.NaN)).toThrow();
    invoice(5);
    expect(await status("billing_pricing")).toBe("warn");
  });
});

describe("providers", () => {
  const request = (id: string, scope: string, maxRequests = 1) => ({
    id,
    maxMicros: 1_000,
    maxRequests,
    period: "day",
    maximumMicros: 1,
    requestDigest: "digest",
    scope,
  });

  test("warn when the budget refuses requests, fail when it can't be read", async () => {
    const budget = createProviderBudget(client);
    await budget.configure(request("h0", "h"));
    expect(await budget.reserve(request("h0", "h"))).toBe(true);
    // The same request again is not a refusal.
    expect(await budget.reserve(request("h0", "h"))).toBe(false);
    expect((await run("billing_provider_budget")).observed).toMatchObject({
      total: 1,
    });
    for (let index = 1; index < 5; index += 1)
      await budget.reserve(request(`h${index}`, "h"));
    expect(await status("billing_provider_budget")).toBe("warn");
    await times(3, () =>
      createProviderBudget(broken()).reserve(request("z", "z")),
    );
    expect(await status("billing_provider_budget")).toBe("fail");
  });

  test("warn when requests cost more than was set aside", async () => {
    const budget = createProviderBudget(client);
    for (let index = 0; index < 20; index += 1) {
      await budget.configure(request("e", "e", 100));
      await budget.reserve(request(`e${index}`, "e", 100));
    }
    for (let index = 0; index < 20; index++) {
      await budget.settle(
        request(`e${index}`, "e"),
        "fulfilled",
        index < 3 ? 2 : 1,
      );
    }
    // Settling again changes nothing.
    await budget.settle(request("e0", "e"), "fulfilled", 2);
    const result = await run("billing_provider_estimates");
    expect(result.status).toBe("warn");
    expect(result.observed).toMatchObject({ failed: 3, total: 20 });
  });

  const answer = async (
    config: Parameters<typeof readProviderBalances>[0],
    respond: (url: URL) => Response,
  ) => {
    const mock = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request) =>
          respond(new URL(String(input))),
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      return await readProviderBalances(config);
    } finally {
      mock.mockRestore();
    }
  };
  const deepgram = (amount: number | null) =>
    answer({ deepgram: { apiKey: "k" } }, (url) =>
      Response.json(
        url.pathname.endsWith("/balances")
          ? { balances: amount === null ? [] : [{ amount }] }
          : { projects: [{ project_id: "p" }] },
      ),
    );

  test("follow a balance from fine to low to empty", async () => {
    await deepgram(50);
    expect(await status("billing_provider_balances")).toBe("pass");
    await deepgram(4);
    expect((await run("billing_provider_balances")).message).toBe(
      "Running low at Deepgram",
    );
    await deepgram(0);
    expect(await run("billing_provider_balances")).toMatchObject({
      message: "Nothing left at Deepgram",
      observed: { empty: 1, low: 0 },
      status: "fail",
    });
    expect(
      await status("billing_provider_balances", {
        now: () => Date.now() + 26 * HOUR,
      }),
    ).toBe("pass");
  });

  test("a balance nobody reported is unknown, not zero", async () => {
    const [tile] = await deepgram(null);
    expect(tile?.status).toBe("error");
    expect(await status("billing_provider_balances")).toBe("pass");
    await deepgram(null);
    await deepgram(null);
    expect((await run("billing_provider_balances")).message).toContain(
      "can't be read",
    );
  });

  test("warn at a tenth of an allowance, and ignore uncapped plans", async () => {
    const usage = (tokensUsed: number, monthlyTokenLimit: number | null) =>
      readProviderBalances({
        pinecone: {
          capturedAt: new Date().toISOString(),
          monthlyTokenLimit,
          tokensUsed,
        },
      });
    await usage(9_999_999, null);
    expect(await status("billing_provider_balances")).toBe("pass");
    await usage(95, 100);
    expect(await status("billing_provider_balances")).toBe("warn");
  });

  test("reporting failures distinguish access from availability without echoing vendor text", async () => {
    for (const code of [401, 403, 429, 503]) {
      const [tile] = await answer(
        { anthropic: { adminKey: "fixture" } },
        () => new Response("private vendor details", { status: code }),
      );
      expect(tile?.reportingHttpStatus).toBe(code);
      expect(tile?.status).toBe("error");
      expect(tile?.remaining).toBeNull();
      expect(JSON.stringify(tile)).not.toContain("private vendor details");
      expect(tile?.note?.includes("Admin API key")).toBe(
        code === 401 || code === 403,
      );
    }
    const [missing] = await readProviderBalances({
      anthropic: { adminKey: "" },
    });
    expect(missing?.status).toBe("unconfigured");
    expect(missing?.note).toContain("organization cost report");
    const [invalid] = await answer({ anthropic: { adminKey: "fixture" } }, () =>
      Response.json({}),
    );
    expect(invalid?.status).toBe("error");
    expect(invalid?.detail).not.toContain("$0");
  });

  test("Anthropic spend covers every page of 30 days, in dollars", async () => {
    const pages: (string | null)[] = [];
    const [tile] = await answer({ anthropic: { adminKey: "k" } }, (url) => {
      const page = url.searchParams.get("page");
      pages.push(page);
      expect(url.searchParams.get("limit")).toBe("31");

      return Response.json({
        data: [{ results: [{ amount: page ? "50.5" : "1000" }] }],
        has_more: page === null,
        next_page: page === null ? "next" : null,
      });
    });
    expect(pages).toEqual([null, "next"]);
    expect(tile?.detail).toBe("$10.51 spent (30d)");
    expect(await status("billing_provider_balances")).toBe("pass");
  });
});

test("what a failure means", () => {
  const kind = (code: string, message = "x") =>
    billingFailureKind(Object.assign(new Error(message), { code }));
  expect(kind("42P01")).toBe("not-set-up");
  expect(kind("42501")).toBe("credentials");
  expect(kind("57014")).toBe("timeout");
  expect(kind("53300")).toBe("busy");
  expect(kind("23505")).toBe("conflict");
  expect(kind("57P01")).toBe("down");
  expect(kind("CONNECTION_CLOSED")).toBe("down");
  // Bun's SQL client keeps the SQLSTATE in errno.
  expect(
    billingFailureKind(
      Object.assign(new Error("x"), {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "42P01",
      }),
    ),
  ).toBe("not-set-up");
  expect(billingFailureKind(new Error("anything"))).toBe("error");
});

test("shares count every outcome, not the spaced events", async () => {
  for (let index = 0; index < 400; index += 1)
    recordBillingSuccess("credits", "storage");
  recordBillingProblem("credits", "storage", "down");
  for (let index = 0; index < 400; index += 1)
    recordBillingSuccess("credits", "storage");
  recordBillingProblem("credits", "storage", "down");
  expect(await status("billing_credits")).toBe("pass");
});
