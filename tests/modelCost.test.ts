import { expect, test } from "bun:test";
import {
  markedUpMicros,
  maximumModelCostMicros,
  modelCostMicros,
  modelRatesFor,
  type ModelRates,
  type ModelUsage,
} from "../src/modelCost";

const RATES: ModelRates = {
  cacheReadInputMicrosPerMillion: 300_000,
  cacheWriteInputMicrosPerMillion: 3_750_000,
  imageInputMicrosPerMillion: null,
  inputMicrosPerMillion: 3_000_000,
  longContext: {
    cacheReadInputMicrosPerMillion: 600_000,
    cacheWriteInputMicrosPerMillion: 7_500_000,
    inputMicrosPerMillion: 6_000_000,
    outputMicrosPerMillion: 22_500_000,
    thresholdTokens: 200_000,
  },
  outputMicrosPerMillion: 15_000_000,
  perComputeSecondMicros: 1_400,
  perImageMicros: 40_000,
};

test("every kind of usage is priced, and the total rounds up once", () => {
  expect(
    modelCostMicros(
      {
        cacheReadInputTokens: 1_000,
        cacheWriteInputTokens: 100,
        computeMs: 2_500,
        imageInputTokens: 10,
        inputTokens: 1_000,
        outputImages: 2,
        outputTokens: 200,
      },
      RATES,
    ),
  ).toBe(300 + 375 + 3_500 + 30 + 3_000 + 80_000 + 3_000);
  // A third of a micro still costs one.
  expect(
    modelCostMicros(
      { inputTokens: 1, outputTokens: 0 },
      {
        ...RATES,
        inputMicrosPerMillion: 333_333,
      },
    ),
  ).toBe(1);
  expect(modelCostMicros({ inputTokens: 0, outputTokens: 0 }, RATES)).toBe(0);
});

test("the whole prompt decides long-context rates, cached tokens included", () => {
  const at = (cacheReadInputTokens: number): ModelUsage => ({
    cacheReadInputTokens,
    inputTokens: 1,
    outputTokens: 1,
  });
  expect(modelRatesFor(at(199_999), RATES)).toBe(RATES);
  expect(modelRatesFor(at(200_000), RATES).outputMicrosPerMillion).toBe(
    22_500_000,
  );
  expect(modelRatesFor(at(200_000), RATES).perImageMicros).toBe(40_000);
});

test("no split of the prompt costs more than the maximum", () => {
  for (let round = 0; round < 5_000; round += 1) {
    const inputTokens = Math.floor(Math.random() * 400_000);
    const maxOutputTokens = Math.floor(Math.random() * 64_000);
    const cacheWriteInputTokens = Math.floor(Math.random() * inputTokens);
    const cacheReadInputTokens = Math.floor(
      Math.random() * (inputTokens - cacheWriteInputTokens),
    );
    expect(
      modelCostMicros(
        {
          cacheReadInputTokens,
          cacheWriteInputTokens,
          inputTokens:
            inputTokens - cacheReadInputTokens - cacheWriteInputTokens,
          outputTokens: maxOutputTokens,
        },
        RATES,
      ),
    ).toBeLessThanOrEqual(
      maximumModelCostMicros({ inputTokens, maxOutputTokens }, RATES),
    );
  }
});

test("a markup is exact and rounds half up", () => {
  expect(markedUpMicros(1_000, 10_000)).toBe(2_000);
  expect(markedUpMicros(1, 5_000)).toBe(2);
  expect(markedUpMicros(1, 4_999)).toBe(1);
  expect(markedUpMicros(900_719_925_474, 7_500)).toBe(1_576_259_869_580);
});

test("bad usage is refused rather than priced", () => {
  for (const inputTokens of [-1, NaN, Infinity])
    expect(() =>
      modelCostMicros({ inputTokens, outputTokens: 0 }, RATES),
    ).toThrow();
  expect(() => markedUpMicros(1.5, 0)).toThrow();
  expect(() => markedUpMicros(1, -1)).toThrow();
});
