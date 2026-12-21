import { describe, it, expect } from "vitest";
import { dedupeGlAccounts } from "./rampGlAccounts";
import type { RampGlAccountOption } from "@/lib/ramp";

function account(over: Partial<RampGlAccountOption> = {}): RampGlAccountOption {
  return {
    ramp_id: "r-1", external_id: "1150040086", code: "1250", name: "Work in Process",
    classification: "ASSET", is_active: true, field_ramp_id: "f-1", field_external_id: "QuickbooksCategory",
    ...over,
  };
}

describe("dedupeGlAccounts", () => {
  // One upsert statement naming the same key twice fails the whole batch.
  it("keeps one row per Ramp id, the last one seen", () => {
    const out = dedupeGlAccounts([account(), account({ ramp_id: "r-2" }), account({ name: "Renamed" })]);
    expect(out.map((a) => [a.ramp_id, a.name])).toEqual([["r-1", "Renamed"], ["r-2", "Work in Process"]]);
  });
});
