import {
  recordBillingProblem,
  recordBillingSuccess,
  watchSqlClient,
} from "./healthLog";
import type { CreditSql, CreditSqlClient } from "./prepaidPostgres";

type Scope = { scope: string; period: string };
export type ProviderPolicy = Scope & { maxRequests: number; maxMicros: number };
export type ProviderRequest = Scope & {
  id: string;
  requestDigest: string;
  maximumMicros: number;
};
export type BudgetReview = { actor: string; reason: string; evidence: string };
type Terminal = "fulfilled" | "rejected";
export type ProviderReservation = ProviderRequest & {
  status: "reserved" | Terminal | "unknown";
  actualMicros: number | null;
};
/** Where the tables live: a schema of their own, or, with a prefix, beside the
 * app's tables in whichever schema its connection uses. A prefix needs no right
 * to create schemas, which an app in a shared database does not have. */
export type BudgetTables = string | { prefix: string };
/** What a table's name starts with, and the SQL that must run before the first one. */
export const budgetTables = (tables: BudgetTables) => {
  if (typeof tables === "string") {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(tables))
      throw Error("Invalid provider schema");
    return {
      before: `CREATE SCHEMA IF NOT EXISTS ${tables};`,
      start: `${tables}.`,
    };
  }
  if (!/^[a-z][a-z0-9_]{0,49}$/.test(tables.prefix))
    throw Error("Invalid provider table prefix");
  return { before: "", start: `${tables.prefix}_` };
};
const text = (s: string) => {
  if (typeof s !== "string" || !s.trim() || s.length > 512 || s.includes("\0"))
    throw Error("Invalid provider identity or review");
  return s;
};
const amount = (v: number, min = 0) => {
  if (!Number.isSafeInteger(v) || v < min)
    throw Error("Invalid provider amount");
  return v;
};
const audit = (r: BudgetReview) =>
  JSON.stringify({
    actor: text(r.actor),
    reason: text(r.reason),
    evidence: text(r.evidence),
  });
