/**
 * Provider balances — read each upstream vendor's OWN reported balance / quota /
 * spend from their billing-or-usage API, normalized to one shape. The inverse of
 * `computeInvoice`: that prices YOUR usage into an invoice; this reads what the
 * vendors you pay say you have left (or have spent). Useful for an ops dashboard
 * that reconciles your own metering against vendor truth.
 *
 * These are free reporting endpoints — they run no model and incur no per-call
 * charge (just rate limits). Pure + dependency-free: pass credentials in, get
 * snapshots out. One provider failing never affects the others.
 *
 * Coverage by what each vendor exposes:
 *   - balance ($ left):   Twilio, Deepgram
 *   - quota (units left):  ElevenLabs (chars), Apollo (paid lead credits), Brave (queries)
 *   - cost ($ spent):      Anthropic, OpenAI — no balance API exists, only spend
 *
 * Brave has no API at all; the host app captures rate-limit headers off its own
 * search calls and passes the latest snapshot in (`config.brave`).
 */

import { recordProviderReading } from "./healthLog";

const FETCH_TIMEOUT_MS = 6000;
// The LLM providers' org cost-report endpoints are slow (OpenAI's regularly
// takes ~6s); give them a generous timeout since the result is cached.
const COST_FETCH_TIMEOUT_MS = 20_000;
const MS_PER_SECOND = 1000;
const MS_PER_DAY = 86_400_000;
const MILLION = 1_000_000;
const THOUSAND = 1000;
const COST_WINDOW_DAYS = 30;

export type ProviderBalanceKind = "balance" | "quota" | "cost" | "none";
export type ProviderBalanceStatus = "ok" | "unconfigured" | "error";

export type ProviderBalance = {
  /** HTTP status of a failed reporting request. Never includes vendor response text. */
  reportingHttpStatus?: number;
  /** Human summary line, e.g. "$42.10 left" or "1.2M / 2M chars". */
  detail: string;
  checkedAt: string;
  kind: ProviderBalanceKind;
  label: string;
  /** The vendor's spend/limit when known; null when not exposed. */
  limit: number | null;
  /** Caveat for the tile (e.g. "no balance API — Admin key needed"). */
  note: string | null;
  provider: string;
  /** Remaining balance/quota for kind balance|quota; null otherwise. */
  remaining: number | null;
  resetDate: string | null;
  status: ProviderBalanceStatus;
  /** Vendor plan/tier where exposed (ElevenLabs "pro", Twilio "Full"); else null. */
  tier: string | null;
  unit: string;
  used: number | null;
};

/** Rate-limit snapshot the host app captures off its own Brave search responses
 *  (Brave has no usage API). The 30-day-window header is `monthly*`. */
export type BraveUsageSnapshot = {
  capturedAt: string;
  monthlyLimit: number | null;
  monthlyRemaining: number | null;
  resetSeconds: number | null;
};

/**
 * Per-provider credentials. Include a provider's key to get its tile; omit it to
 * skip the provider entirely. A present-but-empty credential yields an
 * "unconfigured" tile (so a dashboard can show every provider it cares about and
 * label the ones missing a key).
 */
/** Host-metered embedding consumption. Plan caps and application budgets are
 * separate; paid usage can have no monthly cap while still being rate limited. */
export type EmbeddingUsageSnapshot = {
  capturedAt: string;
  /** True when the provider is currently refusing embeddings. */
  exhausted?: boolean;
  /** null means the configured plan has no monthly token cap. */
  monthlyTokenLimit: number | null;
  /** Optional host-owned spending guardrail, not a provider quota. */
  monthlyBudgetTokens?: number | null;
  tier?: string;
  resetDate?: string | null;
  tokensUsed: number;
};

export type ProviderBalanceConfig = {
  anthropic?: { adminKey: string };
  apollo?: { apiKey: string };
  brave?: BraveUsageSnapshot | null;
  /** Host-supplied embedding usage. Pinecone exposes no usage API to an
   *  ordinary key, so — like Brave — the app reports what it metered. */
  pinecone?: EmbeddingUsageSnapshot | null;
  deepgram?: { apiKey: string };
  elevenlabs?: { apiKey: string };
  openai?: { adminKey: string };
  twilio?: { accountSid: string; authToken: string };
};

