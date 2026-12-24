import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSourceSharer } from "./sharedSources";
import { CAP } from "@/lib/auth/capabilities";
import type { AlertItem, AlertSource } from "./types";

const admin = {} as SupabaseClient;
const day = { today: "2026-12-24" };

function counted(load: () => Promise<AlertItem[]> = async () => []) {
  const spy = vi.fn(load);
  const source: AlertSource = { key: "s", label: "s", section: "finance", href: "/", requires: CAP.taxRead, load: spy };
  return { source, spy };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("createSourceSharer", () => {
  it("runs a source once for reads close together, and again once the answer is old", async () => {
    const share = createSourceSharer();
    const { source, spy } = counted();
    await Promise.all([share([source])[0].load(admin, day), share([source])[0].load(admin, day)]);
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_000);
    await share([source])[0].load(admin, day);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("never answers a read that follows a save with an earlier run, even one still going", async () => {
    const share = createSourceSharer();
    let finish!: (v: AlertItem[]) => void;
    const { source, spy } = counted();
    spy.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const before = share([source])[0].load(admin, day);
    const after = await share([source], { fresh: true })[0].load(admin, day);
    expect(after).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(2);
    finish([{ key: "old", title: "old", href: "/", severity: "info" }]);
    await before;
    // Whoever asks next gets the newer run, not the one that finished last.
    expect(await share([source])[0].load(admin, day)).toEqual([]);
  });

  it("does not share a failure or yesterday's list", async () => {
    const share = createSourceSharer();
    const { source, spy } = counted();
    spy.mockRejectedValueOnce(new Error("boom"));
    await expect(share([source])[0].load(admin, day)).rejects.toThrow("boom");
    await share([source])[0].load(admin, day);
    expect(spy).toHaveBeenCalledTimes(2);
    await share([source])[0].load(admin, { today: "2026-12-25" });
    expect(spy).toHaveBeenCalledTimes(3);
  });
});
