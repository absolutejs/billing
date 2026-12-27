import { expect, test } from "bun:test";
import postgres from "postgres";
import {
  createCreditAccountLedger,
  migrateLegacyCreditAccount,
} from "../src/prepaid";
import {
  createPostgresCreditAccountStore,
  creditAccountPostgresSchemaSql,
  findAbandonedReservations,
  type CreditSql,
  type CreditSqlClient,
} from "../src/prepaidPostgres";
import {
  createPostgresCreditWork,
  creditWorkPostgresSchemaSql,
} from "../src/creditWork";

const databaseUrl = process.env.BILLING_TEST_DATABASE_URL;
(databaseUrl ? test : test.skip)(
  "real postgres.js preserves JSON objects through ledger and work writes",
  async () => {
    const sql = postgres(databaseUrl!, { max: 1, prepare: false });
    const schema = `billing_json_test_${crypto.randomUUID().replaceAll("-", "")}`;
    const query =
      (connection: typeof sql | postgres.TransactionSql) =>
      async (statement: string, values: readonly unknown[]) => {
        const parameters = values.map((value) => {
          if (
            value === null ||
            typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          )
            return value;
          throw Error("Expected primitive SQL parameter");
        });
        return {
          rows: [
            ...(await connection.unsafe<Record<string, unknown>[]>(
              statement,
              parameters,
            )),
          ],
        };
      };
    const client: CreditSqlClient = {
      query: query(sql),
      transaction: async <T>(run: (sql: CreditSql) => Promise<T>) => {
        let result!: T;
        await sql.begin(async (tx) => {
          result = await run({ query: query(tx) });
        });
        return result;
      },
    };
    try {
      await sql
        .unsafe(
          creditAccountPostgresSchemaSql(schema) +
            creditWorkPostgresSchemaSql(schema),
        )
        .simple();
      const ledger = createCreditAccountLedger(
        createPostgresCreditAccountStore(client, schema),
      );
      await ledger.initialize(
        "test",
        migrateLegacyCreditAccount({
          bonusCredits: 3,
          consumed: 0,
          periodAllowance: 0,
          periodId: "2026-09-01T00:00:00.000Z",
          periodEnd: null,
        }),
      );
      expect((await ledger.balance("test"))?.promotionalRemaining).toBe(3);
      await ledger.execute("test", "grant", {
        kind: "grant",
        bucket: "purchased",
        credits: 2,
      });
      expect(
        (await ledger.receipt("test", "grant"))?.account.purchasedRemaining,
      ).toBe(2);
      const work = createPostgresCreditWork(client, schema);
      const claim = await work.begin("test", "work", "digest", 2);
      expect(claim.fresh).toBe(true);
      await work.finish("test", "work", "done", false);
      expect((await work.get("test", "work"))?.status).toBe("completed");
      expect((await ledger.balance("test"))?.reserved).toBe(0);
      for (const id of ["settled", "left", "running"])
        await ledger.execute("test", `hold:${id}`, {
          credits: 1,
          kind: "reserve",
          reservationId: id,
        });
      await ledger.execute("test", "settle", {
        credits: 1,
        kind: "settle",
        reservationId: "settled",
      });
      await sql.unsafe(
        `update ${schema}.reservations set updated_at=now()-interval '2 hours' where reservation_id<>'running'`,
      );
      const search = { olderThanMs: 3_600_000 };
      const abandoned = await findAbandonedReservations(client, search, schema);
      expect(abandoned.map((item) => item.reservation.id)).toEqual(["left"]);
      expect(abandoned[0]?.accountId).toBe("test");
      await ledger.execute("test", "release", {
        kind: "release",
        reservationId: "left",
      });
      expect(await findAbandonedReservations(client, search, schema)).toEqual(
        [],
      );
      await expect(
        findAbandonedReservations(client, { olderThanMs: 0 }, schema),
      ).rejects.toThrow("Invalid reservation search");
      const rows = await sql.unsafe(
        `select jsonb_typeof(state) as kind from ${schema}.accounts union all select jsonb_typeof(state) from ${schema}.work union all select jsonb_typeof(state) from ${schema}.reservations union all select jsonb_typeof(receipt) from ${schema}.operations`,
      );
      expect(rows.length).toBeGreaterThan(4);
      expect(rows.every((row) => row.kind === "object")).toBe(true);
    } finally {
      await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await sql.end();
    }
  },
  30000,
);

