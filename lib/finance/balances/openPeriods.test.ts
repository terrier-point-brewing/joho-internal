/** The pure rule is exercised in lib/alerts/sources/closeReadiness.test.ts, where it was written; this pins the re-export. */
import { describe, it, expect } from "vitest";
import { closedPeriodEnds, unclosedPeriodEnds } from "./openPeriods";
import { unclosedPeriodEnds as fromAlerts } from "@/lib/alerts/sources/closeReadiness";

describe("unclosedPeriodEnds", () => {
  it("is one definition, shared by the alert, the nightly job and the page", () => {
    expect(fromAlerts).toBe(unclosedPeriodEnds);
  });

  it("keeps an October nobody closed on the list in December", () => {
    const events = [{ period_end: "2026-09-30", action: "closed" as const, created_at: "2026-10-09T00:00:00Z" }];
    expect(unclosedPeriodEnds(events, "2026-12-03")).toEqual(["2026-10-31", "2026-11-30"]);
  });
});

describe("closedPeriodEnds", () => {
  const at = (period_end: string, action: "closed" | "reopened", created_at: string) => ({ period_end, action, created_at });

  it("lists a closed month however old it is", () => {
    const events = [
      at("2026-05-31", "closed", "2026-06-09T00:00:00Z"),
      at("2026-11-30", "closed", "2026-12-09T00:00:00Z"),
    ];
    expect(closedPeriodEnds(events, "2026-12-26")).toEqual(["2026-05-31", "2026-11-30"]);
  });

  it("goes by each month's latest event, so a reopened month is not listed", () => {
    const events = [
      at("2026-05-31", "closed", "2026-06-09T00:00:00Z"),
      at("2026-06-30", "closed", "2026-07-09T00:00:00Z"),
      at("2026-06-30", "reopened", "2026-12-26T01:46:00Z"),
    ];
    expect(closedPeriodEnds(events, "2026-12-26")).toEqual(["2026-05-31"]);
  });

  it("leaves out a month that has not ended", () => {
    expect(closedPeriodEnds([at("2026-12-31", "closed", "2026-12-20T00:00:00Z")], "2026-12-26")).toEqual([]);
  });
});
