"use client";
/**
 * Ramp only serves bank transactions while an accounting system is connected to
 * it, and offers only the categories that system sends. This connects the app as
 * that system, sends the categories, and says what the feed holds.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import ConfirmDialog from "@/app/components/ui/ConfirmDialog";
import Popover from "@/app/components/ui/Popover";
import { CAP } from "@/lib/auth/capabilities";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { queryKeys } from "@/lib/query-keys";

const ENDPOINT = "/api/finance/ramp/accounting-connection";

interface FeedState {
  connection: "app" | "other" | "none";
  provider: string | null;
  feed: { ok: true; known: number; fresh: number; held: number } | { ok: false; error: string } | null;
  /** Only in the answer to connecting or sending. */
  accountsSent?: number;
}

export default function RampBankFeed() {
  const mayManage = usePermissions().can(CAP.financeTransactionsManage);
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState<"connect" | "disconnect" | null>(null);

  const { data, error } = useQuery({
    queryKey: queryKeys.finance.rampBankFeed(),
    queryFn: () => fetchJson<FeedState>(ENDPOINT),
    enabled: mayManage,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const change = useMutation({
    mutationFn: async (action: "connect" | "disconnect") => {
      const res = await fetch(ENDPOINT, { method: action === "connect" ? "POST" : "DELETE" });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error ?? "Ramp did not accept the change.");
      return body as FeedState;
    },
    onSuccess: (next) => qc.setQueryData(queryKeys.finance.rampBankFeed(), next),
    // The change may have gone through before the failure, so ask again.
    onError: () => qc.invalidateQueries({ queryKey: queryKeys.finance.rampBankFeed() }),
    onSettled: () => setConfirming(null),
  });

  if (!mayManage || (!data && !error)) return null;
  const label = error ? "Ramp bank feed: unknown"
    : data!.connection === "none" ? "Ramp bank feed: not connected"
    : data!.feed?.ok ? "Ramp bank feed" : "Ramp bank feed: not working";

  return (
    <>
      <Popover label={label}>
        <div className="space-y-2">
          {error && <p className="text-danger">{error.message}</p>}
          {change.error && <p className="text-danger">{change.error.message}</p>}
          {data?.connection === "none" && (
            <>
              <p>Ramp shares bank transactions only with a connected accounting system, and none is connected. Bills and card charges still import, but Ramp has no categories to offer on them.</p>
              <button type="button" className="btn-primary" onClick={() => setConfirming("connect")}>Connect this app</button>
            </>
          )}
          {data && data.connection !== "none" && (
            <>
              <p>Ramp is connected to {data.connection === "app" ? "this app" : data.provider}.</p>
              {data.feed?.ok ? (
                <p>
                  Last 45 days: {data.feed.known} already here, {data.feed.fresh} new.
                  {data.feed.fresh > 0 && " Press Refresh to import them."}
                  {data.feed.held > 0 && ` ${data.feed.held} look like copies of lines already here and will not be imported.`}
                </p>
              ) : <p className="text-danger">{data.feed?.error}</p>}
              {data.connection === "app" && (
                <>
                  <p>
                    {data.accountsSent !== undefined
                      ? `${data.accountsSent} categories sent to Ramp.`
                      : "Ramp's categories come from the chart of accounts here and update nightly."}
                  </p>
                  <div className="flex gap-2">
                    <button type="button" className="btn-primary" disabled={change.isPending} onClick={() => change.mutate("connect")}>
                      {change.isPending ? "Working…" : "Send categories to Ramp"}
                    </button>
                    <button type="button" className="btn-secondary" disabled={change.isPending} onClick={() => setConfirming("disconnect")}>Disconnect</button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </Popover>
      {confirming && (
        <ConfirmDialog
          title={confirming === "connect" ? "Connect this app to Ramp?" : "Disconnect this app from Ramp?"}
          message={confirming === "connect"
            ? "Ramp will show this app as its accounting system, and QuickBooks cannot be connected to Ramp while it is. No money moves, and you can disconnect later. New bank transactions will import from then on, and Ramp will offer the categories in the chart of accounts here."
            : "Bank transactions will stop importing from Ramp, and Ramp will have no categories to offer on bills."}
          confirmLabel={confirming === "connect" ? "Connect" : "Disconnect"}
          tone={confirming === "connect" ? "primary" : "danger"}
          busy={change.isPending}
          onConfirm={() => change.mutate(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </>
  );
}