const nowIso = () => new Date().toISOString();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const numberOf = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const usd = (amount: number) => `$${amount.toFixed(2)}`;

const compact = (value: number) => {
  if (value >= MILLION) return `${(value / MILLION).toFixed(1)}M`;
  if (value >= THOUSAND) return `${(value / THOUSAND).toFixed(0)}K`;

  return String(value);
};

const base = (provider: string, label: string) => {
  const result: ProviderBalance = {
    checkedAt: nowIso(),
    detail: "",
    kind: "none",
    label,
    limit: null,
    note: null,
    provider,
    remaining: null,
    resetDate: null,
    status: "error",
    tier: null,
    unit: "",
    used: null,
  };

  return result;
};

const unconfigured = (provider: string, label: string, note: string) => {
  const result: ProviderBalance = {
    ...base(provider, label),
    note,
    status: "unconfigured",
  };

  return result;
};

class ReportingHttpError extends Error {
  constructor(readonly status: number) {
    super(`Reporting HTTP ${status}`);
  }
}

const anthropicAccess =
  "Ask a Claude Console organization admin for a separate Admin API key with access to the organization cost report. A workspace key cannot read it.";

const errored = (provider: string, label: string, error: unknown) => {
  const status = error instanceof ReportingHttpError ? error.status : undefined;
  const denied = status === 401 || status === 403;
  const result: ProviderBalance = {
    ...base(provider, label),
    ...(status === undefined ? {} : { reportingHttpStatus: status }),
    detail: denied
      ? status === 401
        ? "Reporting key rejected (401)"
        : "Reporting access denied (403)"
      : "Provider report unavailable",
    note: denied
      ? provider === "anthropic"
        ? anthropicAccess
        : provider === "deepgram"
          ? "Check the reporting key and billing:read scope."
          : "Check the reporting credentials and permissions."
      : status
        ? `Reporting request returned HTTP ${status}. Retry later.`
        : "Could not retrieve a valid report. Retry later.",
  };

  return result;
};

const fetchJson = async (
  url: string,
  headers: Record<string, string>,
  opts: { method?: string; timeoutMs?: number } = {},
) => {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? FETCH_TIMEOUT_MS,
  );
  try {
    const response = await fetch(url, {
      headers,
      method: opts.method ?? "GET",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ReportingHttpError(response.status);
    }
    const json: unknown = await response.json();

    return json;
  } finally {
    clearTimeout(timer);
  }
};

// --- Twilio: real account balance + plan type -----------------------------
const twilioBalance = async (creds: {
  accountSid: string;
  authToken: string;
}) => {
  if (!creds.accountSid || !creds.authToken) {
    return unconfigured("twilio", "Twilio", "Twilio credentials unset");
  }
  try {
    const auth = Buffer.from(`${creds.accountSid}:${creds.authToken}`).toString(
      "base64",
    );
    const headers: Record<string, string> = { Authorization: `Basic ${auth}` };
    const [data, account] = await Promise.all([
      fetchJson(
        `https://api.twilio.com/2010-04-01/Accounts/${creds.accountSid}/Balance.json`,
        headers,
      ),
      fetchJson(
        `https://api.twilio.com/2010-04-01/Accounts/${creds.accountSid}.json`,
        headers,
      ),
    ]);
    const balance = isRecord(data) ? numberOf(Number(data.balance)) : null;
    const currency =
      isRecord(data) && typeof data.currency === "string"
        ? data.currency
        : "USD";
    const accountType =
      isRecord(account) && typeof account.type === "string"
        ? account.type
        : null;
    if (balance === null) throw new Error("no balance field");
    const result: ProviderBalance = {
      ...base("twilio", "Twilio"),
      detail: `${currency} ${balance.toFixed(2)} left`,
      kind: "balance",
      remaining: balance,
      status: "ok",
      tier: accountType,
      unit: currency,
    };

    return result;
  } catch (error) {
    return errored("twilio", "Twilio", error);
  }
};

// --- Deepgram: real $ balance summed across projects ----------------------
const extractProjectIds = (projects: unknown) => {
  const list =
    isRecord(projects) && Array.isArray(projects.projects)
      ? projects.projects
      : [];

  return list
    .map((proj) =>
      isRecord(proj) && typeof proj.project_id === "string"
        ? proj.project_id
        : null,
    )
    .filter((id): id is string => id !== null);
};

