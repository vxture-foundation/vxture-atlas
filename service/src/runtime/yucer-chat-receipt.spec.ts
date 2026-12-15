/** @package @atlas/service @layer Domain @category test @author AI-Generated @date 2026-12-14 */
import { describe, expect, it } from "vitest";
import { tokenReceiptSettled } from "./yucer-chat-metering.service";
describe("C3 settlement evidence", () => {
  it("requires a raw receipt and a measured nonnegative whole deduction or an explicit skip", () => {
    const raw = { billed: true, tokenEventId: "raw" };
    expect(tokenReceiptSettled(raw)).toBe(false);
    expect(tokenReceiptSettled({ ...raw, creditsDeducted: 0 })).toBe(true);
    expect(tokenReceiptSettled({ ...raw, creditsDeducted: 1 })).toBe(false);
    expect(tokenReceiptSettled({ ...raw, creditsDeducted: 1, usageEventId: "commercial" })).toBe(true);
    for (const amount of [-1, NaN, Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(tokenReceiptSettled({ ...raw, creditsDeducted: amount, usageEventId: "commercial" })).toBe(false);
    }
    for (const creditSkipReason of ["no_rate", "failed_attempt", "pre_cutover"] as const) {
      expect(tokenReceiptSettled({ ...raw, creditSkipReason })).toBe(true);
      expect(tokenReceiptSettled({ ...raw, creditSkipReason, creditsDeducted: 0 })).toBe(true);
      expect(tokenReceiptSettled({ ...raw, creditSkipReason, creditsDeducted: 1 })).toBe(false);
    }
    expect(tokenReceiptSettled({ billed: true, creditsDeducted: 0 })).toBe(false);
    expect(tokenReceiptSettled({ ...raw, billed: false, creditsDeducted: 0 })).toBe(false);
  });
});
