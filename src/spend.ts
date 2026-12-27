import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  budgetTables,
  createProviderBudget,
  providerBudgetPostgresSchemaSql,
  type BudgetTables,
  type ProviderRequest,
  type BudgetReview,
} from "./providerBudget";
import type { CreditSqlClient, CreditSql } from "./prepaidPostgres";

export type SpendAction = {
  kind:
    | "text"
    | "context"
    | "tool"
    | "image"
    | "video"
    | "embedding"
    | "voice"
    | "rerank"
    | "extraction"
    | "inference";
  route: string;
  input: unknown;
};
export type SpendAttempt = {
  runId: string;
  authorizationId: string;
  scope: string;
  period: string;
  id: string;
};
export type SpendPermit = SpendAttempt & {
  maximumMicros: number;
  requestDigest: string;
};
export type SpendEvidence = SpendPermit & {
  outcome: "fulfilled" | "rejected";
  actualMicros: number;
  evidence: string;
};
export type SpendPolicy = {
  client: CreditSqlClient;
  /** The schema of the tables, or `{ prefix }`: what `spendSchemaSql` was given. */
  schema?: BudgetTables;
  runId: string;
  authorizationId: string;
  scope: string;
  period: string;
  maxMicros: number;
  maxRequests: number;
  /** Trusted host verifies immutable approval and installs a single-use hard cap on the exact adapter dispatch. */
  approve: (
    action: SpendAction,
    attempt: SpendAttempt,
  ) => Promise<{
    maximumMicros: number;
    requestDigest: string;
    enforced: true;
  }>;
  /** Independent lookup. Only a verified rejection can authorize another automatic attempt.
   * Null says the provider will never report a final cost, as when a caller stops an answer
   * halfway. A lookup that could not be made must throw instead. */
  lookup: (attempt: SpendPermit) => Promise<SpendEvidence | null>;
  /** What a null lookup costs. "hold", the default, keeps the reservation for an operator.
   * "charge-maximum" settles it at the approved maximum: the budget may overstate what was
   * spent, never understate it, and nobody has to review a stopped answer. */
  withoutEvidence?: "hold" | "charge-maximum";
};
export class SpendBlocked extends Error {
  constructor(
    readonly code: "policy" | "closed" | "denied" | "review" | "charged",
    options?: ErrorOptions,
  ) {
    super("Billing spend blocked (" + code + ")", options);
    this.name = "SpendBlocked";
  }
}
const MAXIMUM_CHARGED = "maximum-charged:no-final-cost";
const atMaximum = (permit: SpendPermit): SpendEvidence => ({
  ...permit,
  outcome: "fulfilled",
  actualMicros: permit.maximumMicros,
  evidence: MAXIMUM_CHARGED,
});
const block = (code: SpendBlocked["code"]): never => {
  throw new SpendBlocked(code);
};
const valid = (v: string) =>
  typeof v === "string" && !!v.trim() && v.length <= 200;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
function named(tables: BudgetTables = "billing_spend") {
  const prefixed = typeof tables !== "string";
  const n = prefixed ? tables.prefix : tables;
  if (!/^[a-z][a-z0-9_]{0,44}$/.test(n)) throw Error("Invalid spend schema");
  const runs = n + "_runs";
  return {
    n: budgetTables(tables).start,
    pending: prefixed ? n + "_pending" : "spend_pending",
    runs: prefixed ? { prefix: runs } : runs,
    tables,
  };
}
/** The tables spend runs need. Give a schema's name, or `{ prefix }` to keep them
 * in the connection's own schema, for an app that may not create one. */
