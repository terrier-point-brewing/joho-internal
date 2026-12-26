import { describe, it, expect } from "vitest";
import { discountsByMonth, loadFeesByMonth, type GiftCardLoad } from "./giftCardCosts";

const load = (month: string, faceCents: number, paidCents = 0): GiftCardLoad => ({ month, faceCents, paidCents });

describe("discountsByMonth", () => {
  it("counts the whole face value of a card given away", () => {
    expect(discountsByMonth([load("2026-05", 1500), load("2026-05", 1500), load("2026-06", 2000)])).toEqual({
      "2026-05": 3000,
      "2026-06": 2000,
    });
  });

  it("counts only the discount on a card sold for part of its value", () => {
    expect(discountsByMonth([load("2026-07", 5000, 4000)])).toEqual({ "2026-07": 1000 });
  });

  it("records nothing for a card paid for in full", () => {
    expect(discountsByMonth([load("2026-07", 5000, 5000)])).toEqual({});
  });
});

describe("loadFeesByMonth", () => {
  it("charges 2.5% of the face value, whatever was paid for the card", () => {
    expect(loadFeesByMonth([load("2026-11", 4000, 0), load("2026-11", 4000, 4000)])).toEqual({ "2026-11": 200 });
  });

  it("rounds each card on its own, as Square does, matching the fees seen May to November 2026", () => {
    // Cumulative 76, 152, 202, 377, 377, 427, 527 at each month end.
    const loads = [
      load("2026-05", 1500), load("2026-05", 1500),
      load("2026-06", 1500), load("2026-06", 1500),
      load("2026-07", 2000),
      load("2026-08", 2000), load("2026-08", 5000),
      load("2026-10", 2000),
      load("2026-11", 4000),
    ];
    expect(loadFeesByMonth(loads)).toEqual({
      "2026-05": 76, "2026-06": 76, "2026-07": 50, "2026-08": 175, "2026-10": 50, "2026-11": 100,
    });
  });
});