const sumBalances = (balances: unknown) => {
  const rows =
    isRecord(balances) && Array.isArray(balances.balances)
      ? balances.balances
      : [];

  const amounts = rows
    .map((row) => (isRecord(row) ? numberOf(row.amount) : null))
    .filter((amount): amount is number => amount !== null);

  return amounts.length > 0
    ? amounts.reduce((total, amount) => total + amount, 0)
    : null;
};

const fetchDeepgramTotal = async (headers: Record<string, string>) => {
  const projects = await fetchJson(
    "https://api.deepgram.com/v1/projects",
    headers,
  );
  // "$0.00 left" must mean the money is gone, not that nothing was reported.
  let total: number | null = null;
  for (const projectId of extractProjectIds(projects)) {
    // eslint-disable-next-line no-await-in-loop -- a couple of projects at most
    const balances = await fetchJson(
      `https://api.deepgram.com/v1/projects/${projectId}/balances`,
      headers,
    );
    const sum = sumBalances(balances);
    if (sum !== null) total = (total ?? 0) + sum;
  }
  if (total === null) throw new Error("no balance reported for this key");

  return total;
};

const deepgramBalance = async (creds: { apiKey: string }) => {
  if (!creds.apiKey)
    return unconfigured("deepgram", "Deepgram", "API key unset");
  try {
    const total = await fetchDeepgramTotal({
      Authorization: `Token ${creds.apiKey}`,
    });
    const result: ProviderBalance = {
      ...base("deepgram", "Deepgram"),
      detail: `${usd(total)} left`,
      kind: "balance",
      remaining: total,
      status: "ok",
      unit: "USD",
    };

    return result;
  } catch (error) {
    return errored("deepgram", "Deepgram", error);
  }
};

// --- ElevenLabs: real character quota used / limit + tier -----------------
const elevenLabsBalance = async (creds: { apiKey: string }) => {
  if (!creds.apiKey)
    return unconfigured("elevenlabs", "ElevenLabs", "API key unset");
  try {
    const data = await fetchJson(
      "https://api.elevenlabs.io/v1/user/subscription",
      {
        "xi-api-key": creds.apiKey,
      },
    );
    const usedChars = isRecord(data) ? numberOf(data.character_count) : null;
    const limitChars = isRecord(data) ? numberOf(data.character_limit) : null;
    if (usedChars === null || limitChars === null) {
      throw new Error("no character fields");
    }
    const resetUnix = isRecord(data)
      ? numberOf(data.next_character_count_reset_unix)
      : null;
    const tier =
      isRecord(data) && typeof data.tier === "string" ? data.tier : null;
    const remaining = Math.max(0, limitChars - usedChars);
    const result: ProviderBalance = {
      ...base("elevenlabs", "ElevenLabs"),
      detail: `${compact(remaining)} / ${compact(limitChars)} chars left`,
      kind: "quota",
      limit: limitChars,
      remaining,
      resetDate: resetUnix
        ? new Date(resetUnix * MS_PER_SECOND).toISOString()
        : null,
      status: "ok",
      tier,
      unit: "characters",
      used: usedChars,
    };

    return result;
  } catch (error) {
    return errored("elevenlabs", "ElevenLabs", error);
  }
};

// --- Apollo: real per-endpoint API quota (master key required) ------------
const apolloEnrichmentQuota = (data: unknown) => {
  if (!isRecord(data)) return null;
  for (const [endpoint, value] of Object.entries(data)) {
    let identity: unknown;
    try {
      identity = JSON.parse(endpoint);
    } catch {
      continue;
    }
    if (
      !Array.isArray(identity) ||
      identity[0] !== "api/v1/people" ||
      identity[1] !== "match" ||
      !isRecord(value)
    )
      continue;
    for (const window of ["day", "hour", "minute"] as const) {
      const quota = value[window];
      if (!isRecord(quota)) continue;
      const limit = numberOf(quota.limit);
      const consumed = numberOf(quota.consumed);
      if (limit === null || consumed === null || limit <= 0 || consumed < 0)
        continue;
      return { consumed, limit, window };
    }
  }
  return null;
};

