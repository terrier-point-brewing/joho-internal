"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import FinanceNav from "../FinanceNav";
import PageHeader from "@/app/components/PageHeader";
import StickyHeader from "@/app/components/StickyHeader";
import TabBar, { type TabDef } from "@/app/components/TabBar";
import Banner from "@/app/components/ui/Banner";
import { CAP } from "@/lib/auth/capabilities";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { useTaxData } from "./hooks/useTaxData";
import TaskList from "./TaskList";
import ScheduleList from "./ScheduleList";

type TaxSubtab = "schedules" | "open" | "closed";

// What needs filing comes first and is where the page lands: that is the
// only reason most people open it. Schedules are setup, so they sit last and
// only show for someone who can change them.
const TABS: TabDef<TaxSubtab>[] = [
  { key: "open", label: "To file" },
  { key: "closed", label: "Filed" },
  { key: "schedules", label: "Schedules" },
];

function isTaxSubtab(value: string | null): value is TaxSubtab {
  return TABS.some((t) => t.key === value);
}

/**
 * `?tab=` picks the landing subtab; without it the page opens on what needs
 * filing. It's only the initial value: clicking a tab afterwards is local
 * state and doesn't rewrite the URL.
 */
export default function FinanceTaxPage() {
  return (
    <Suspense fallback={null}>
      <FinanceTaxPageInner />
    </Suspense>
  );
}

function FinanceTaxPageInner() {
  const { tasks, schedules, parties, isLoading, isError, error } = useTaxData();
  const searchParams = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const { can } = usePermissions();
  const tabs = can(CAP.taxManage) ? TABS : TABS.filter((t) => t.key !== "schedules");
  const [tab, setTab] = useState<TaxSubtab>(
    isTaxSubtab(requestedTab) && tabs.some((t) => t.key === requestedTab) ? requestedTab : "open",
  );

  return (
    <main className="px-4 sm:px-6">
      <StickyHeader>
        <FinanceNav mobile />
        <PageHeader title="Tax" description="Returns to file and pay on the general manager's behalf" />
        <TabBar tabs={tabs} activeKey={tab} onSelect={setTab} className="mb-0" />
      </StickyHeader>

      <div className="mt-4 pb-4 sm:pb-8">
        {isLoading && <p className="text-sm text-faint">Loading…</p>}
        {isError && (
          <Banner tone="danger">{error instanceof Error ? error.message : "Failed to load tax tasks."}</Banner>
        )}
        {!isLoading && !isError && (
          <>
            {tab === "schedules" && <ScheduleList schedules={schedules} parties={parties} />}
            {tab === "open" && <TaskList tasks={tasks} schedules={schedules} parties={parties} status="open" />}
            {tab === "closed" && <TaskList tasks={tasks} schedules={schedules} parties={parties} status="closed" />}
          </>
        )}
      </div>
    </main>
  );
}
