"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CAP } from "@/lib/auth/capabilities";
import { usePermissions } from "@/lib/hooks/useUserRole";

/**
 * Which scheduled job re-reads each outside system. Only systems the app has a
 * feed from belong here: Ramp is imported by a job that otherwise runs once a
 * night, so a bill approved in Ramp would stay on the checklist until morning.
 * Square is read live and QuickBooks and Gusto are not read at all, so there
 * is nothing to run for them — coming back just re-checks the list.
 */
const REREAD_JOB: Record<string, string> = {
  Ramp: "ramp-expenses-sync",
};

export interface ExternalReturn {
  /** Call when the person follows a step's link out to another system. */
  leftFor: (system: string) => void;
  /** The system being re-read right now, for the button to say so. */
  rereading: string | null;
}

/**
 * Closes the loop on work done in another system.
 *
 * A step sends its reader out to Ramp; this remembers that, and when they come
 * back to the tab it runs that system's import and then re-checks the list. So
 * the checklist a person returns to already reflects what they just did, and
 * nobody learns to press Refresh after every trip.
 *
 * Only for someone who may start the job by hand (the same gate the Refresh
 * buttons on the Finance tabs use); for anyone else the return is a plain
 * re-check, which the list does on focus anyway.
 */
export function useExternalReturn(recheck: () => void): ExternalReturn {
  const { can } = usePermissions();
  const mayRun = can(CAP.financeTransactionsManage);
  const pending = useRef<string | null>(null);
  // Latest callback without re-subscribing the listeners on every render.
  const recheckRef = useRef(recheck);
  useEffect(() => { recheckRef.current = recheck; }, [recheck]);
  const [rereading, setRereading] = useState<string | null>(null);

  const leftFor = useCallback((system: string) => {
    pending.current = system;
  }, []);

  useEffect(() => {
    async function onReturn() {
      if (document.visibilityState !== "visible") return;
      const system = pending.current;
      if (!system) return;
      pending.current = null;
      const job = REREAD_JOB[system];
      if (!job || !mayRun) return;
      setRereading(system);
      try {
        // A 409 means an import is already running; either way, re-check after.
        await fetch(`/api/cron/run/${job}`, { method: "POST" });
      } catch {
        // The nightly run will catch it; the list still re-checks below.
      } finally {
        setRereading(null);
        recheckRef.current();
      }
    }
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [mayRun]);

  return { leftFor, rereading };
}
