import { describe, expect, it } from "vitest";
import { rampImportItems, type RampImportRun } from "./rampImport";

const run = (day: string, status: "success" | "error", bankFeedError: string | null = null): RampImportRun =>
  ({ started_at: `${day}T06:30:00Z`, status, detail: status === "success" ? { bankFeedError } : null });

describe("rampImportItems", () => {
  it("says nothing when the last run brought everything in", () => {
    expect(rampImportItems([])).toEqual([]);
    expect(rampImportItems([run("2026-12-23", "success"), run("2026-12-22", "error")])).toEqual([]);
    expect(rampImportItems([{ ...run("2026-12-23", "success"), detail: {} }])).toEqual([]);
  });

  it("dates a failing import from the last one that worked", () => {
    const [item] = rampImportItems([run("2026-12-25", "error"), run("2026-12-24", "error"), run("2026-12-23", "success")]);
    expect(item).toMatchObject({ key: "ramp-import-failed", severity: "danger", when: "2026-12-23" });
  });

  it("dates a missing bank feed from when it went missing, failed runs included", () => {
    const [item] = rampImportItems([run("2026-12-26", "success", "no"), run("2026-12-25", "error"), run("2026-12-23", "success")]);
    expect(item).toMatchObject({ key: "ramp-bank-feed", when: "2026-12-25" });
    expect(rampImportItems([run("2026-12-26", "success", "no")])[0].when).toBe("2026-12-26");
  });
});
