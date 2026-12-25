/** What the Ramp import's recent runs say needs a person. Pure; newest run first. */
import type { AlertItem } from "../types";

export interface RampImportRun {
  status:     "success" | "error";
  started_at: string;
  detail:     { bankFeedError?: string | null } | null;
}

export function rampImportItems(runs: RampImportRun[]): AlertItem[] {
  const latest = runs[0];
  if (!latest) return [];
  const href = "/finance/transactions/bank-ledger";

  if (latest.status === "error") {
    const good = runs.find((r) => r.status === "success")?.started_at.slice(0, 10) ?? null;
    return [{
      key: "ramp-import-failed",
      title: "The Ramp import is failing",
      detail: `Bills, card charges and bank lines here are ${good ? `as of ${good}` : "out of date"}. Go by Ramp until it runs again.`,
      href,
      severity: "danger",
      when: good,
    }];
  }

  if (!latest.detail?.bankFeedError) return [];
  // The oldest run in the unbroken streak: when bank lines stopped arriving.
  const ended = runs.findIndex((r) => r.status === "success" && !r.detail?.bankFeedError);
  const since = runs[(ended === -1 ? runs.length : ended) - 1].started_at.slice(0, 10);
  return [{
    key: "ramp-bank-feed",
    title: "Ramp bank transactions are not being imported",
    detail: "Bills and card charges are current. Check “Ramp bank feed” on the Bank Ledger before closing a month.",
    href,
    severity: "danger",
    when: since,
  }];
}
