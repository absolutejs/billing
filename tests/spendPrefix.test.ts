import { expect, test } from "bun:test";
import postgres from "postgres";
import type { CreditSql, CreditSqlClient } from "../src/prepaidPostgres";
import { createProviderBudget } from "../src/providerBudget";
import {
  settleAbandonedSpendRuns,
  spendCall,
  spendSchemaSql,
  withSpendRun,
  type SpendPolicy,
} from "../src/spend";

const databaseUrl = process.env.BILLING_TEST_DATABASE_URL;
const tables = { prefix: "absolute_app_spend" };

const clientOf = (sql: postgres.Sql): CreditSqlClient => {
  const query =
    (connection: postgres.Sql | postgres.TransactionSql) =>
    async (statement: string, values: readonly unknown[]) => ({
      rows: [
        ...(await connection.unsafe<Record<string, unknown>[]>(
          statement,
          values as string[],
        )),
      ],
    });

  return {
    query: query(sql),
    transaction: async <T>(run: (sql: CreditSql) => Promise<T>) => {
      let result!: T;
      await sql.begin(async (tx) => {
        result = await run({ query: query(tx) });
      });
      return result;
    },
  };
};

test("schema names keep the tables they had", () => {
  expect(spendSchemaSql("mine")).toContain(
    "CREATE SCHEMA IF NOT EXISTS mine_runs;",
  );
  expect(spendSchemaSql("mine")).toContain("mine.attempts(");
  expect(spendSchemaSql()).toContain("spend_pending ON billing_spend.attempts");
  expect(spendSchemaSql(tables)).not.toContain("CREATE SCHEMA");
  expect(() => spendSchemaSql({ prefix: "a; drop" })).toThrow();
});

test.skipIf(!databaseUrl)(
  "a user who may not create schemas can hold a budget in its own",
  async () => {
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const role = `tenant_${id}`;
    const admin = postgres(databaseUrl!, { max: 1 });
    await admin.unsafe(
      `CREATE ROLE ${role} LOGIN PASSWORD 'test'; CREATE SCHEMA ${role} AUTHORIZATION ${role}; ALTER ROLE ${role} SET search_path TO ${role};`,
    );
    const url = new URL(databaseUrl!);
    url.username = role;
    url.password = "test";
    const sql = postgres(url.href, { max: 4, prepare: false });
    try {
      await expect(
        sql.unsafe(spendSchemaSql("needs_schema")).then(() => true),
      ).rejects.toThrow("permission denied");
      const client = clientOf(sql);
      await sql.unsafe(spendSchemaSql(tables));
      await sql.unsafe(spendSchemaSql(tables));
      const day = { period: "day", scope: "app" };
      const budget = createProviderBudget(client, tables);
      await budget.configure({ ...day, maxMicros: 10, maxRequests: 10 });
      const policy = (runId: string): SpendPolicy => ({
        ...day,
        approve: async () => ({
          enforced: true,
          maximumMicros: 6,
          requestDigest: "digest",
        }),
        authorizationId: runId,
        client,
        lookup: async (permit) => ({
          ...permit,
          actualMicros: 5,
          evidence: "receipt",
          outcome: "fulfilled",
        }),
        maxMicros: 10,
        maxRequests: 2,
        runId,
        schema: tables,
      });
      const ask = () =>
        spendCall({ input: null, kind: "text", route: "model" }, async () => 1);
      expect(await withSpendRun(policy("one"), ask)).toBe(1);
      expect((await budget.inspect(day)).micros).toBe(5n);
      // 5 spent and 6 more would pass 10.
      await expect(withSpendRun(policy("two"), ask)).rejects.toThrow("denied");
      expect(
        await settleAbandonedSpendRuns(
          client,
          { actor: "test", olderThanMs: 1 },
          tables,
        ),
      ).toBeDefined();
      const [place] = await sql`
        SELECT count(*)::int AS made, count(*) FILTER (WHERE schemaname = ${role})::int AS own
        FROM pg_tables WHERE tableowner = ${role}`;
      expect(place).toEqual({ made: 6, own: 6 });
    } finally {
      await sql.end();
      await admin.unsafe(
        `DROP SCHEMA IF EXISTS ${role} CASCADE; DROP ROLE ${role};`,
      );
      await admin.end();
    }
  },
);
