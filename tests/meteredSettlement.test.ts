import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import {
  createPostgresCreditWork,
  creditWorkPostgresSchemaSql,
} from "../src/creditWork";
import {
  createCreditAccountLedger,
  migrateLegacyCreditAccount,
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
const ledger = createCreditAccountLedger(
  createPostgresCreditAccountStore(client),
);
const store = createPostgresCreditWork(client);
beforeAll(() =>
  db.exec(creditAccountPostgresSchemaSql() + creditWorkPostgresSchemaSql()),
);
afterAll(() => db.close());
const seed = (id: string, credits = 100) =>
  ledger.initialize(
    id,
    migrateLegacyCreditAccount({
      bonusCredits: credits,
      consumed: 0,
      periodAllowance: 0,
      periodId: "2026-11-01T00:00:00.000Z",
      periodEnd: null,
    }),
  );
test("metered estimate overruns charge actual usage once, including after settlement", async () => {
  await seed("actual");
  await store.begin("actual", "w", "r", 1, undefined, undefined, {
    maxCredits: 100,
  });
  expect(await store.record("actual", "w", "e", 5, "ref")).toEqual({
    charged: 5,
    fresh: true,
  });
  expect(await store.record("actual", "w", "e", 5, "ref")).toEqual({
    charged: 5,
    fresh: false,
  });
  await store.finish("actual", "w", "result");
  await store.finish("actual", "w", "result");
  expect((await ledger.balance("actual"))?.consumed).toBe(5);
  expect((await ledger.balance("actual"))?.reserved).toBe(0);
  expect((await ledger.balance("actual"))?.promotionalRemaining).toBe(95);
  expect(
    (
      await store.begin("actual", "w", "r", 1, undefined, undefined, {
        maxCredits: 100,
      })
    ).fresh,
  ).toBe(false);
  await expect(store.record("actual", "w", "e", 6, "ref")).rejects.toThrow(
    "different input",
  );
});
test("explicit caps remain hard; known costs are absorbed without debt", async () => {
  for (const metered of [false, true]) {
    const id = `cap-${metered}`;
    await seed(id);
    await store.begin(
      id,
      "w",
      "r",
      1,
      undefined,
      undefined,
      metered ? { maxCredits: 3 } : undefined,
    );
    expect((await store.record(id, "w", "e", 5, "r")).charged).toBe(
      metered ? 3 : 1,
    );
    const work = await store.finish(id, "w", "preserved");
    expect(work.absorbed).toBe(metered ? 2 : 4);
    expect((await ledger.balance(id))?.debt).toBe(0);
  }
});
test("competing overruns cannot consume reserved or unavailable credits", async () => {
  await seed("race", 5);
  await Promise.all(
    ["a", "b"].map((w) =>
      store.begin("race", w, w, 1, undefined, undefined, { maxCredits: 100 }),
    ),
  );
  const results = await Promise.all(
    ["a", "b"].map((w) => store.record("race", w, w, 5, w)),
  );
  expect(results.reduce((sum, r) => sum + r.charged, 0)).toBe(5);
  await Promise.all(["a", "b"].map((w) => store.finish("race", w, "result")));
  expect((await ledger.balance("race"))?.debt).toBe(0);
  expect((await ledger.balance("race"))?.reserved).toBe(0);
  expect((await ledger.balance("race"))?.consumed).toBe(5);
});
test("a host may narrow each event's charge for a shared authorization cap", async () => {
  await seed("limit");
  await store.begin("limit", "w", "r", 1, undefined, undefined, {
    maxCredits: 100,
  });
  expect((await store.record("limit", "w", "e", 7, "r", 2)).charged).toBe(2);
  expect((await store.finish("limit", "w", "result")).absorbed).toBe(5);
});
test("promotional authorizations cannot silently become member metering", async () => {
  await seed("sponsor");
  expect(() =>
    store.begin(
      "sponsor",
      "w",
      "r",
      1,
      undefined,
      { kind: "promotional", actorId: "admin", beneficiaryId: "sponsor" },
      { maxCredits: 100 },
    ),
  ).toThrow("member funding");
});
