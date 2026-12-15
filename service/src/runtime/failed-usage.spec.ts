/** @package @atlas/service @layer Domain @category test @author AI-Generated @date 2026-12-13 */
import { describe, expect, it } from "vitest";
import { completeFailureUsage, failureUsageSource } from "./failed-usage";
describe("failed supplier usage", () => {
  it("requires measured core counts and preserves partial/absent distinctions", () => {
    expect(failureUsageSource(undefined)).toBe("absent");
    expect(failureUsageSource({})).toBe("absent");
    expect(failureUsageSource({ promptTokens: 7 })).toBe("partial");
    expect(completeFailureUsage({ promptTokens: 7 })).toBeUndefined();
    expect(failureUsageSource({ promptTokens: 7, completionTokens: 2, totalTokens: 9 })).toBe("reported");
  });
  it("refuses contradictory, negative and unsafe counts without inventing zero", () => {
    const good = { promptTokens: 7, completionTokens: 2, totalTokens: 9 };
    for (const change of [{ totalTokens: 8 }, { completionTokens: -1 }, { promptTokens: NaN },
      { cachedInputTokens: 8 }, { cachedInputTokens: 5, cacheWriteInputTokens: 3 },
      { reasoningTokens: 3 }, { cacheWrite1hInputTokens: 1 }, { totalTokens: Number.MAX_SAFE_INTEGER + 1 }]) {
      expect(completeFailureUsage({ ...good, ...change })).toBeUndefined();
    }
    expect(completeFailureUsage({ ...good, cachedInputTokens: 2, cacheWriteInputTokens: 1 })).toEqual({ ...good, cachedInputTokens: 2, cacheWriteInputTokens: 1 });
  });
});
