/**
 * `@absolutejs/billing/health` — billing's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createBillingHealthChecks() });
 *
 * Nothing to wire but `billing_payments`, which counts what you hand to
 * `recordPayment`. Quiet is never broken, and a customer without credits or
 * with a declined card never counts against the app.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  billingCounts,
  billingHealthEvents,
  billingWaitingSince,
  creditDecisions,
  providerReadings,
  spendingCap,
  unresolvedSince,
  type BillingFailureKind,
  type BillingHealthEvent,
  type BillingHealthSeries,
} from "./healthLog";

export {
  clearBillingHealthLog,
  recordPayment,
  type BillingHealthEvent,
} from "./healthLog";

export type BillingHealthCheckName =
  | "billing_credits"
  | "billing_paid_work"
  | "billing_checkout"
  | "billing_payments"
  | "billing_purchased_credits"
  | "billing_charges"
  | "billing_daily_totals"
  | "billing_pricing"
  | "billing_spending_cap"
  | "billing_provider_budget"
  | "billing_provider_estimates"
  | "billing_provider_balances"
  | "billing_absorbed_cost"
  | "billing_held_credits"
  | "billing_refusals"
  | "billing_checkout_links"
  | "billing_records"
  | "billing_approvals";

export type BillingHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. Purchases, payments
   *  and other rare things are counted over an hour. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Missing tables and refused database keys fail at once. */
  failAfter?: number;
  /** Share of attempts failing that warns. Default 0.01. */
  warnShare?: number;
  /** Share of provider cost customers' budgets didn't cover that warns. Default
   *  0.2. */
  warnAbsorbedShare?: number;
  /** Share of customers turned away for lack of credits that warns. Default
   *  0.5. */
  warnRefusedShare?: number;
  /** What counts as running low at a provider: dollars left on a balance
   *  (default 10) and the share left of an allowance (default 0.1). */
  lowBalance?: { amount?: number; share?: number };
  /** A step unanswered for this long warns. Default 1 min. */
  stuckAfterMs?: number;
  /** The `createPostgresCreditWork` store. With it, `billing_held_credits`
   *  reads the table, so it also sees work a crashed process left behind. */
  work?: {
    unresolved: (
      staleAfterMs?: number,
    ) => Promise<{ stale: number; uncertain: number }>;
  };
  /** Running work untouched for this long counts as left behind. Default a
   *  day. */
  staleWorkAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly BillingHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<BillingHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/billing";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PERCENT = 100;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_WARN_ABSORBED = 0.2;
const DEFAULT_WARN_REFUSED = 0.5;
const DEFAULT_LOW_AMOUNT = 10;
const DEFAULT_LOW_SHARE = 0.1;
/* Half of them failing is the app, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer customers, requests or credits say little about a share. */
const MANY_TO_JUDGE = 20;
/* A once-a-day reading still counts the next day. */
const READING_MS = DAY + HOUR;
/* The table is read at most this often, whatever the checker's interval. */
const WORK_READ_MS = 5 * MINUTE;

