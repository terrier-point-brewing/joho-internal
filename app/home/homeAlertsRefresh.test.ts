import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";

// Module state is one browser tab's; each test starts a new tab.
async function newTab() {
  vi.resetModules();
  const mod = await import("./homeAlertsRefresh");
  const invalidateQueries = vi.fn(async () => {});
  return { ...mod, qc: { invalidateQueries } as unknown as QueryClient, invalidateQueries };
}
const url = async (u: string) => u;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("home alerts refresh", () => {
  it("answers a run of saves with one re-read, once they stop", async () => {
    const { refreshHomeAlertsSoon, qc, invalidateQueries } = await newTab();
    refreshHomeAlertsSoon(qc);
    vi.advanceTimersByTime(1_500);
    refreshHomeAlertsSoon(qc);
    vi.advanceTimersByTime(1_500);
    expect(invalidateQueries).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
  });

  it("asks for a fresh list after a save, once, and again if that read failed", async () => {
    const { refreshHomeAlertsSoon, readHomeAlerts, qc } = await newTab();
    expect(await readHomeAlerts("/production", url)).toBe("/api/home/alerts");
    refreshHomeAlertsSoon(qc);
    await expect(readHomeAlerts("/production", async () => { throw new Error("down"); })).rejects.toThrow("down");
    expect(await readHomeAlerts("/production", url)).toBe("/api/home/alerts?fresh=1");
    expect(await readHomeAlerts("/production", url)).toBe("/api/home/alerts");
  });

  it("reads afresh on arriving at Home, and shares after that", async () => {
    const { readHomeAlerts } = await newTab();
    await readHomeAlerts("/production", url);
    expect(await readHomeAlerts("/home", url)).toBe("/api/home/alerts?fresh=1");
    expect(await readHomeAlerts("/home", url)).toBe("/api/home/alerts");
  });
});
