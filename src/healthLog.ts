// What the package saw while it ran, for the checks in
// `@absolutejs/billing/health`: credit accounts, paid work, purchases, charges,
// spending caps and provider balances.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No account IDs, amounts of one
// customer or error text are kept.

import type { CreditSql, CreditSqlClient } from "./prepaidPostgres";

export type BillingHealthSeries =
  /** Cost the customer's budget covered, against cost the app paid itself. */
  | "absorbed"
  | "approvals"
  | "cap"
  | "catalog"
  | "charges"
  | "checkout"
  | "credits"
  | "estimates"
  | "grants"
  | "links"
  | "payments"
  | "pricing"
  | "provider-admission"
  | "provider-budget"
  | "records"
  | "rollup"
  | "work";

/** A failure's meaning. The first three last until someone acts. */
export type BillingFailureKind =
  | "credentials"
  | "not-configured"
  | "not-set-up"
  | "busy"
  | "timeout"
  | "down"
  /** The records don't allow it: a conflict or a wrong value. It concerns one
   *  customer or one call, never the whole service. */
  | "conflict"
  | "error";

export type BillingHealthEvent = {
  at: number;
  /** The part, so each is judged by itself. Never an account. */
  key: string;
  kind: BillingFailureKind | "success";
  ok: boolean;
};

export type BillingHealthCounts = { failed: number; ok: number };

/** A provider's newest balance, as `readProviderBalances` saw it. */
export type ProviderReading = {
  at: number;
  failuresInRow: number;
  kind: "balance" | "cost" | "none" | "quota";
  label: string;
  limit: number | null;
  refused: boolean;
  remaining: number | null;
  status: "error" | "ok";
  unit: string;
};

type BillingHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, BillingHealthCounts>>;
  /** Accounts by a one-way number: the last time each was let through or
   *  turned away for lack of credits. */
  customers: Map<number, { at: number; refused: boolean }>;
  lastSuccess: Map<string, number>;
  providers: Map<string, ProviderReading>;
  series: Map<BillingHealthSeries, BillingHealthEvent[]>;
  /** When work ended without a known outcome. */
  unresolved: number[];
  /** The app's spending cap, the last time it was read. */
  cap: { at: number; reached: boolean } | null;
  waiting: Map<symbol, { series: BillingHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_CUSTOMERS = 2_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/billing/health-log");
const WATCHED = Symbol.for("@absolutejs/billing/watched");

const isLog = (value: unknown): value is BillingHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "customers") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: BillingHealthLog = {
    cap: null,
    counts: new Map(),
    customers: new Map(),
    lastSuccess: new Map(),
    providers: new Map(),
    series: new Map(),
    unresolved: [],
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (
  name: string,
  added: Partial<BillingHealthCounts>,
  when: number,
) => {
  const minutes = log.counts.get(name) ?? new Map();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: BillingHealthSeries, event: BillingHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordBillingSuccess = (
  series: BillingHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordBillingProblem = (
  series: BillingHealthSeries,
  key: string,
  kind: BillingFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

/** Count amounts rather than outcomes, such as credits charged and not. */
export const recordBillingAmounts = (
  series: BillingHealthSeries,
  key: string,
  amounts: BillingHealthCounts,
  when = Date.now(),
) => count(`${series}:${key}`, amounts, when);

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const textOf = (error: unknown) =>
  ["name", "code", "type", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");

/* One customer's doing: no credits, a declined card, a closed tab. */
const CUSTOMER =
  /insufficient_credits|insufficient credits|StripeCardError|card_error|card_declined|expired_card|incorrect_cvc|authentication_required|declined|AbortError/iu;

/** What a failure means, or null when it is one customer's own doing. Reads a
 *  PostgreSQL error's `code` (SQLSTATE), an HTTP status, or the text. */
export const billingFailureKind = (
  error: unknown,
): BillingFailureKind | null => {
  const text = textOf(error);
  if (CUSTOMER.test(text)) return null;
  const sqlState = String(read(error, "errno") ?? read(error, "code") ?? "");
  const state = /^[0-9A-Z]{5}$/u.test(sqlState) ? sqlState : "";
  if (["3F000", "42703", "42P01"].includes(state)) return "not-set-up";
  if (state.startsWith("28") || state === "42501") return "credentials";
  if (state === "57014" || state === "55P03") return "timeout";
  if (state.startsWith("53") || ["40001", "40P01"].includes(state))
    return "busy";
  if (state.startsWith("22") || state.startsWith("23")) return "conflict";
  if (state.startsWith("08") || state.startsWith("57P")) return "down";
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  if (status === 402) return null;
  if (
    status === 401 ||
    status === 403 ||
    /password authentication failed|permission denied|invalid api key|unauthori[sz]ed/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
  )
    return "busy";
  if (/relation .* does not exist|no such table/iu.test(text))
    return "not-set-up";
  if (/TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) || status === 408)
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
      text,
    )
  )
    return "down";

  return "error";
};

export const recordBillingFailure = (
  series: BillingHealthSeries,
  key: string,
  error: unknown,
) => {
  const kind = billingFailureKind(error);
  if (kind !== null) recordBillingProblem(series, key, kind);
};

/** Note that something started; call the result when it is over. */
export const startBillingWait = (series: BillingHealthSeries) => {
  const wait = Symbol(series);
  log.waiting.set(wait, { series, startedAt: Date.now() });

  return () => void log.waiting.delete(wait);
};

/** Run one step and record whether it worked. */
export const watchBilling = async <Value>(
  series: BillingHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
) => {
  const done = startBillingWait(series);
  try {
    const value = await run();
    recordBillingSuccess(series, key);

    return value;
  } catch (error) {
    recordBillingFailure(series, key, error);
    throw error;
  } finally {
    done();
  }
};

/* Errors that came from storage, so the code above it can tell them from the
 * rules it enforces itself. */
const storageErrors = new WeakSet<object>();
const fromStorage = (error: unknown) => {
  if (error instanceof Object) storageErrors.add(error);
};
export const isStorageError = (error: unknown) =>
  error instanceof Object && storageErrors.has(error);

/** Run a transaction and record one outcome for it. What the code inside throws
 *  by itself is a rule at work, not storage failing. `observe` wraps each call
 *  that reaches storage from the inside. */
export const watchTransaction = async <Value>(
  series: BillingHealthSeries,
  run: (inside: {
    observe: <Result>(call: () => Promise<Result>) => Promise<Result>;
    rules: <Result>(body: () => Promise<Result>) => Promise<Result>;
  }) => Promise<Value>,
) => {
  const done = startBillingWait(series);
  const seen: { broken: { error: unknown } | null; inside: boolean } = {
    broken: null,
    inside: false,
  };
  const observe = async <Result>(call: () => Promise<Result>) => {
    try {
      return await call();
    } catch (error) {
      fromStorage(error);
      seen.broken ??= { error };
      throw error;
    }
  };
  const rules = async <Result>(body: () => Promise<Result>) => {
    try {
      return await body();
    } catch (error) {
      seen.inside = true;
      throw error;
    }
  };
  try {
    const value = await run({ observe, rules });
    recordBillingSuccess(series, "storage");

    return value;
  } catch (error) {
    if (!seen.inside) fromStorage(error);
    const broken = seen.broken ?? (seen.inside ? null : { error });
    if (broken) recordBillingFailure(series, "storage", broken.error);
    else recordBillingSuccess(series, "storage");
    throw error;
  } finally {
    done();
  }
};

export const isWatched = (value: object) =>
  Reflect.get(value, WATCHED) === true;
export const markWatched = <Value extends object>(value: Value): Value =>
  Object.assign(value, { [WATCHED]: true });

/** A database client whose failures reach the checks, one outcome per call or
 *  transaction. A client inside another watched one is left as it is. */
export const watchSqlClient = (
  client: CreditSqlClient,
  series: BillingHealthSeries,
): CreditSqlClient => {
  if (isWatched(client)) return client;

  return markWatched<CreditSqlClient>({
    query: (query, parameters) =>
      watchTransaction(series, () => client.query(query, parameters)),
    transaction: (run) =>
      watchTransaction(series, ({ observe, rules }) =>
        client.transaction((sql) => {
          const inner = markWatched<CreditSql>({
            query: (query, parameters) =>
              observe(() => sql.query(query, parameters)),
          });

          return rules(() => run(inner));
        }),
      ),
  });
};

/* A one-way number, so no account ID is kept. */
const HASH_PRIME = 16_777_619;
const HASH_SEED = 2_166_136_261;
const anonymous = (value: string) => {
  let hash = HASH_SEED;
  for (let index = 0; index < value.length; index += 1)
    hash = Math.imul(hash ^ value.charCodeAt(index), HASH_PRIME);

  return hash >>> 0;
};

/** Whether one customer had the credits for what they asked. */
export const recordCreditDecision = (accountId: string, refused: boolean) => {
  const id = anonymous(accountId);
  log.customers.delete(id);
  log.customers.set(id, { at: Date.now(), refused });
  if (log.customers.size <= MAX_CUSTOMERS) return;
  const [oldest] = log.customers.keys();
  if (oldest !== undefined) log.customers.delete(oldest);
};

export const creditDecisions = (since: number) => {
  const recent = [...log.customers.values()].filter(({ at }) => at >= since);

  return {
    customers: recent.length,
    refused: recent.filter(({ refused }) => refused).length,
  };
};

export const recordSpendingCap = (reached: boolean) => {
  log.cap = { at: Date.now(), reached };
};
export const spendingCap = () => log.cap;

/** Work that ended without anyone knowing how. */
export const recordUnresolved = () => {
  const oldest = Date.now() - RETENTION_MS;
  log.unresolved = log.unresolved.filter((at) => at >= oldest);
  log.unresolved.push(Date.now());
};
export const unresolvedSince = (since: number) =>
  log.unresolved.filter((at) => at >= since).length;

export const recordProviderReading = (
  provider: string,
  reading: Omit<ProviderReading, "at" | "failuresInRow">,
) => {
  const before = log.providers.get(provider);
  log.providers.set(provider, {
    ...reading,
    at: Date.now(),
    failuresInRow:
      reading.status === "ok" ? 0 : (before?.failuresInRow ?? 0) + 1,
  });
};
export const providerReadings = () => [...log.providers.values()];

/** Record how taking a payment went: pass the error when it failed. A declined
 *  card is the customer's, and never counts. Only the app talks to its payment
 *  provider, so this is the one part that can't record itself. */
export const recordPayment = (provider: string, error?: unknown) => {
  if (error === undefined) recordBillingSuccess("payments", provider);
  else recordBillingFailure("payments", provider, error);
};

export const billingCounts = (
  series: BillingHealthSeries,
  key: string,
  since: number,
) => {
  const total: BillingHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};

export const billingWaitingSince = (series: BillingHealthSeries) =>
  [...log.waiting.values()]
    .filter((wait) => wait.series === series)
    .map((wait) => wait.startedAt);

export const billingHealthEvents = (series: BillingHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearBillingHealthLog = () => {
  log.cap = null;
  log.counts.clear();
  log.customers.clear();
  log.lastSuccess.clear();
  log.providers.clear();
  log.series.clear();
  log.unresolved = [];
  log.waiting.clear();
};