import {
  createProviderBudget,
  providerBudgetPostgresSchemaSql,
} from "../src/providerBudget";
import {
  spendSchemaSql,
  withSpendRun,
  spendCall,
  type SpendPolicy,
} from "../src/spend";
import { createCreditReconciliation } from "../src/prepaidPostgres";
(databaseUrl ? test : test.skip)(
  "competing connections share one policy and one customer event, migration stops on duplicates",
  async () => {
    const n = "test_" + crypto.randomUUID().replaceAll("-", "");
    const sql = postgres(databaseUrl!, { max: 6, prepare: false });
    const query =
      (conn: typeof sql | postgres.TransactionSql): CreditSql["query"] =>
      async (s, args) => ({
        rows: [...(await conn.unsafe(s, args as (string | number | null)[]))],
      });
    const client: CreditSqlClient = {
      query: query(sql),
      transaction: async <T>(fn: (tx: CreditSql) => Promise<T>) => {
        let result!: T;
        await sql.begin(async (tx) => {
          result = await fn({ query: query(tx) });
        });
        return result;
      },
    };
    try {
      await sql.unsafe(
        creditAccountPostgresSchemaSql(n) +
          creditWorkPostgresSchemaSql(n) +
          providerBudgetPostgresSchemaSql(n),
      );
      const b = () => createProviderBudget(client, n);
      const scope = { scope: "org", period: "day" };
      await b().configure({ ...scope, maxMicros: 20, maxRequests: 10 });
      const attempts = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          b().reserve({
            ...scope,
            id: String(i),
            maximumMicros: 6,
            requestDigest: "digest",
          }),
        ),
      );
      expect(attempts.filter(Boolean)).toHaveLength(3);
      expect(await b().inspect(scope)).toMatchObject({
        micros: 18n,
        requests: 3n,
      });
      await sql.unsafe(spendSchemaSql(n));
      const host: SpendPolicy = {
        client,
        schema: n,
        scope: "org",
        period: "hour",
        runId: "run",
        authorizationId: "grant",
        maxMicros: 10,
        maxRequests: 2,
        approve: async () => ({
          maximumMicros: 6,
          enforced: true,
          requestDigest: "verified",
        }),
        lookup: async (p) => ({
          ...p,
          outcome: "fulfilled",
          actualMicros: 6,
          evidence: "receipt",
        }),
      };
      await b().configure({
        ...scope,
        period: "hour",
        maxMicros: 100,
        maxRequests: 10,
      });
      let sent = 0;
      await withSpendRun(host, async () => {
        const results = await Promise.allSettled(
          Array.from({ length: 6 }, () =>
            spendCall(
              { kind: "text", route: "trusted", input: null },
              async () => ++sent,
            ),
          ),
        );
        expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      });
      expect(sent).toBe(1);
      expect((await b().inspect(host)).micros).toBe(6n);
      await expect(withSpendRun(host, async () => ++sent)).rejects.toThrow(
        "denied",
      );
      const w = () => createPostgresCreditWork(client, n);
      const ledger = createCreditAccountLedger(
        createPostgresCreditAccountStore(client, n),
      );
      await ledger.initialize("user", {
        periodId: "2026-01-01T00:00:00.000Z",
        periodEnd: null,
        periodAllowance: 0,
        periodRemaining: 0,
        purchasedRemaining: 10,
        promotionalRemaining: 0,
        reserved: 0,
        consumed: 0,
        debt: 0,
      });
      const jobs = ["a", "b"];
      const claims = await Promise.all(
        [...jobs, ...jobs].map((id) => w().begin("user", id, "q", 5)),
      );
      expect(claims.filter((c) => c.fresh)).toHaveLength(2);
      const results = await Promise.allSettled(
        jobs.map((id) => w().record("user", id, "same", 3, "provider")),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await Promise.all(jobs.map((id) => w().finish("user", id, "ok")));
      expect((await ledger.balance("user"))?.purchasedRemaining).toBe(7);
      expect(
        await createCreditReconciliation(client, n).reconcile("user"),
      ).toEqual({ status: "matched", checked: 4 });
      await sql.unsafe(
        `DROP INDEX ${n}.credit_event_account;INSERT INTO ${n}.work_usage(account_id,work_id,event_id,credits,charged,reference) SELECT account_id,CASE WHEN work_id='a' THEN 'b' ELSE 'a' END,event_id,credits,charged,reference FROM ${n}.work_usage`,
      );
      await expect(
        Promise.resolve(sql.unsafe(creditWorkPostgresSchemaSql(n))),
      ).rejects.toThrow();
      expect((await sql.unsafe(`SELECT * FROM ${n}.work_usage`)).length).toBe(
        2,
      );
    } finally {
      await sql.unsafe("DROP SCHEMA IF EXISTS " + n + "_runs CASCADE");
      await sql.unsafe("DROP SCHEMA IF EXISTS " + n + " CASCADE");
      await sql.end();
    }
  },
  20000,
);
