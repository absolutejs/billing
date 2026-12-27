import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  createProviderBudget,
  providerBudgetPostgresSchemaSql,
} from "../src/providerBudget";
import type { CreditSqlClient } from "../src/prepaidPostgres";
const db = new PGlite();
const client: CreditSqlClient = {
  query: (query, parameters) => db.query(query, [...parameters]),
  transaction: (run) =>
    db.transaction((tx) =>
      run({ query: (query, parameters) => tx.query(query, [...parameters]) }),
    ),
};
beforeAll(async () => {
  await db.exec(providerBudgetPostgresSchemaSql());
});
afterAll(() => db.close());
const b = createProviderBudget(client);
const policy = {
  scope: "tenant",
  period: "month",
  maxMicros: 10,
  maxRequests: 2,
};
const r = {
  scope: "tenant",
  period: "month",
  maximumMicros: 6,
  id: "a",
  requestDigest: "digest",
};
const proof = {
  actor: "operator",
  reason: "receipt checked",
  evidence: "ticket",
};
test("policy, identity, uncertain holds and exact settlement", async () => {
  await expect(b.reserve(r)).rejects.toThrow("Missing");
  await b.configure(policy);
  await b.configure(policy);
  await expect(b.configure({ ...policy, maxMicros: 20 })).rejects.toThrow(
    "mismatch",
  );
  expect(await b.reserve(r)).toBe(true);
  expect(await b.reserve(r)).toBe(false);
  await expect(b.reserve({ ...r, requestDigest: "changed" })).rejects.toThrow(
    "mismatch",
  );
  await expect(
    b.settle({ ...r, maximumMicros: 2 }, "fulfilled", 1),
  ).rejects.toThrow("mismatch");
  await b.settle(r, "unknown", null);
  await expect(b.settle(r, "rejected", 0)).rejects.toThrow("review");
  expect(await b.reserve({ ...r, id: "b" })).toBe(false);
  await b.resolve(r, "rejected", 0, proof);
  expect(await b.resolve(r, "rejected", 0, proof)).toBe(false);
  await expect(b.resolve(r, "fulfilled", 3, proof)).rejects.toThrow();
  expect(await b.reserve(r)).toBe(false);
});
test("overruns freeze pending review without erasing costs", async () => {
  const a = { ...r, scope: "other" };
  await b.configure({ ...policy, scope: a.scope });
  expect(await b.reserve(a)).toBe(true);
  await b.settle(a, "fulfilled", 8);
  expect(await b.inspect(a)).toMatchObject({ frozen: true, micros: 8n });
  const next = { ...a, id: "b", maximumMicros: 2 };
  expect(await b.reserve(next)).toBe(false);
  await expect(b.acknowledgeOverrun(a, 7, proof)).rejects.toThrow();
  await b.acknowledgeOverrun(a, 8, proof);
  expect(await b.reserve({ ...next, maximumMicros: 3 })).toBe(false);
  expect(await b.reserve(next)).toBe(true);
  await b.settle(next, "fulfilled", 0);
  expect(await b.reserve({ ...next, id: "c" })).toBe(false);
});
import {
  withSpendRun,
  spendSchemaSql,
  spendCall,
  spendStream,
  spendSession,
  withZeroCostSpend,
  currentSpendPermit,
  reviewSpendRun,
  settleAbandonedSpendRuns,
  paidTool,
  type SpendPolicy,
  type SpendPermit,
} from "../src/spend";
const action = { kind: "text" as const, route: "model", input: { model: "m" } };
const runtime = (id: string): SpendPolicy => ({
  client,
  runId: id,
  authorizationId: "grant-" + id,
  scope: "shared",
  period: "month",
  maxMicros: 10,
  maxRequests: 4,
  approve: async () => ({
    maximumMicros: 6,
    requestDigest: "trusted-hash",
    enforced: true,
  }),
  lookup: async (p) => ({
    ...p,
    outcome: "fulfilled",
    actualMicros: 4,
    evidence: "receipt",
  }),
});
beforeAll(async () => {
  await db.exec(spendSchemaSql());
  await createProviderBudget(client, "billing_spend").configure({
    scope: "shared",
    period: "month",
    maxMicros: 1000,
    maxRequests: 100,
  });
});
test("no ambient permission and explicit zero-cost isolation", async () => {
  await expect(spendCall(action, async () => 1)).rejects.toThrow("policy");
  await withZeroCostSpend(
    { kind: "synthetic", maxMicros: 0, allow: (a) => a.route === "model" },
    async () => {
      expect(await spendCall(action, async () => 2)).toBe(2);
      await expect(paidTool("paid", async () => 3)(null)).rejects.toThrow(
        "denied",
      );
    },
  );
});
test("attempts, tools and retries share a cap, approval cannot reopen", async () => {
  const p = runtime("one");
  let sends = 0;
  const send = async () => {
    expect(currentSpendPermit()?.runId).toBe("one");
    return ++sends;
  };
  await withSpendRun(p, async () => {
    await spendCall(action, send);
    await paidTool("lookup", send)(null);
    await expect(spendCall(action, send)).rejects.toThrow("denied");
  });
  expect(sends).toBe(2);
  await expect(withSpendRun({ ...p, runId: "other" }, send)).rejects.toThrow(
    "denied",
  );
});
test("error without independent evidence fences whole run until reviewed", async () => {
  const p = runtime("lost");
  let saved!: SpendPermit;
  p.lookup = async (permit) => {
    saved = permit;
    throw Error("private");
  };
  await expect(
    withSpendRun(p, async () => {
      await expect(
        spendCall(action, async () => {
          throw Error("timeout");
        }),
      ).rejects.toThrow("review");
      await expect(spendCall(action, async () => 1)).rejects.toThrow("closed");
    }),
  ).rejects.toThrow("review");
  const b = createProviderBudget(client, "billing_spend_runs");
  expect((await b.inspect({ scope: "lost", period: "month" })).micros).toBe(6n);
  await expect(reviewSpendRun(client, "lost", proof, [])).rejects.toThrow();
  await reviewSpendRun(client, "lost", proof, [
    { ...saved, outcome: "fulfilled", actualMicros: 2, evidence: "receipt" },
  ]);
  expect((await b.inspect({ scope: "lost", period: "month" })).micros).toBe(2n);
  await expect(withSpendRun(p, async () => 1)).rejects.toThrow("denied");
});
test("settle before terminal output, reject early exit without evidence", async () => {
  let lookups = 0;
  const p = runtime("stream");
  p.lookup = async (permit) => {
    lookups++;
    return {
      ...permit,
      outcome: "fulfilled",
      actualMicros: 2,
      evidence: "receipt",
    };
  };
  await withSpendRun(p, async () => {
    for await (const x of spendStream(
      action,
      async function* () {
        yield 1;
        yield 2;
      },
      (x) => x === 2,
    ))
      expect(lookups).toBe(x - 1);
  });
  await expect(
    withSpendRun(
      {
        ...runtime("cancel"),
        lookup: async () => {
          throw Error();
        },
      },
      async () => {
        for await (const _ of spendStream(
          action,
          async function* () {
            yield 1;
          },
          () => false,
        ))
          break;
      },
    ),
  ).rejects.toThrow("review");
});
test("session holds through close, lost close leaves an audited pending row", async () => {
  let n = 0;
  const open = () =>
    spendSession({ ...action, kind: "voice" }, () => ({
      close: async () => {
        n++;
      },
      send: async () => 1,
    }));
  await withSpendRun(runtime("voice"), async () => {
    const session = await open();
    await session.send();
    await session.close();
    await session.close();
    expect(() => session.send()).toThrow("closed");
  });
  expect(n).toBe(1);
  await expect(
    withSpendRun(runtime("crash"), async () => open()),
  ).rejects.toThrow("review");
  expect(
    (
      await createProviderBudget(client, "billing_spend_runs").inspect({
        scope: "crash",
        period: "month",
      })
    ).pending,
  ).toBe(1n);
});
test("only confirmed rejection can surface the provider failure for retry", async () => {
  const p = runtime("retry");
  p.lookup = async (x) => ({
    ...x,
    outcome: "rejected",
    actualMicros: 0,
    evidence: "proof",
  });
  await withSpendRun(p, async () => {
    await expect(
      spendCall(action, async () => {
        throw Error("transient");
      }),
    ).rejects.toThrow("transient");
  });
  await withSpendRun(runtime("charged"), async () => {
    await expect(
      spendCall(action, async () => {
        throw Error("transient");
      }),
    ).rejects.toThrow("charged");
  });
});

