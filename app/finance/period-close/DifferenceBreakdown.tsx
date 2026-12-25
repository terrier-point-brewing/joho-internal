"use client";

/**
 * "What is this made of?" under the balancing difference.
 *
 * Closed by default and fetched only when opened: the figure itself is what a
 * close turns on, and the breakdown is for the person who wants to know why.
 * Every cause names its records, and whatever the causes do not cover is shown
 * as its own line rather than left for the reader to work out by subtraction.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatBalanceCents } from "@/lib/format";
import type { DifferenceBreakdown as Breakdown } from "@/lib/finance/balances/differenceBreakdown";

const KIND_NOTE = {
  timing: "Timing. Clears by itself in a later month.",
  permanent: "Stays in every later month until it is corrected.",
} as const;

export default function DifferenceBreakdown({ periodEnd, differenceCents }: { periodEnd: string; differenceCents: number }) {
  const [open, setOpen] = useState(false);

  const { data, isLoading, error } = useQuery({
    queryKey: ["finance", "balance-close", "breakdown", periodEnd, differenceCents],
    enabled: open,
    queryFn: async (): Promise<Breakdown> => {
      const res = await fetch(
        `/api/finance/balance-close/breakdown?periodEnd=${periodEnd}&differenceCents=${differenceCents}`,
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Could not work out the breakdown.");
      return json as Breakdown;
    },
  });

  return (
    <details className="text-xs max-w-prose" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-secondary">What is this made of?</summary>
      <div className="mt-2 space-y-2">
        {isLoading && <p className="text-faint">Working it out…</p>}
        {error && <p className="text-secondary">{error instanceof Error ? error.message : "Could not work out the breakdown."}</p>}
        {data && (
          <>
            {data.causes.length === 0 && (
              <p className="text-secondary">None of the causes the app knows how to look for is present this month.</p>
            )}
            <ul className="space-y-2">
              {data.causes.map((cause) => (
                <li key={cause.key}>
                  <details>
                    <summary className="cursor-pointer flex justify-between gap-4">
                      <span>
                        {cause.label}{" "}
                        <span className="text-faint">
                          ({cause.records.length} {cause.records.length === 1 ? "record" : "records"})
                        </span>
                      </span>
                      <span className="tabular-nums">{formatBalanceCents(cause.cents)}</span>
                    </summary>
                    <p className="text-secondary mt-1">{cause.explanation}</p>
                    <p className="text-faint">{KIND_NOTE[cause.kind]}</p>
                    <ul className="mt-1 space-y-0.5">
                      {cause.records.map((r) => (
                        <li key={r.id} className="flex justify-between gap-4 text-secondary">
                          <span>
                            {r.date} · {r.description}
                          </span>
                          <span className="tabular-nums">{formatBalanceCents(r.cents)}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                </li>
              ))}
            </ul>
            {data.unexplainedCents !== null && (
              <p className="flex justify-between gap-4 border-t border-line/40 pt-2">
                <span>{data.unexplainedCents === 0 ? "Nothing left unexplained" : "Not yet explained"}</span>
                <span className="tabular-nums">{formatBalanceCents(data.unexplainedCents)}</span>
              </p>
            )}
            {data.errors.length > 0 && (
              <p className="text-faint">
                {data.errors.length === 1 ? "One check" : `${data.errors.length} checks`} could not run, so{" "}
                {data.errors.length === 1 ? "its cause is" : "their causes are"} missing from this list: {data.errors.join("; ")}
              </p>
            )}
          </>
        )}
      </div>
    </details>
  );
}