export const providerBudgetPostgresSchemaSql = (
  tables: BudgetTables = "billing_provider",
) => {
  const { before, start: n } = budgetTables(tables);
  return `${before}
 CREATE TABLE IF NOT EXISTS ${n}policies(scope text, period text,max_requests bigint NOT NULL CHECK(max_requests>=0),max_micros bigint NOT NULL CHECK(max_micros>=0),PRIMARY KEY(scope,period));
 CREATE TABLE IF NOT EXISTS ${n}requests(scope text,period text,id text,digest text NOT NULL,maximum bigint NOT NULL CHECK(maximum>0),status text NOT NULL DEFAULT 'reserved',actual bigint,resolution jsonb,overrun_review jsonb,created_at timestamptz NOT NULL DEFAULT now(),settled_at timestamptz, reviewed_at timestamptz,
 PRIMARY KEY(scope,period,id),UNIQUE(scope,id),FOREIGN KEY(scope,period) REFERENCES ${n}policies,
 CHECK((status IN ('unknown','reserved') AND actual IS NULL) OR (actual IS NOT NULL AND ((status='fulfilled' AND actual>=0) OR (status='rejected' AND actual=0)))));`;
};
export function createProviderBudget(
  client: CreditSqlClient,
  tables: BudgetTables = "billing_provider",
) {
  const { start: n } = budgetTables(tables),
    db = watchSqlClient(client, "provider-budget");
  const locked = <T>(
    s: Scope,
    fn: (
      sql: CreditSql,
      args: string[],
      policy: Record<string, unknown>,
    ) => Promise<T>,
  ) => {
    // Touch the policy row so a stale repeatable-read snapshot aborts before admission.
    const args = [text(s.scope), text(s.period)];
    return db.transaction(async (sql) => {
      const policy = (
        await sql.query(
          `UPDATE ${n}policies SET max_requests=max_requests WHERE scope=$1 AND period=$2 RETURNING *`,
          args,
        )
      ).rows[0];
      if (!policy) throw Error("Missing provider policy");
      return fn(sql, args, policy);
    });
  };
  const request = (input: ProviderRequest) => ({
    scope: text(input.scope),
    period: text(input.period),
    id: text(input.id),
    requestDigest: text(input.requestDigest),
    maximumMicros: amount(input.maximumMicros, 1),
  });
  const find = async (sql: CreditSql, args: string[], r: ProviderRequest) => {
    const row = (
      await sql.query(
        `SELECT * FROM ${n}requests WHERE scope=$1 AND period=$2 AND id=$3`,
        [...args, r.id],
      )
    ).rows[0];
    if (
      row &&
      (row.digest !== r.requestDigest ||
        Number(row.maximum) !== r.maximumMicros)
    )
      throw Error("Provider request mismatch");
    return row;
  };
  const totals = async (sql: CreditSql, args: string[]) => {
    const row = (
      await sql.query(
        `SELECT count(*) AS requests,coalesce(sum(coalesce(actual,maximum)),0) AS micros,count(*) FILTER(WHERE actual>maximum AND overrun_review IS NULL) AS frozen,count(*) FILTER(WHERE status IN ('reserved','unknown')) AS pending FROM ${n}requests WHERE scope=$1 AND period=$2 AND status<>'rejected'`,
        args,
      )
    ).rows[0]!;
    return {
      requests: BigInt(String(row.requests)),
      micros: BigInt(String(row.micros)),
      pending: BigInt(String(row.pending)),
      frozen: BigInt(String(row.frozen)) > 0n,
    };
  };
  const complete = async (
    input: ProviderRequest,
    status: Terminal | "unknown",
    actual: number | null,
    review?: string,
  ) => {
    const r = request(input);
    if (
      !["fulfilled", "rejected", "unknown"].includes(status) ||
      (status === "unknown") !== (actual === null) ||
      (status === "rejected" && actual !== 0)
    )
      throw Error("Invalid provider outcome");
    if (actual !== null) amount(actual);
    return locked(r, async (sql, args) => {
      const row = await find(sql, args, r);
      if (!row) throw Error("Missing provider request");
      if (
        row.status === status &&
        (row.actual === null ? null : Number(row.actual)) === actual
      ) {
        if (
          review !==
          (row.resolution ? audit(row.resolution as BudgetReview) : undefined)
        )
          throw Error("Review mismatch");
        return false;
      }
      if (row.status !== (review ? "unknown" : "reserved"))
        throw Error("Provider outcome conflict or review required");
      await sql.query(
        `UPDATE ${n}requests SET status=$4,actual=$5,resolution=$6::text::jsonb,settled_at=now() WHERE scope=$1 AND period=$2 AND id=$3`,
        [...args, r.id, status, actual, review ?? null],
      );
      if (status === "fulfilled") {
        if (actual !== null && actual > r.maximumMicros)
          recordBillingProblem("estimates", "requests", "conflict");
        else recordBillingSuccess("estimates", "requests");
      }
      return true;
    });
  };
  return {
    async configure(input: ProviderPolicy) {
      const args = [
        text(input.scope),
        text(input.period),
        amount(input.maxRequests),
        amount(input.maxMicros),
      ];
      const { rows } = await db.query(
        `INSERT INTO ${n}policies AS p VALUES ($1,$2,$3,$4) ON CONFLICT(scope,period) DO UPDATE SET max_requests=p.max_requests WHERE p.max_requests=excluded.max_requests AND p.max_micros=excluded.max_micros RETURNING scope`,
        args,
      );
      if (!rows.length) throw Error("Provider policy mismatch");
    },
    inspect: (s: Scope) => locked(s, totals),
    async reserve(input: ProviderRequest) {
      const r = request(input);
      return locked(r, async (sql, args, policy) => {
        if (await find(sql, args, r)) return false;
        const t = await totals(sql, args);
        if (
          t.frozen ||
          t.requests >= BigInt(String(policy.max_requests)) ||
          t.micros + BigInt(r.maximumMicros) > BigInt(String(policy.max_micros))
        ) {
          recordBillingProblem("provider-admission", "requests", "conflict");
          return false;
        }
        await sql.query(
          `INSERT INTO ${n}requests(scope,period,id,digest,maximum) VALUES($1,$2,$3,$4,$5)`,
          [...args, r.id, r.requestDigest, r.maximumMicros],
        );
        recordBillingSuccess("provider-admission", "requests");
        return true;
      });
    },
    settle: (
      r: ProviderRequest,
      status: Terminal | "unknown",
      actual: number | null,
    ) => complete(r, status, actual),
    async resolve(
      r: ProviderRequest,
      status: Terminal,
      actual: number,
      review: BudgetReview,
    ) {
      if (status !== "fulfilled" && status !== "rejected")
        throw Error("Expected final outcome");
      return complete(r, status, actual, audit(review));
    },
    async acknowledgeOverrun(
      input: ProviderRequest,
      actual: number,
      review: BudgetReview,
    ) {
      const r = request(input),
        proof = audit(review);
      amount(actual);
      return locked(r, async (sql, args) => {
        const row = await find(sql, args, r);
        if (
          !row ||
          row.status !== "fulfilled" ||
          Number(row.actual) !== actual ||
          actual <= r.maximumMicros
        )
          throw Error("Overrun mismatch");
        if (row.overrun_review) {
          if (audit(row.overrun_review as BudgetReview) !== proof)
            throw Error("Review mismatch");
          return false;
        }
        await sql.query(
          `UPDATE ${n}requests SET overrun_review=$4::text::jsonb,reviewed_at=now() WHERE scope=$1 AND period=$2 AND id=$3`,
          [...args, r.id, proof],
        );
        return true;
      });
    },
  };
}