export function spendSchemaSql(tables?: BudgetTables) {
  const { n, pending, runs, tables: total } = named(tables);
  return (
    providerBudgetPostgresSchemaSql(total) +
    providerBudgetPostgresSchemaSql(runs) +
    `
 CREATE TABLE IF NOT EXISTS ${n}runs(
 run_id text PRIMARY KEY, authorization_id text UNIQUE NOT NULL, scope text NOT NULL,period text NOT NULL,
 status text NOT NULL CHECK(status IN ('active','closed','review','reviewed')),created_at timestamptz NOT NULL DEFAULT now(),review jsonb);
 CREATE TABLE IF NOT EXISTS ${n}attempts(
 id text PRIMARY KEY,run_id text NOT NULL REFERENCES ${n}runs,kind text NOT NULL,route text NOT NULL,permit jsonb NOT NULL,status text NOT NULL,evidence text,actual bigint,created_at timestamptz NOT NULL DEFAULT now());
 CREATE INDEX IF NOT EXISTS ${pending} ON ${n}attempts(run_id,status);`
  );
}
const port = (sql: CreditSql): CreditSqlClient => ({
  query: (q, v) => sql.query(q, v),
  transaction: (fn) => fn(sql),
});
function budgets(
  sql: CreditSql,
  where: BudgetTables | undefined,
  p: SpendPermit,
) {
  const { runs, tables } = named(where);
  const { id, requestDigest, maximumMicros, scope, period, runId } = p;
  const request: ProviderRequest = {
    id,
    requestDigest,
    maximumMicros,
    scope,
    period,
  };
  return [
    [createProviderBudget(port(sql), tables), request],
    [createProviderBudget(port(sql), runs), { ...request, scope: runId }],
  ] as const;
}
type Run = {
  closed: boolean;
  policy?: SpendPolicy;
  free?: (a: SpendAction) => boolean;
};
const context = new AsyncLocalStorage<Run>();
const attempt = new AsyncLocalStorage<SpendPermit>();
export function currentSpendPermit() {
  return attempt.getStore();
}
function active() {
  const r = context.getStore() ?? fixture;
  if (!r) throw new SpendBlocked("policy");
  if (r.closed) throw new SpendBlocked("closed");
  return r;
}
export function requireSpendRun() {
  active();
}
export function withZeroCostSpend<T>(
  policy: {
    kind: "local" | "synthetic";
    maxMicros: 0;
    allow: (action: SpendAction) => boolean;
  },
  fn: () => T,
): T {
  if (
    context.getStore() ||
    policy.maxMicros !== 0 ||
    !["local", "synthetic"].includes(policy.kind) ||
    typeof policy.allow !== "function"
  )
    return block("policy");
  return context.run({ closed: false, free: policy.allow }, fn);
}
export function bindSpend<A extends unknown[], T>(fn: (...args: A) => T) {
  const run = active();
  return (...args: A) =>
    context.run(run, () => {
      active();
      return fn(...args);
    });
}
export async function withSpendRun<T>(
  input: SpendPolicy,
  fn: () => Promise<T>,
): Promise<T> {
  const p = { ...input },
    { n, runs } = named(p.schema);
  if (
    context.getStore() ||
    ![p.scope, p.period, p.runId, p.authorizationId].every(valid) ||
    !positive(p.maxMicros) ||
    !positive(p.maxRequests) ||
    typeof p.approve !== "function" ||
    typeof p.lookup !== "function" ||
    ![undefined, "hold", "charge-maximum"].includes(p.withoutEvidence)
  )
    return block("policy");
  try {
    await p.client.transaction(async (sql) => {
      await sql.query(
        `INSERT INTO ${n}runs(run_id,authorization_id,scope,period,status) VALUES($1,$2,$3,$4,'active')`,
        [p.runId, p.authorizationId, p.scope, p.period],
      );
      await createProviderBudget(port(sql), runs).configure({
        scope: p.runId,
        period: p.period,
        maxMicros: p.maxMicros,
        maxRequests: p.maxRequests,
      });
    });
  } catch {
    return block("denied");
  }
  const run: Run = { policy: p, closed: false };
  try {
    return await context.run(run, fn);
  } finally {
    run.closed = true;
    const result = await p.client
      .transaction(async (sql) => {
        await sql.query(
          `SELECT run_id FROM ${n}runs WHERE run_id=$1 FOR UPDATE`,
          [p.runId],
        );
        return sql.query(
          `UPDATE ${n}runs SET status=CASE WHEN EXISTS(SELECT 1 FROM ${n}attempts WHERE run_id=$1 AND status='reserved') THEN 'review' ELSE 'closed' END WHERE run_id=$1 AND status='active' RETURNING status`,
          [p.runId],
        );
      })
      .catch(() => block("review"));
    if (result.rows[0]?.status !== "closed") block("review");
  }
}
async function reserve(run: Run, action: SpendAction) {
  const p = run.policy!;
  const n = named(p.schema).n;
  const identity = {
    scope: p.scope,
    period: p.period,
    runId: p.runId,
    authorizationId: p.authorizationId,
    id: randomUUID(),
  };
  const limit = await p
    .approve(action, Object.freeze(identity))
    .catch(() => block("denied"));
  if (
    limit?.enforced !== true ||
    !positive(limit.maximumMicros) ||
    !valid(limit.requestDigest) ||
    run.closed
  )
    return block("denied");
  const permit = Object.freeze({
    ...identity,
    maximumMicros: limit.maximumMicros,
    requestDigest: limit.requestDigest,
  });
  try {
    await p.client.transaction(async (sql) => {
      const row = (
        await sql.query(
          `SELECT status FROM ${n}runs WHERE run_id=$1 FOR UPDATE`,
          [p.runId],
        )
      ).rows[0];
      if (run.closed || row?.status !== "active") block("closed");
      for (const [b, r] of budgets(sql, p.schema, permit))
        if (!(await b.reserve(r))) block("denied");
      await sql.query(
        `INSERT INTO ${n}attempts(id,run_id,kind,route,permit,status) VALUES($1,$2,$3,$4,$5::text::jsonb,'reserved')`,
        [permit.id, p.runId, action.kind, action.route, JSON.stringify(permit)],
      );
    });
  } catch (error) {
    if (error instanceof SpendBlocked) throw error;
    run.closed = true;
    return block("review");
  }
  return permit;
}
function evidence(permit: SpendPermit, result: SpendEvidence) {
  if (
    !result ||
    Object.entries(permit).some(
      ([k, v]) => result[k as keyof SpendPermit] !== v,
    ) ||
    !valid(result.evidence) ||
    !["fulfilled", "rejected"].includes(result.outcome) ||
    !Number.isSafeInteger(result.actualMicros) ||
    result.actualMicros < 0 ||
    (result.outcome === "rejected" && result.actualMicros !== 0)
  )
    block("review");
  return result;
}
/** Settling a failed request can block the run. What failed first is kept as
 *  the block's cause, or a host would only ever see that it was charged. */