const inspectRun = (scope: string) =>
  createProviderBudget(client, "billing_spend_runs").inspect({
    scope,
    period: "month",
  });
const statusOf = async (runId: string) =>
  (
    await db.query<{ status: string }>(
      "SELECT status FROM billing_spend.runs WHERE run_id=$1",
      [runId],
    )
  ).rows[0]?.status;
const stopHalfway = (policy: SpendPolicy) =>
  withSpendRun(policy, async () => {
    for await (const _ of spendStream(
      action,
      async function* () {
        yield 1;
      },
      () => false,
    ))
      break;
  });

test("a stopped answer with no final cost settles at its approved maximum", async () => {
  const p = {
    ...runtime("stopped"),
    lookup: async () => null,
    withoutEvidence: "charge-maximum" as const,
  };
  await expect(stopHalfway(p)).rejects.toThrow("charged");
  expect(await inspectRun("stopped")).toMatchObject({
    frozen: false,
    micros: 6n,
    pending: 0n,
  });
  expect(await statusOf("stopped")).toBe("closed");
});

test("without that choice, or when the lookup itself fails, the hold stays", async () => {
  await expect(
    stopHalfway({ ...runtime("held"), lookup: async () => null }),
  ).rejects.toThrow("review");
  await expect(
    stopHalfway({
      ...runtime("unread"),
      lookup: async () => {
        throw Error("storage down");
      },
      withoutEvidence: "charge-maximum",
    }),
  ).rejects.toThrow("review");
  expect((await inspectRun("held")).pending).toBe(1n);
  expect((await inspectRun("unread")).pending).toBe(1n);
  await expect(
    withSpendRun(
      { ...runtime("typo"), withoutEvidence: "ignore" as "hold" },
      async () => 1,
    ),
  ).rejects.toThrow("policy");
});

