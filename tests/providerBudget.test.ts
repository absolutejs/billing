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