const apolloResult = (
  credits: unknown,
  quota: ReturnType<typeof apolloEnrichmentQuota>,
): ProviderBalance => {
  const stats =
    isRecord(credits) && isRecord(credits.credit_usage_stats)
      ? credits.credit_usage_stats
      : null;
  const lead = stats && isRecord(stats.lead_credit) ? stats.lead_credit : null;
  const remaining = lead ? numberOf(lead.left_over) : null;
  const limit = lead ? numberOf(lead.limit) : null;
  const used = lead ? numberOf(lead.consumed) : null;
  const cycle =
    isRecord(credits) && isRecord(credits.current_credit_cycle)
      ? credits.current_credit_cycle
      : null;
  const end =
    cycle && typeof cycle.end_date === "string"
      ? Date.parse(cycle.end_date)
      : Number.NaN;
  const resetDate = Number.isFinite(end) ? new Date(end).toISOString() : null;
  const capacity = quota
    ? `API rate limit: ${Math.max(0, quota.limit - quota.consumed)} / ${quota.limit} enrichment requests available this ${quota.window}. This is separate from paid credits.`
    : "API rate-limit allowance unavailable.";
  if (remaining === null || remaining < 0)
    return {
      ...base("apollo", "Apollo"),
      detail: "Paid lead-credit balance unavailable",
      note: `Check Apollo billing or grant the key access to credit usage stats. ${capacity}`,
      status: "error",
    };
  const exhausted = remaining === 0;
  const consumption =
    used !== null && used >= 0
      ? `${used.toLocaleString("en-US")}${limit !== null && limit >= 0 ? ` of ${limit.toLocaleString("en-US")}` : ""} lead credits used this cycle.`
      : "Used-credit total unavailable.";
  const reset = resetDate ? ` Cycle ends ${resetDate.slice(0, 10)}.` : "";
  return {
    ...base("apollo", "Apollo"),
    detail: `${remaining.toLocaleString("en-US")} lead credits remaining${exhausted ? " — enrichment blocked" : ""}`,
    kind: "quota",
    limit: limit !== null && limit >= 0 ? limit : null,
    note: `${consumption}${reset} ${exhausted ? "Replenish the connected Apollo account to resume enrichment. " : ""}${capacity}`,
    remaining,
    resetDate,
    status: exhausted ? "error" : "ok",
    unit: "lead credits",
    used: used !== null && used >= 0 ? used : null,
  };
};

const apolloBalance = async (creds: { apiKey: string }) => {
  if (!creds.apiKey) return unconfigured("apollo", "Apollo", "API key unset");
  const headers = {
    "Content-Type": "application/json",
    "X-Api-Key": creds.apiKey,
  };
  // Both are documented zero-credit reporting calls. Rate limits are not funds.
  const [credits, capacity] = await Promise.allSettled([
    fetchJson(
      "https://api.apollo.io/api/v1/usage_stats/credit_usage_stats",
      headers,
      { method: "POST" },
    ),
    fetchJson(
      "https://api.apollo.io/api/v1/usage_stats/api_usage_stats",
      headers,
      { method: "POST" },
    ),
  ]);
  return apolloResult(
    credits.status === "fulfilled" ? credits.value : null,
    capacity.status === "fulfilled"
      ? apolloEnrichmentQuota(capacity.value)
      : null,
  );
};

// --- Pinecone: no usage API for an ordinary key; same host-snapshot shape --
const compactTokens = (tokens: number) => {
  const MILLION = 1_000_000;
  const THOUSAND = 1000;
  if (tokens >= MILLION) return `${(tokens / MILLION).toFixed(1)}M`;

  return `${Math.round(tokens / THOUSAND)}k`;
};

