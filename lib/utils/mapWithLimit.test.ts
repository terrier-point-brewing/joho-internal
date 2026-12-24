import { describe, it, expect } from "vitest";
import { mapWithLimit } from "./mapWithLimit";

describe("mapWithLimit", () => {
  it("keeps input order and never runs more than the limit", async () => {
    let running = 0;
    let most = 0;
    const out = await mapWithLimit([5, 1, 4, 2, 3], 2, async (n) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(most).toBe(2);
  });

  it("handles an empty list", async () => {
    expect(await mapWithLimit([], 3, async () => 1)).toEqual([]);
  });
});
