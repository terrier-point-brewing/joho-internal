/**
 * When the alert list has to be read afresh, and when a shared answer will do.
 *
 * Reading it runs every alert source on the server, so a run of saves is
 * answered with one read after the last of them rather than one each. That read
 * asks for `fresh`, which skips the answer the server shares between people
 * (lib/alerts/sharedSources.ts): it may have been worked out before the save.
 */
import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";

/** How long saving has to stop for before the list is re-read. */
const QUIET_MS = 2_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let freshNeeded = false;
let lastReadPath: string | null = null;

/** Call after any save that may have finished somebody's to-do. */
export function refreshHomeAlertsSoon(qc: QueryClient): void {
  freshNeeded = true;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void qc.invalidateQueries({ queryKey: queryKeys.home.all() });
  }, QUIET_MS);
}

/** The URL for one read of the list. Arriving on Home always reads afresh. */
export async function readHomeAlerts<T>(pathname: string, read: (url: string) => Promise<T>): Promise<T> {
  const arrivedHome = pathname === "/home" && lastReadPath !== "/home";
  const fresh = freshNeeded || arrivedHome;
  freshNeeded = false;
  lastReadPath = pathname;
  try {
    return await read(fresh ? "/api/home/alerts?fresh=1" : "/api/home/alerts");
  } catch (err) {
    if (fresh) freshNeeded = true;
    throw err;
  }
}
