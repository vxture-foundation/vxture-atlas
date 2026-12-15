/**
 * Classify failed usage without replacing unknown dimensions with zero.
 * @package @atlas/service
 * @layer Domain
 * @category metering
 * @author AI-Generated
 * @date 2026-12-13
 */
import type { TokenUsage } from "../types/runtime.types";
import type { UpstreamUsageSnapshot } from "../providers/upstream-failure";

function count(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/** Complete measured core counts are required by the existing token-report contract. */
export function completeFailureUsage(usage: UpstreamUsageSnapshot | undefined): TokenUsage | undefined {
  if (!usage) return undefined;
  const { promptTokens, completionTokens, totalTokens, cachedInputTokens,
    cacheWriteInputTokens, cacheWrite1hInputTokens, reasoningTokens } = usage;
  if (!count(promptTokens) || !count(completionTokens) || !count(totalTokens) ||
    promptTokens + completionTokens !== totalTokens) return undefined;
  for (const value of [cachedInputTokens, cacheWriteInputTokens, cacheWrite1hInputTokens, reasoningTokens]) {
    if (value !== undefined && !count(value)) return undefined;
  }
  if ((cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0) > promptTokens ||
    (reasoningTokens ?? 0) > completionTokens ||
    cacheWrite1hInputTokens !== undefined && (cacheWriteInputTokens === undefined || cacheWrite1hInputTokens > cacheWriteInputTokens)) return undefined;
  return { ...usage, promptTokens, completionTokens, totalTokens };
}

export function failureUsageSource(usage: UpstreamUsageSnapshot | undefined): "absent" | "partial" | "reported" {
  if (!usage || Object.keys(usage).length === 0) return "absent";
  return completeFailureUsage(usage) ? "reported" : "partial";
}