test("a finished answer with no reported cost costs the maximum and the run goes on", async () => {
  await withSpendRun(
    {
      ...runtime("silent"),
      lookup: async () => null,
      maxMicros: 12,
      withoutEvidence: "charge-maximum",
    },
    async () => {
      expect(await spendCall(action, async () => 1)).toBe(1);
      expect(await spendCall(action, async () => 2)).toBe(2);
    },
  );
  expect((await inspectRun("silent")).micros).toBe(12n);
});

test("runs a crash left behind settle at their maximum, once, and only old ones", async () => {
  let release = () => {};
  const live = withSpendRun(runtime("dead"), () =>
    spendCall(
      action,
      () => new Promise<void>((resolve) => (release = resolve)),
    ),
  );
  await Bun.sleep(20);
  const sweep = () =>
    settleAbandonedSpendRuns(client, { actor: "sweep", olderThanMs: 60_000 });
  expect((await sweep()).settled).not.toContain("dead");
  await db.query(
    "UPDATE billing_spend.runs SET created_at = now() - interval '1 hour' WHERE run_id='dead'",
  );
  expect(await sweep()).toEqual({ failed: [], settled: ["dead"] });
  expect(await sweep()).toEqual({ failed: [], settled: [] });
  expect(await statusOf("dead")).toBe("reviewed");
  expect(await inspectRun("dead")).toMatchObject({ micros: 6n, pending: 0n });
  // The worker was alive after all: it learns it was given up on.
  release();
  await expect(live).rejects.toThrow("review");
  expect((await inspectRun("dead")).micros).toBe(6n);
});

test("a block caused by a failed request says what failed", async () => {
  await createProviderBudget(client, "billing_spend").configure({
    scope: "causes",
    period: "month",
    maxMicros: 100,
    maxRequests: 10,
  });
  const lost = Error("connection reset");
  const failing = (id: string, work: () => Promise<unknown>) =>
    withSpendRun(
      {
        ...runtime(id),
        scope: "causes",
        lookup: async () => null,
        withoutEvidence: "charge-maximum",
      },
      work,
    ).then(
      () => null,
      (error: unknown) => error,
    );
  const calls = {
    call: () =>
      spendCall(action, async () => {
        throw lost;
      }),
    stream: async () => {
      for await (const _ of spendStream(
        action,
        async function* () {
          yield 1;
          throw lost;
        },
        () => false,
      ));
    },
    session: async () =>
      spendSession(action, () => {
        throw lost;
      }),
  };
  for (const [id, work] of Object.entries(calls))
    expect(await failing("cause-" + id, work)).toMatchObject({
      cause: lost,
      code: "charged",
      name: "SpendBlocked",
    });
});
