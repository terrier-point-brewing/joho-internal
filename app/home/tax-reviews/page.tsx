"use client";

/** Every return sent to the general manager, the ones waiting on them first. */
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import PageHeader from "@/app/components/PageHeader";
import StickyHeader from "@/app/components/StickyHeader";
import BackLink from "@/app/components/ui/BackLink";
import Badge from "@/app/components/ui/Badge";
import Banner from "@/app/components/ui/Banner";
import Card from "@/app/components/ui/Card";
import { fetchJson } from "@/app/production/hooks/queries";
import { queryKeys } from "@/lib/query-keys";
import { reviewPath, waitsOnManager } from "@/lib/tax/managerReview";
import type { TaxReportSummary } from "@/lib/tax/reviews";
import { fmtDateLong } from "@/lib/utils/formatting";

export default function TaxReviewsPage() {
  const { data, isLoading, error } = useQuery({
    queryKey: queryKeys.tax.reports(),
    queryFn: () => fetchJson<TaxReportSummary[]>("/api/tax/reports"),
  });

  return (
    <main className="px-4 sm:px-6">
      <StickyHeader divider>
        <BackLink href="/home" label="Home" />
        <PageHeader title="Tax returns" description="Approved by the general manager before they are submitted, then reviewed" />
      </StickyHeader>
      <div className="mt-4 pb-4 sm:pb-8 max-w-3xl">
        {isLoading && <p className="text-sm text-muted">Loading…</p>}
        {error && <Banner tone="danger">{(error as Error).message}</Banner>}
        {data?.length === 0 && (
          <p className="text-sm text-secondary">Nothing to review yet. Each return appears here once the finance controller sends it for approval.</p>
        )}
        {data && data.length > 0 && (
          <Card padding="">
            <ul className="divide-y divide-line/60">
              {data.map((r) => (
                <li key={r.id}>
                  <Link href={reviewPath(r.id)} className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-surface-mid/30">
                    <div className="min-w-0">
                      <p className="text-sm text-strong truncate">{r.label}</p>
                      <p className="text-xs text-faint">
                        Period ending {fmtDateLong(r.period_end)} · Due {fmtDateLong(r.due_date)}
                      </p>
                    </div>
                    <Badge tone={waitsOnManager(r.state) ? "info" : r.state === "done" ? "success" : "neutral"}>
                      {r.state === "approval"
                        ? "To approve"
                        : r.state === "approved"
                          ? "Approved, being submitted"
                          : r.state === "done"
                            ? "Signed off"
                            : r.byMail
                              ? "Review and post"
                              : "To review"}
                    </Badge>
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </main>
  );
}
