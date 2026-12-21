import { describe, it, expect } from "vitest";
import { buildSuggester, normalizeForMatch, type CodedHistoryRow } from "./codingSuggestions";

const row = (merchant_name: string, chart_of_accounts_id: string, memo: string | null = null): CodedHistoryRow =>
  ({ merchant_name, memo, chart_of_accounts_id });

describe("normalizeForMatch", () => {
  it("ignores case, spacing and punctuation", () => {
    expect(normalizeForMatch("  Facebook  Ads* ")).toBe("facebook ads");
    expect(normalizeForMatch("CO2 - refill")).toBe("co2 refill");
    expect(normalizeForMatch(null)).toBe("");
  });
});

describe("buildSuggester", () => {
  it("is strong when a vendor has gone to one account three or more times", () => {
    const suggest = buildSuggester([row("Facebook Ads", "ads"), row("FACEBOOK ADS", "ads"), row("Facebook Ads", "ads")]);
    expect(suggest({ merchant_name: "facebook ads", memo: "boost" })).toEqual({
      chart_of_accounts_id: "ads", tier: "strong", reason: "facebook ads has been coded here all 3 times.",
    });
  });

  it("is only likely when the vendor has been seen once or twice", () => {
    const suggest = buildSuggester([row("Wyeast", "yeast"), row("Wyeast", "yeast")]);
    expect(suggest({ merchant_name: "Wyeast", memo: null })).toMatchObject({ chart_of_accounts_id: "yeast", tier: "likely" });
  });

  // Amazon goes to eight accounts. Its most common one was right a quarter of
  // the time, so a mixed vendor gets a guess from the memo or not at all.
  it("gives a mixed vendor nothing on the vendor alone", () => {
    const suggest = buildSuggester([row("Amazon", "supplies", "trash bags"), row("Amazon", "supplies", "gloves"), row("Amazon", "office", "printer ink")]);
    expect(suggest({ merchant_name: "Amazon", memo: "hose clamps" })).toBeNull();
    expect(suggest({ merchant_name: "Amazon", memo: null })).toBeNull();
  });

  it("uses the memo to tell a mixed vendor's purchases apart", () => {
    const suggest = buildSuggester([
      row("Amazon", "supplies", "Trash bags"), row("Amazon", "supplies", "trash bags"), row("Amazon", "office", "printer ink"),
    ]);
    expect(suggest({ merchant_name: "Amazon", memo: "TRASH BAGS" })).toMatchObject({ chart_of_accounts_id: "supplies", tier: "strong" });
    expect(suggest({ merchant_name: "Amazon", memo: "Printer ink" })).toMatchObject({ chart_of_accounts_id: "office", tier: "likely" });
  });

  it("gives nothing when the same vendor and memo have gone to two accounts", () => {
    const suggest = buildSuggester([row("Boortmalt", "malt", "freight"), row("Boortmalt", "freight", "freight")]);
    expect(suggest({ merchant_name: "Boortmalt", memo: "freight" })).toBeNull();
  });

  it("gives nothing for a vendor never seen, or a row with no vendor", () => {
    const suggest = buildSuggester([row("Square", "fees")]);
    expect(suggest({ merchant_name: "Somewhere New", memo: "x" })).toBeNull();
    expect(suggest({ merchant_name: null, memo: "x" })).toBeNull();
    expect(suggest({ merchant_name: "  ", memo: "x" })).toBeNull();
  });
});