const pineconeBalance = (snap: EmbeddingUsageSnapshot | null | undefined) => {
  if (!snap) {
    return unconfigured(
      "pinecone",
      "Pinecone embeddings",
      "No embedding usage reported yet — the host supplies this from its own metering.",
    );
  }
  const remaining =
    snap.monthlyTokenLimit === null
      ? null
      : Math.max(0, snap.monthlyTokenLimit - snap.tokensUsed);
  const consumption =
    snap.monthlyTokenLimit === null
      ? `${compactTokens(snap.tokensUsed)} tokens this month — no monthly token cap`
      : `${compactTokens(snap.tokensUsed)} / ${compactTokens(snap.monthlyTokenLimit)} tokens this month`;
  const budget =
    snap.monthlyBudgetTokens == null
      ? ""
      : ` Application budget: ${compactTokens(snap.monthlyBudgetTokens)} tokens/month; not a provider quota.`;
  const quota: ProviderBalance = {
    ...base("pinecone", "Pinecone embeddings"),
    checkedAt: snap.capturedAt,
    detail: snap.exhausted
      ? `${consumption}; embeddings currently refused`
      : consumption,
    kind: "quota",
    limit: snap.monthlyTokenLimit,
    note: `Host-metered usage and configured plan; not a live provider balance. Rate limits and billing restrictions may still apply.${budget}`,
    remaining,
    resetDate: snap.resetDate ?? null,
    status: snap.exhausted ? "error" : "ok",
    tier: snap.tier ?? null,
    unit: "tokens",
    used: snap.tokensUsed,
  };

  return quota;
};

// --- Brave: no API; read the snapshot the host captured off its own calls --
const braveBalance = (snap: BraveUsageSnapshot | null | undefined) => {
  if (!snap) {
    return unconfigured(
      "brave",
      "Brave Search",
      "No usage captured yet — appears after the next web search.",
    );
  }
  if (snap.monthlyLimit && snap.monthlyLimit > 0) {
    const remaining = snap.monthlyRemaining ?? 0;
    const quota: ProviderBalance = {
      ...base("brave", "Brave Search"),
      checkedAt: snap.capturedAt,
      detail: `${remaining} / ${snap.monthlyLimit} queries left this month`,
      kind: "quota",
      limit: snap.monthlyLimit,
      remaining,
      status: "ok",
      unit: "queries",
      used: snap.monthlyLimit - remaining,
    };

    return quota;
  }
  const metered: ProviderBalance = {
    ...base("brave", "Brave Search"),
    checkedAt: snap.capturedAt,
    detail: "Metered · pay-as-you-go",
    note: "No prepaid cap — billed per query; the host's spend cap is the ceiling.",
    status: "ok",
    tier: "metered",
  };

  return metered;
};

const costWindowStart = () => Date.now() - COST_WINDOW_DAYS * MS_PER_DAY;

// --- OpenAI: real spend (no balance API). Needs an sk-admin- Admin key. ----
const sumOpenAiCosts = (data: unknown) => {
  const buckets = isRecord(data) && Array.isArray(data.data) ? data.data : [];

  return buckets.reduce<number>((total, bucket) => {
    const results =
      isRecord(bucket) && Array.isArray(bucket.results) ? bucket.results : [];
    const bucketSum = results.reduce<number>((sub, row) => {
      const amount = isRecord(row) && isRecord(row.amount) ? row.amount : null;
      const value = amount ? Number(amount.value) : NaN;

      return sub + (Number.isFinite(value) ? value : 0);
    }, 0);

    return total + bucketSum;
  }, 0);
};

const openaiBalance = async (creds: { adminKey: string }) => {
  if (!creds.adminKey) {
    return unconfigured(
      "openai",
      "OpenAI",
      "No balance API. Provide an sk-admin- Admin key to show real spend.",
    );
  }
  try {
    const startTime = Math.floor(costWindowStart() / MS_PER_SECOND);
    const data = await fetchJson(
      `https://api.openai.com/v1/organization/costs?start_time=${startTime}&limit=${COST_WINDOW_DAYS + 1}`,
      { Authorization: `Bearer ${creds.adminKey}` },
      { timeoutMs: COST_FETCH_TIMEOUT_MS },
    );
    const result: ProviderBalance = {
      ...base("openai", "OpenAI"),
      detail: `${usd(sumOpenAiCosts(data))} spent (30d)`,
      kind: "cost",
      note: "No balance API — real provider-reported spend, not balance.",
      status: "ok",
    };

    return result;
  } catch (error) {
    return errored("openai", "OpenAI", error);
  }
};