async function settleFailure(run: Run, permit: SpendPermit, error: unknown) {
  try {
    await settle(run, permit, true);
  } catch (blocked) {
    if (blocked instanceof SpendBlocked && blocked.cause === undefined)
      throw new SpendBlocked(blocked.code, { cause: error });
    throw blocked;
  }
}
async function settle(run: Run, permit: SpendPermit, failed: boolean) {
  const p = run.policy!,
    n = named(p.schema).n;
  let result: SpendEvidence | undefined;
  try {
    const found = await p.lookup(permit);
    if (found) result = evidence(permit, { ...found });
    else if (p.withoutEvidence === "charge-maximum") result = atMaximum(permit);
    if (!failed && result?.outcome === "rejected") result = undefined;
  } catch {
    result = undefined;
  }
  const stop = !result || result.actualMicros > permit.maximumMicros;
  if (stop) run.closed = true;
  try {
    await p.client.transaction(async (sql) => {
      const current = (
        await sql.query(
          `SELECT status FROM ${n}runs WHERE run_id=$1 FOR UPDATE`,
          [p.runId],
        )
      ).rows[0];
      if (!current || !["active", "review"].includes(String(current.status)))
        block("review");
      const row = await sql.query(
        `UPDATE ${n}attempts SET status=$2,actual=$3,evidence=$4 WHERE id=$1 AND status='reserved' RETURNING id`,
        [
          permit.id,
          result?.outcome ?? "unknown",
          result?.actualMicros ?? null,
          result?.evidence ?? null,
        ],
      );
      if (!row.rows.length) block("review");
      for (const [b, r] of budgets(sql, p.schema, permit))
        await b.settle(
          r,
          result?.outcome ?? "unknown",
          result?.actualMicros ?? null,
        );
      if (stop)
        await sql.query(`UPDATE ${n}runs SET status='review' WHERE run_id=$1`, [
          p.runId,
        ]);
    });
  } catch {
    run.closed = true;
    return block("review");
  }
  if (stop) return block("review");
  if (failed && result?.outcome !== "rejected") {
    run.closed = true;
    return block("charged");
  }
}
function free(run: Run, a: SpendAction) {
  if (!valid(a.route)) return block("policy");
  if (!run.free) return false;
  if (run.free(a) !== true) return block("denied");
  return true;
}
export async function spendCall<T>(
  a: SpendAction,
  fn: () => Promise<T>,
): Promise<T> {
  const r = active();
  if (free(r, a)) return fn();
  const p = await reserve(r, a);
  let result: T;
  try {
    if (r.closed) block("closed");
    result = await attempt.run(p, fn);
  } catch (error) {
    await settleFailure(r, p, error);
    throw error;
  }
  await settle(r, p, false);
  return result;
}
export async function* spendStream<T>(
  a: SpendAction,
  fn: () => AsyncIterable<T>,
  terminal: (item: T) => boolean,
): AsyncGenerator<T> {
  const r = active();
  if (free(r, a)) {
    yield* fn();
    return;
  }
  const p = await reserve(r, a);
  let iterator: AsyncIterator<T> | undefined,
    done = false,
    failure: { error: unknown } | undefined;
  try {
    if (r.closed) block("closed");
    iterator = attempt.run(p, () => fn()[Symbol.asyncIterator]());
    for (;;) {
      if (r.closed) block("closed");
      const item = await attempt.run(p, () => iterator!.next());
      if (item.done) throw new SpendBlocked("review");
      if (terminal(item.value)) {
        await attempt.run(p, async () => iterator?.return?.());
        done = true;
        await settle(r, p, false);
        yield item.value;
        return;
      }
      yield item.value;
    }
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    if (!done)
      try {
        await attempt.run(p, async () => iterator?.return?.());
      } finally {
        await (failure
          ? settleFailure(r, p, failure.error)
          : settle(r, p, true));
      }
  }
}
export function paidTool<I, O>(
  name: string,
  handler: (input: I) => O | Promise<O>,
) {
  return (input: I) =>
    spendCall({ kind: "tool", route: name, input }, async () => handler(input));
}

