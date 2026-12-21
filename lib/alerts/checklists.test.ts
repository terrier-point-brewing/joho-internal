import { describe, expect, it } from "vitest";
import { CHECKLISTS, CHECKLIST_KEYS, claimedSources, stepStatus, type ChecklistStep } from "./checklists";
import { ALERT_SOURCES } from "./sources";
import type { AlertGroup, AlertItem } from "./types";
import { CAP } from "@/lib/auth/capabilities";

function group(key: string, items: Partial<AlertItem>[] = [], error?: string): AlertGroup {
  return {
    key,
    label: key,
    section: "finance",
    href: "/x",
    requires: CAP.taxRead,
    items: items.map((i, n) => ({ key: `${key}:${n}`, title: "t", href: "/x", severity: "info", ...i })),
    error,
  };
}

const step: ChecklistStep = { key: "s", title: "S", summary: "", sources: ["a", "b"] };

describe("checklists", () => {
  it("every step is checked from an alert source that exists", () => {
    const known = new Set(ALERT_SOURCES.map((s) => s.key));
    for (const key of CHECKLIST_KEYS) {
      for (const s of CHECKLISTS[key].steps) {
        expect(s.sources.length).toBeGreaterThan(0);
        for (const source of s.sources) expect(known, `${key}/${s.key} -> ${source}`).toContain(source);
      }
    }
  });

  it("a step is done only when every group it can see is empty", () => {
    expect(stepStatus(step, [group("a"), group("b")]).state).toBe("done");
    expect(stepStatus(step, [group("a", [{}]), group("b")])).toMatchObject({ state: "todo", count: 1 });
    expect(stepStatus(step, [group("a", [{}]), group("b", [{ severity: "danger" }])])).toMatchObject({ state: "urgent", count: 2 });
  });

  it("a step nobody could check is never shown as done", () => {
    expect(stepStatus(step, []).state).toBe("no_access");
    expect(stepStatus(step, [group("a", [], "boom"), group("b")]).state).toBe("error");
  });

  it("reports the groups a person could not see", () => {
    expect(stepStatus(step, [group("a")])).toMatchObject({ state: "done", hiddenSources: 1 });
  });

  it("collects the sources a set of checklists claims", () => {
    expect(claimedSources(["taproom_manager"])).toEqual(
      new Set(["payroll-hours", "square-open-shifts", "shipments-reconcile", "square-setup", "square-link-faults", "cash-deposit"]),
    );
    expect(claimedSources([])).toEqual(new Set());
  });
});
