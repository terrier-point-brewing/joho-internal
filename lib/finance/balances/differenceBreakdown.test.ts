import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { assembleBreakdown, explainBalancingDifference, type CauseDetector } from "./differenceBreakdown";

const detector = (key: string, kind: "timing" | "permanent" = "timing") => ({
  key,
  label: key,
  kind,
  explanation: `${key} explained`,
});

describe("assembleBreakdown", () => {
  it("makes the causes and the unexplained remainder add back to the difference", () => {
    const out = assembleBreakdown("2026-07-31", 60350, [
      { detector: detector("a"), records: [{ id: "1", date: "2026-07-30", description: "x", cents: 34817 }] },
      { detector: detector("b", "permanent"), records: [{ id: "2", date: "2026-07-19", description: "y", cents: 24738 }] },
    ]);

    expect(out.explainedCents).toBe(59555);
    expect(out.unexplainedCents).toBe(795);
    expect(out.explainedCents + (out.unexplainedCents ?? 0)).toBe(60350);
  });

  it("puts the largest effect first, whichever way it points", () => {
    const out = assembleBreakdown("2026-10-31", -7248, [
      { detector: detector("small"), records: [{ id: "1", date: "2026-10-01", description: "", cents: 100 }] },
      { detector: detector("large"), records: [{ id: "2", date: "2026-10-02", description: "", cents: -5000 }] },
    ]);
    expect(out.causes.map((c) => c.key)).toEqual(["large", "small"]);
  });

  it("leaves out a cause that found nothing, so the list is only what is actually there", () => {
    const out = assembleBreakdown("2026-10-31", 0, [
      { detector: detector("empty"), records: [] },
      { detector: detector("zeroes"), records: [{ id: "1", date: "2026-10-01", description: "", cents: 0 }] },
    ]);
    expect(out.causes).toEqual([]);
    expect(out.unexplainedCents).toBe(0);
  });

  it("reports no remainder when the month has no difference to explain yet", () => {
    expect(assembleBreakdown("2026-12-31", null, []).unexplainedCents).toBeNull();
  });

  it("can explain more than the difference, and says so as a negative remainder", () => {
    // Two causes that partly cancel elsewhere: the remainder is still honest.
    const out = assembleBreakdown("2026-08-31", 100, [
      { detector: detector("a"), records: [{ id: "1", date: "2026-08-01", description: "", cents: 400 }] },
    ]);
    expect(out.unexplainedCents).toBe(-300);
  });
});

describe("explainBalancingDifference", () => {
  const supabase = {} as SupabaseClient;

  it("keeps the other causes when one detector fails, and names the one that failed", async () => {
    const detectors: CauseDetector[] = [
      { ...detector("works"), detect: async () => [{ id: "1", date: "2026-07-01", description: "", cents: 250 }] },
      {
        ...detector("broken"),
        detect: async () => {
          throw new Error("canceling statement due to statement timeout");
        },
      },
    ];

    const out = await explainBalancingDifference(supabase, "2026-07-31", 250, detectors);

    expect(out.causes.map((c) => c.key)).toEqual(["works"]);
    expect(out.errors).toEqual(["broken: canceling statement due to statement timeout"]);
    expect(out.unexplainedCents).toBe(0);
  });

  it("passes each detector the month end it is asked about", async () => {
    const asked: string[] = [];
    await explainBalancingDifference(supabase, "2026-09-30", 0, [
      { ...detector("a"), detect: async (_s, periodEnd) => (asked.push(periodEnd), []) },
    ]);
    expect(asked).toEqual(["2026-09-30"]);
  });
});