/** A session is one bounded gateway authorization across all sends and reconnects. */
export function spendSession<S extends { close: (...args: any[]) => any }>(
  action: SpendAction,
  open: () => S | Promise<S>,
): S | Promise<S> {
  const r = active();
  if (free(r, action)) return open();
  return (async () => {
    const p = await reserve(r, action);
    try {
      if (r.closed) block("closed");
      const session = await attempt.run(p, open);
      let closing: Promise<unknown> | undefined;
      const close = (...args: unknown[]) =>
        (closing ??= (async () => {
          let failed = true;
          try {
            const v = await attempt.run(p, () => session.close(...args));
            failed = false;
            return v;
          } finally {
            await settle(r, p, failed);
          }
        })());
      return new Proxy(session, {
        get(target, key) {
          if (key === "close") return close;
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (r.closed || closing) return block("closed");
            return context.run(r, () =>
              attempt.run(p, () => value.apply(target, args)),
            );
          };
        },
      });
    } catch (e) {
      await settleFailure(r, p, e);
      throw e;
    }
  })();
}

/** Fence crashed workers externally first. The original authorization is never reopened. */
export async function reviewSpendRun(
  client: CreditSqlClient,
  runId: string,
  review: BudgetReview,
  results: SpendEvidence[],
  schema?: BudgetTables,
) {
  const n = named(schema).n,
    proof = { ...review },
    evidenceRows = structuredClone(results);
  if (
    !valid(runId) ||
    ![proof.actor, proof.reason, proof.evidence].every(valid)
  )
    block("policy");
  await client.transaction(async (sql) => {
    const row = (
      await sql.query(
        `SELECT status FROM ${n}runs WHERE run_id=$1 FOR UPDATE`,
        [runId],
      )
    ).rows[0];
    if (!row || !["active", "review"].includes(String(row.status)))
      block("closed");
    const pending = await sql.query(
      `SELECT permit,status FROM ${n}attempts WHERE run_id=$1 AND status IN ('reserved','unknown') ORDER BY id`,
      [runId],
    );
    if (pending.rows.length !== evidenceRows.length) block("review");
    for (const item of pending.rows) {
      const permit = item.permit as SpendPermit;
      const result = evidence(
        permit,
        evidenceRows.find((x) => x.id === permit.id)!,
      );
      for (const [b, r] of budgets(sql, schema, permit)) {
        if (item.status === "reserved") await b.settle(r, "unknown", null);
        await b.resolve(r, result.outcome, result.actualMicros, proof);
      }
      await sql.query(
        `UPDATE ${n}attempts SET status=$2,actual=$3,evidence=$4 WHERE id=$1`,
        [permit.id, result.outcome, result.actualMicros, result.evidence],
      );
    }
    await sql.query(
      `UPDATE ${n}runs SET status='reviewed',review=$2::text::jsonb WHERE run_id=$1`,
      [runId, JSON.stringify({ ...proof, at: new Date().toISOString() })],
    );
  });
}