// --- Anthropic: real spend (no balance API). Needs an sk-ant-admin key. ----
// Amounts are decimal strings in cents.
const sumAnthropicCosts = (data: unknown) => {
  const buckets = isRecord(data) && Array.isArray(data.data) ? data.data : [];

  return buckets.reduce<number>((total, bucket) => {
    const results =
      isRecord(bucket) && Array.isArray(bucket.results) ? bucket.results : [];
    const bucketSum = results.reduce<number>((sub, row) => {
      if (!isRecord(row)) return sub;
      const raw = row.amount ?? row.cost ?? row.value;
      const value = Number(isRecord(raw) ? (raw.value ?? raw.amount) : raw);

      return sub + (Number.isFinite(value) ? value : 0);
    }, 0);

    return total + bucketSum;
  }, 0);
};

// The report answers 7 days unless asked for more, 31 at most, and can split
// even that over pages.
const CENTS_PER_DOLLAR = 100;
const MAX_COST_PAGES = 40;
const fetchAnthropicCents = async (startedAt: string, adminKey: string) => {
  let cents = 0;
  let page: string | null = null;
  for (let read = 0; read < MAX_COST_PAGES; read += 1) {
    const url = new URL(
      "https://api.anthropic.com/v1/organizations/cost_report",
    );
    url.searchParams.set("starting_at", startedAt);
    url.searchParams.set("limit", String(COST_WINDOW_DAYS + 1));
    if (page !== null) url.searchParams.set("page", page);
    const data = await fetchJson(
      url.href,
      { "anthropic-version": "2023-06-01", "x-api-key": adminKey },
      { timeoutMs: COST_FETCH_TIMEOUT_MS },
    );
    if (
      !isRecord(data) ||
      !Array.isArray(data.data) ||
      (data.has_more === true && !data.next_page)
    ) {
      throw new Error("Incomplete cost report");
    }
    cents += sumAnthropicCosts(data);
    page =
      isRecord(data) &&
      data.has_more === true &&
      typeof data.next_page === "string"
        ? data.next_page
        : null;
    if (page === null) return cents;
  }
  throw new Error("the cost report has too many pages");
};

const anthropicBalance = async (creds: { adminKey: string }) => {
  if (!creds.adminKey) {
    return unconfigured("anthropic", "Anthropic", anthropicAccess);
  }
  try {
    const startedAt = new Date(costWindowStart()).toISOString();
    const cents = await fetchAnthropicCents(startedAt, creds.adminKey);
    const result: ProviderBalance = {
      ...base("anthropic", "Anthropic"),
      detail: `${usd(cents / CENTS_PER_DOLLAR)} spent (30d)`,
      kind: "cost",
      note: "No balance API — real provider-reported spend, not balance.",
      status: "ok",
    };

    return result;
  } catch (error) {
    return errored("anthropic", "Anthropic", error);
  }
};

/**
 * Read every configured provider's real balance/quota/spend in parallel. Only
 * providers present in `config` produce a tile. Each runs independently — one
 * failing returns an "error" tile, never rejects the whole call. Stateless: the
 * caller owns any caching (these are free reporting calls, ~1/min is plenty).
 */
export const readProviderBalances = async (
  config: ProviderBalanceConfig,
): Promise<ProviderBalance[]> => {
  const jobs: Array<Promise<ProviderBalance>> = [];
  if (config.twilio) jobs.push(twilioBalance(config.twilio));
  if (config.deepgram) jobs.push(deepgramBalance(config.deepgram));
  if (config.elevenlabs) jobs.push(elevenLabsBalance(config.elevenlabs));
  if (config.apollo) jobs.push(apolloBalance(config.apollo));
  if ("brave" in config) jobs.push(Promise.resolve(braveBalance(config.brave)));
  if ("pinecone" in config) {
    jobs.push(Promise.resolve(pineconeBalance(config.pinecone)));
  }
  if (config.anthropic) jobs.push(anthropicBalance(config.anthropic));
  if (config.openai) jobs.push(openaiBalance(config.openai));

  const balances = await Promise.all(jobs);
  for (const balance of balances) {
    if (balance.status === "unconfigured") continue;
    recordProviderReading(balance.provider, {
      kind: balance.kind,
      label: balance.label,
      limit: balance.limit,
      refused: balance.kind === "quota" && balance.status === "error",
      remaining: balance.remaining,
      status: balance.status,
      unit: balance.unit,
    });
  }

  return balances;
};