const REASONS: Partial<Record<BillingFailureKind, string>> = {
  busy: ": it is turning requests away",
  credentials: ": the app's key or password is refused",
  down: ": it can't be reached",
  "not-configured": ": its settings are wrong",
  "not-set-up": ": the database tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};
const LASTING = new Set<BillingHealthEvent["kind"]>([
  "credentials",
  "not-configured",
  "not-set-up",
]);

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly BillingHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const percent = (share: number) => Math.round(share * PERCENT * 10) / 10;

const within = (ms: number) =>
  ms === HOUR ? "in the last hour" : `in the last ${ms / MINUTE} min`;

const reason = (events: readonly BillingHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

/* Conflicts concern one customer or one call, so they never fail a check. */
const conflicts = (events: readonly BillingHealthEvent[]) =>
  events.every((event) => event.kind === "conflict");

export const createBillingHealthChecks = (
  options: BillingHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const rareMs = Math.max(windowMs, HOUR);
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const warnAbsorbed = options.warnAbsorbedShare ?? DEFAULT_WARN_ABSORBED;
  const warnRefused = options.warnRefusedShare ?? DEFAULT_WARN_REFUSED;
  const lowAmount = options.lowBalance?.amount ?? DEFAULT_LOW_AMOUNT;
  const lowShare = options.lowBalance?.share ?? DEFAULT_LOW_SHARE;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const staleWorkAfterMs = options.staleWorkAfterMs ?? DAY;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: BillingHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(await check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  type Words = {
    failed: string;
    working: string;
    /** Conflicts in a row that warn. Default twice `failAfter`. */
    conflictsWarnAfter?: number;
    span?: number;
  };
  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    list: readonly BillingHealthSeries[],
    {
      conflictsWarnAfter = failAfter * 2,
      failed,
      span = windowMs,
      working,
    }: Words,
  ) => {
    const since = now() - span;
    const steps = list.flatMap((series) => {
      const events = billingHealthEvents(series).filter(
        (event) => event.at >= since,
      );

      return [...new Set(events.map((event) => event.key))].map((key) => {
        const own = events.filter((event) => event.key === key);
        const counts = billingCounts(series, key, since);

        return {
          counts,
          failures: own.filter((event) => !event.ok),
          row: failuresInRow(own),
          share: counts.failed / Math.max(1, counts.failed + counts.ok),
        };
      });
    });
    const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
    const stuck = list
      .flatMap(billingWaitingSince)
      .filter((startedAt) => now() - startedAt >= stuckAfterMs).length;
    const total = steps.reduce((sum, step) => sum + step.counts.failed, 0);
    const observed = {
      failures: total,
      failuresInRow: worst[0]?.row.length ?? 0,
      stuck,
      successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
      windowMs: span,
    };
    const lasting = worst.find(({ row }) =>
      LASTING.has(row.at(-1)?.kind ?? "success"),
    );
    if (lasting)
      return verdict(
        "fail",
        `${failed}${reason(lasting.row.slice(-1))}`,
        observed,
      );
    const rowMessage = (row: readonly BillingHealthEvent[]) =>
      `${failed} ${plural(row.length, "time")} in a row${reason(row)}`;
    const down = worst.find(
      ({ row }) => row.length >= failAfter && !conflicts(row),
    );
    if (down) return verdict("fail", rowMessage(down.row), observed);
    const message = (step: (typeof steps)[number]) =>
      `${failed} ${plural(step.counts.failed, "time")} ${within(span)}${reason(step.failures)}`;
    const broken = steps.find(
      ({ counts, failures, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE &&
        share >= BROKEN_SHARE &&
        !conflicts(failures),
    );
    if (broken) return verdict("fail", message(broken), observed);
    const conflicting = steps.find(
      ({ failures, row }) =>
        (conflictsWarnAfter === 1 ? failures : row).length >=
        conflictsWarnAfter,
    );
    if (conflicting) return verdict("warn", message(conflicting), observed);
    const some = steps.find(
      ({ failures, share }) =>
        failures.length > 0 && !conflicts(failures) && share >= warnShare,
    );
    if (some) return verdict("warn", message(some), observed);
    if (stuck > 0)
      return verdict(
        "warn",
        `${failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", working, observed);
  };

  /* Ratios that only ever warn: they cost money or sales, nothing is down. */
  const judgeShare = (
    counts: { failed: number; ok: number },
    enough: number,
    limit: number,
    words: { failed: (share: number) => string; working: string },
  ) => {
    const total = counts.failed + counts.ok;
    const share = counts.failed / Math.max(1, total);
    const observed = {
      failed: counts.failed,
      failedPercent: percent(share),
      total,
    };

    return total >= enough && share >= limit
      ? verdict("warn", words.failed(percent(share)), observed)
      : verdict("pass", words.working, observed);
  };

  add(
    "billing_credits",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Credit balances can't be read or changed, so features that use credits may be refused.",
      title: "Credits",
    },
    () =>
      judge(["credits"], {
        failed: "Reading or changing credits failed",
        working: "Credits can be read and changed",
      }),
  );

  add(
    "billing_paid_work",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "Work paid for with credits can't be started or finished.",
      title: "Work paid for with credits",
    },
    () =>
      judge(["work"], {
        failed: "Starting or recording paid work failed",
        working: "Paid work can be started and recorded",
      }),
  );

  add(
    "billing_checkout",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "The page for buying credits doesn't open or can't show a price.",
      title: "Checkout",
    },
    () =>
      judge(["checkout", "catalog"], {
        failed: "Opening the checkout failed",
        working: "The checkout is working",
      }),
  );

  add(
    "billing_payments",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "Payments aren't going through, whatever card is used.",
      title: "Taking payments",
    },
    () =>
      judge(["payments"], {
        failed: "Taking a payment failed",
        span: rareMs,
        working: "Payments are going through",
      }),
  );

  add(
    "billing_purchased_credits",
    {
      audience: "public",
      impact: "degraded",
      summary:
        "Credits from purchases and renewals aren't being added to people's accounts.",
      title: "Adding purchased credits",
    },
    () =>
      judge(["grants"], {
        conflictsWarnAfter: 1,
        failed: "Adding or reversing paid credits failed",
        span: rareMs,
        working: "Purchases and renewals reach people's accounts",
      }),
  );

  add(
    "billing_charges",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "Usage isn't being charged, so it is given away or the feature that used it fails.",
      title: "Charging for usage",
    },
    () =>
      judge(["charges"], {
        failed: "Charging for usage failed",
        working: "Usage is being charged",
      }),
  );

  add(
    "billing_daily_totals",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Daily usage totals are falling behind. Charges are right; reports and spending caps that read the totals are not.",
      title: "Daily usage totals",
    },
    () =>
      judge(["rollup"], {
        failed: "Updating the daily totals failed",
        working: "Daily totals are up to date",
      }),
  );

  add(
    "billing_pricing",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Some usage has no valid amount, so it is left off invoices or charged wrongly.",
      title: "Pricing usage",
    },
    () =>
      judge(["pricing"], {
        conflictsWarnAfter: 1,
        failed: "Usage without a valid amount turned up",
        working: "All usage can be priced",
      }),
  );

  add(
    "billing_spending_cap",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "The app's spending cap is reached, or can't be read. While it can't be read nothing stops overspending.",
      title: "Spending cap",
    },
    () => {
      const reading = judge(["cap"], {
        failed: "Reading the amount spent failed, so the cap isn't holding",
        working: "Spending is under the cap",
      });
      const cap = spendingCap();
      if (reading.status !== "pass" || !cap || now() - cap.at > windowMs)
        return reading;

      return cap.reached
        ? verdict("warn", "The spending cap is reached", {
            ...reading.observed,
            reached: true,
          })
        : reading;
    },
  );

  add(
    "billing_provider_budget",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "The budget for paid provider requests is used up or can't be read, so features behind it stop.",
      title: "Budget for provider requests",
    },
    () => {
      const storage = judge(["provider-budget"], {
        failed: "Reading or updating the provider budget failed",
        working: "Provider requests fit the budget",
      });
      if (storage.status !== "pass") return storage;

      return judgeShare(
        billingCounts("provider-admission", "requests", now() - windowMs),
        ATTEMPTS_TO_JUDGE,
        BROKEN_SHARE,
        {
          failed: (share) =>
            `${share}% of provider requests were refused because the budget is used up`,
          working: "Provider requests fit the budget",
        },
      );
    },
  );

  add(
    "billing_provider_estimates",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Provider requests cost more than the amount set aside for them, so the budget can be overrun.",
      title: "Estimated provider cost",
    },
    () =>
      judgeShare(
        billingCounts("estimates", "requests", now() - HOUR),
        MANY_TO_JUDGE,
        0.1,
        {
          failed: (share) =>
            `${share}% of provider requests in the last hour cost more than was set aside`,
          working: "Provider requests cost what was set aside, or less",
        },
      ),
  );

  add(
    "billing_provider_balances",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "A provider the app pays is out of credit, running low, or its balance can't be read. Once it is empty, what depends on it stops.",
      title: "Balances at providers",
    },
    () => {
      const readings = providerReadings().filter(
        ({ at }) => now() - at <= READING_MS,
      );
      const names = (list: typeof readings) =>
        list.map(({ label }) => label).join(", ");
      // Spending has no "left"; a failed read says nothing about the balance.
      const left = readings.filter(({ kind }) => kind !== "cost");
      const empty = left.filter(
        ({ refused, remaining }) =>
          refused || (remaining !== null && remaining <= 0),
      );
      const low = left.filter(
        ({ kind, limit, remaining }) =>
          remaining !== null &&
          (kind === "balance"
            ? remaining < lowAmount
            : limit !== null && limit > 0 && remaining / limit < lowShare),
      );
      const unread = readings.filter(
        (reading) => !reading.refused && reading.failuresInRow >= failAfter,
      );
      const observed = {
        empty: empty.length,
        low: low.length - empty.filter((one) => low.includes(one)).length,
        read: readings.length,
        unread: unread.length,
      };
      if (empty.length > 0)
        return verdict("fail", `Nothing left at ${names(empty)}`, observed);
      if (low.length > 0)
        return verdict("warn", `Running low at ${names(low)}`, observed);
      if (unread.length > 0)
        return verdict(
          "warn",
          `The balance can't be read at ${names(unread)}`,
          observed,
        );

      return verdict("pass", "Providers have enough left", observed);
    },
  );

  add(
    "billing_absorbed_cost",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Paid work costs more than the budget customers agreed to, and the app pays the difference.",
      title: "Cost customers don't cover",
    },
    () =>
      judgeShare(
        billingCounts("absorbed", "credits", now() - HOUR),
        MANY_TO_JUDGE,
        warnAbsorbed,
        {
          failed: (share) =>
            `${share}% of credits used in the last hour went over customers' budgets and weren't charged`,
          working: "Customers' budgets cover the work",
        },
      ),
  );

  let lastRead: { at: number; result: CheckResult } | null = null;
  const heldCredits = async (store: NonNullable<typeof options.work>) => {
    const { stale, uncertain } = await store.unresolved(staleWorkAfterMs);
    const observed = { stale, uncertain };
    if (stale + uncertain === 0)
      return verdict(
        "pass",
        "No credits are held by unfinished work",
        observed,
      );

    return verdict(
      "warn",
      `${plural(stale + uncertain, "piece")} of paid work never finished, and people's credits stay held`,
      observed,
    );
  };
  add(
    "billing_held_credits",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Paid work ended without a known outcome. The customer's credits stay held until someone settles it.",
      title: "Credits held by unfinished work",
    },
    async () => {
      if (options.work) {
        if (lastRead && now() - lastRead.at < WORK_READ_MS)
          return lastRead.result;
        try {
          const result = await heldCredits(options.work);
          lastRead = { at: now(), result };

          return result;
        } catch {
          // The driver's text may name the database; `billing_paid_work`
          // already says what is wrong with it.
          return verdict("warn", "Unfinished paid work couldn't be counted");
        }
      }
      const unknown = unresolvedSince(now() - HOUR);

      return unknown > 0
        ? verdict(
            "warn",
            `${plural(unknown, "piece")} of paid work ended without a known outcome in the last hour, and people's credits stay held`,
            { uncertain: unknown },
          )
        : verdict("pass", "No paid work ended without a known outcome", {
            uncertain: 0,
          });
    },
  );

  add(
    "billing_refusals",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Many customers are out of credits at once. Often renewals stopped arriving, or a price is set too high.",
      title: "Customers without credits",
    },
    () => {
      const { customers, refused } = creditDecisions(now() - HOUR);

      return judgeShare(
        { failed: refused, ok: customers - refused },
        MANY_TO_JUDGE,
        warnRefused,
        {
          failed: (share) =>
            `${share}% of customers in the last hour didn't have the credits for what they asked`,
          working: "Most customers have the credits they need",
        },
      );
    },
  );

  add(
    "billing_checkout_links",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Most checkout links are already used or expired when people open them, so they can't buy.",
      title: "Checkout links",
    },
    () =>
      judgeShare(
        billingCounts("links", "opened", now() - HOUR),
        MANY_TO_JUDGE,
        BROKEN_SHARE,
        {
          failed: (share) =>
            `${share}% of checkout links opened in the last hour no longer worked`,
          working: "Checkout links open",
        },
      ),
  );

  add(
    "billing_records",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "A stored balance or checkout doesn't add up, and its customer is stuck until it is corrected.",
      title: "Stored billing records",
    },
    () =>
      judge(["records"], {
        conflictsWarnAfter: 1,
        failed: "A stored billing record was unusable",
        span: rareMs,
        working: "Stored records add up",
      }),
  );

  add(
    "billing_approvals",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Paid work is refused because the app lost its approval or mixed two up. People see a feature that won't start.",
      title: "Approvals for paid work",
    },
    () =>
      judge(["approvals"], {
        conflictsWarnAfter: failAfter,
        failed: "The approval for paid work was lost",
        working: "Paid work keeps its approval",
      }),
  );

  return checks;
};
