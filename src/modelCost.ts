import { decimal, integer, quantity } from "./decimal";

/* What a model call costs, in whole micros, from the provider's own usage and
 * the host's rate card. Exact decimal arithmetic, rounded once and up: a cost
 * is never understated, and the cheapest call is never free. */

const TOKENS_PER_MILLION = 1_000_000n;
const MS_PER_SECOND = 1_000n;
const BASIS_POINTS = 10_000n;

export type ModelTokenRates = {
  cacheReadInputMicrosPerMillion: number;
  cacheWriteInputMicrosPerMillion: number;
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
};
export type ModelRates = ModelTokenRates & {
  /** An image model's image input. The text input rate when absent. */
  imageInputMicrosPerMillion?: number | null;
  /** A request whose whole prompt, cached or not, is longer than
   *  `thresholdTokens` is priced at these rates instead. */
  longContext?: (ModelTokenRates & { thresholdTokens: number }) | null;
  perComputeSecondMicros?: number;
  perImageMicros?: number;
};
/** One request's usage. Cached tokens are counted apart from `inputTokens`. */
export type ModelUsage = {
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  computeMs?: number;
  imageInputTokens?: number;
  inputTokens: number;
  outputImages?: number;
  outputTokens: number;
};

type Ratio = ReturnType<typeof decimal>;
const times = (amount: number, rate: number, per = 1n): Ratio => {
  const left = decimal(amount),
    right = decimal(rate);
  return { n: left.n * right.n, d: left.d * right.d * per };
};
const roundedUp = (parts: Ratio[]) => {
  const { n, d } = parts.reduce((total, part) => ({
    n: total.n * part.d + part.n * total.d,
    d: total.d * part.d,
  }));
  return integer(Number((n + d - 1n) / d));
};

/** The rates one request is priced at. */
export const modelRatesFor = (
  usage: ModelUsage,
  rates: ModelRates,
): ModelRates => {
  const long = rates.longContext;
  if (!long) return rates;
  const prompt =
    quantity(usage.inputTokens) +
    quantity(usage.cacheReadInputTokens ?? 0) +
    quantity(usage.cacheWriteInputTokens ?? 0);
  if (prompt <= long.thresholdTokens) return rates;
  const { thresholdTokens: _, ...tokenRates } = long;
  return { ...rates, ...tokenRates };
};

/** Price each request by itself: a sum of several can cross a long-context
 *  threshold none of them did. */
export const modelCostMicros = (usage: ModelUsage, rates: ModelRates) => {
  const priced = modelRatesFor(usage, rates);
  return roundedUp([
    times(usage.inputTokens, priced.inputMicrosPerMillion, TOKENS_PER_MILLION),
    times(
      usage.outputTokens,
      priced.outputMicrosPerMillion,
      TOKENS_PER_MILLION,
    ),
    times(
      usage.cacheReadInputTokens ?? 0,
      priced.cacheReadInputMicrosPerMillion,
      TOKENS_PER_MILLION,
    ),
    times(
      usage.cacheWriteInputTokens ?? 0,
      priced.cacheWriteInputMicrosPerMillion,
      TOKENS_PER_MILLION,
    ),
    times(
      usage.imageInputTokens ?? 0,
      priced.imageInputMicrosPerMillion ?? priced.inputMicrosPerMillion,
      TOKENS_PER_MILLION,
    ),
    times(usage.outputImages ?? 0, priced.perImageMicros ?? 0),
    times(
      usage.computeMs ?? 0,
      priced.perComputeSecondMicros ?? 0,
      MS_PER_SECOND,
    ),
  ]);
};

/** The most a request can cost before it is sent, when its prompt is at most
 *  `inputTokens` and the provider holds it to `maxOutputTokens`: every input
 *  token at the dearest input rate that could apply. The host must make both
 *  limits real; this only prices them. */
export const maximumModelCostMicros = (
  limits: { inputTokens: number; maxOutputTokens: number },
  rates: ModelRates,
) => {
  const dearest = (card: ModelTokenRates) =>
    modelCostMicros(
      {
        inputTokens: limits.inputTokens,
        outputTokens: limits.maxOutputTokens,
      },
      {
        cacheReadInputMicrosPerMillion: 0,
        cacheWriteInputMicrosPerMillion: 0,
        inputMicrosPerMillion: Math.max(
          card.inputMicrosPerMillion,
          card.cacheReadInputMicrosPerMillion,
          card.cacheWriteInputMicrosPerMillion,
        ),
        outputMicrosPerMillion: card.outputMicrosPerMillion,
      },
    );
  const long = rates.longContext;
  return long && limits.inputTokens > long.thresholdTokens
    ? Math.max(dearest(rates), dearest(long))
    : dearest(rates);
};

/** A cost with a markup in basis points (10,000 doubles it), rounded half up. */
export const markedUpMicros = (costMicros: number, markupBps: number) => {
  const amount =
    BigInt(integer(costMicros)) * (BASIS_POINTS + BigInt(integer(markupBps)));
  return integer(Number((amount + BASIS_POINTS / 2n) / BASIS_POINTS));
};