/** Settle runs whose worker is gone, each pending attempt at its approved maximum, so a crash
 * cannot hold a budget until someone notices. Choose an age no live run can reach: a worker
 * that is still going can no longer settle its run and must be treated as stopped. */
export async function settleAbandonedSpendRuns(
  client: CreditSqlClient,
  options: { actor: string; olderThanMs: number; limit?: number },
  schema?: BudgetTables,
) {
  const n = named(schema).n;
  const { actor, olderThanMs, limit = 100 } = options;
  if (!valid(actor) || !positive(olderThanMs) || !positive(limit))
    return block("policy");
  const { rows } = await client.query(
    `SELECT run_id FROM ${n}runs WHERE status IN ('active','review') AND created_at < now() - $1::bigint * interval '1 millisecond' ORDER BY created_at LIMIT $2::bigint`,
    [String(olderThanMs), String(limit)],
  );
  const settled: string[] = [];
  const failed: string[] = [];
  for (const row of rows) {
    const runId = String(row.run_id);
    const pending = await client.query(
      `SELECT permit FROM ${n}attempts WHERE run_id=$1 AND status IN ('reserved','unknown') ORDER BY id`,
      [runId],
    );
    try {
      await reviewSpendRun(
        client,
        runId,
        { actor, reason: "abandoned run", evidence: MAXIMUM_CHARGED },
        pending.rows.map((item) => atMaximum(item.permit as SpendPermit)),
        schema,
      );
      settled.push(runId);
    } catch {
      failed.push(runId);
    }
  }
  return { failed, settled };
}

let fixture: Run | undefined;
/** Dedicated synthetic fixtures only. Bun rejects hook registration outside its test runner. */
export async function installSyntheticSpendForTests(policy: {
  kind: "synthetic";
  maxMicros: 0;
  allow: (action: SpendAction) => boolean;
}) {
  if (policy.kind !== "synthetic" || fixture) block("policy");
  const runner = "bun:test";
  const { afterAll } = await import(runner);
  afterAll(async () => {
    fixture = undefined;
  });
  fixture = withZeroCostSpend(policy, () => active());
}
