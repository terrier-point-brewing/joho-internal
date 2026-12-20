"use client";

import { useState } from "react";
import Link from "next/link";
import ButtonGroup from "@/app/components/ButtonGroup";
import { useHomeAlerts, type HomeAlertsResponse } from "./useHomeAlerts";
import { useExternalReturn, type ExternalReturn } from "./useExternalReturn";
import PageHeader from "@/app/components/PageHeader";
import StickyHeader from "@/app/components/StickyHeader";
import Badge from "@/app/components/ui/Badge";
import Banner from "@/app/components/ui/Banner";
import Card from "@/app/components/ui/Card";
import type { AlertGroup, AlertItem, AlertSection } from "@/lib/alerts/types";
import { SECTION_LABEL, SECTION_ORDER } from "@/lib/alerts/types";
import {
  CHECKLISTS,
  CHECKLIST_KEYS,
  checklistStatus,
  claimedSources,
  type Checklist,
  type ChecklistKey,
  type StepStatus,
} from "@/lib/alerts/checklists";

/** "mine" is the person's own Home; a checklist key previews that job's list. */
type View = "mine" | ChecklistKey;

/** How many items a group shows before offering the rest behind its link. */
const PREVIEW = 6;

export default function HomeDashboard() {
  const { data, isLoading, error, refetch, isFetching } = useHomeAlerts({ always: true });
  const external = useExternalReturn(() => refetch());
  const [view, setView] = useState<View>("mine");

  const groups = data?.groups ?? [];
  const shown: ChecklistKey[] = view === "mine" ? data?.checklists ?? [] : [view];
  // In a person's own view the checklists lead and everything they do not
  // claim follows; a preview of one job shows that job's list and nothing else.
  const claimed = claimedSources(shown);
  const rest = view === "mine" ? groups.filter((g) => !claimed.has(g.key)) : [];
  const sections = SECTION_ORDER.filter((s) => rest.some((g) => g.section === s));

  return (
    <main className="px-4 sm:px-6">
      <StickyHeader divider>
        <PageHeader
          title="Home"
          description="Everything that needs a decision or an action from you, in one place. Each list links to where the work gets done."
        />
      </StickyHeader>

      <div className="mt-4 pb-4 sm:pb-8 flex flex-col gap-4">
        {error && <Banner>{(error as Error).message}</Banner>}
        {isLoading && <p className="text-sm text-muted">Checking…</p>}

        {data && (
          <>
            {data.can_view_all_checklists && (
              <ButtonGroup<View>
                label="Whose list to show"
                collapse
                activeKey={view}
                onSelect={setView}
                tabs={[
                  { key: "mine", label: "My Home" },
                  ...CHECKLIST_KEYS.map((k) => ({ key: k, label: CHECKLISTS[k].label })),
                ]}
              />
            )}

            {view === "mine" && <Summary data={data} refreshing={isFetching} onRefresh={() => refetch()} />}

            {shown.map((key) => (
              <ChecklistCard key={key} checklist={CHECKLISTS[key]} groups={groups} external={external} />
            ))}

            {view === "mine" && shown.length === 0 && sections.length === 0 && (
              <Card>
                <p className="text-sm text-secondary">
                  Nothing here is yours to act on yet. The alert center lists work for the areas your account can open;
                  an admin can widen that under Settings → Environment → Users.
                </p>
              </Card>
            )}

            {shown.length > 0 && sections.length > 0 && (
              <h3 className="text-sm font-semibold text-strong mt-2">Everything else you can act on</h3>
            )}

            {sections.map((section) => (
              <SectionBlock key={section} section={section} groups={rest.filter((g) => g.section === section)} />
            ))}
          </>
        )}
      </div>
    </main>
  );
}

// ── Checklists ───────────────────────────────────────────────────────────────

/** How many items a step lists before sending the reader to the full list. */
const STEP_PREVIEW = 3;

function ChecklistCard({ checklist, groups, external }: { checklist: Checklist; groups: AlertGroup[]; external: ExternalReturn }) {
  const steps = checklistStatus(checklist, groups);
  const done = steps.filter((s) => s.state === "done").length;
  const urgent = steps.some((s) => s.state === "urgent");
  const allDone = done === steps.length;
  return (
    <Card className={allDone ? "border-success-border" : urgent ? "border-danger-border" : ""} padding="p-0">
      <div className="flex items-center justify-between gap-3 px-4 pt-4 pb-3">
        <h3 className="text-sm font-semibold text-strong">{checklist.label} checklist</h3>
        <span className={`text-xs ${allDone ? "text-success" : "text-muted"}`}>
          {allDone ? "All done" : `${done} of ${steps.length} done`}
        </span>
      </div>
      <ol className="flex flex-col divide-y divide-line/60 border-t border-line/60">
        {steps.map((status, i) => <StepRow key={status.step.key} index={i + 1} status={status} external={external} />)}
      </ol>
    </Card>
  );
}

const MARKER: Record<StepStatus["state"], string> = {
  done: "border-success-border text-success",
  todo: "border-info-border text-info",
  urgent: "border-danger-border text-danger",
  error: "border-danger-border text-danger",
  no_access: "border-line-strong text-faint",
};

function StepRow({ index, status, external }: { index: number; status: StepStatus; external: ExternalReturn }) {
  const { step, state, groups, count } = status;
  const open = groups.filter((g) => g.items.length > 0 || g.error);
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold ${MARKER[state]}`}
        >
          {state === "done" ? "✓" : index}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={`text-sm font-medium ${state === "done" ? "text-secondary" : "text-strong"}`}>{step.title}</span>
            {count > 0 && <Badge tone={state === "urgent" ? "danger" : "info"}>{count}</Badge>}
            {state === "done" && <span className="text-xs text-success">Done</span>}
          </div>
          <p className="text-xs text-muted mt-0.5">{step.summary}</p>

          {state === "no_access" && (
            <p className="mt-2 rounded border border-accent-border/40 bg-accent-muted/20 px-3 py-2 text-xs text-accent-soft">
              This account cannot open the screens this step is checked from, so it cannot be shown as done or not.
              An admin can change that under Settings → Environment → Users.
            </p>
          )}

          {open.map((g) => <StepGroup key={g.key} group={g} labelled={open.length > 1} />)}

          {status.hiddenSources > 0 && state !== "no_access" && (
            <p className="mt-2 text-xs text-faint">
              Part of this step is checked from a screen this account cannot open, and is not counted here.
            </p>
          )}
        </div>
        {step.external && state !== "done" && (
          <a
            href={step.external.url}
            target="_blank"
            rel="noreferrer"
            className="btn-secondary btn-xxs whitespace-nowrap"
            onClick={() => external.leftFor(step.external!.label)}
          >
            {external.rereading === step.external.label ? `Re-reading ${step.external.label}…` : `Open ${step.external.label} ↗`}
          </a>
        )}
      </div>
    </li>
  );
}

function StepGroup({ group, labelled }: { group: AlertGroup; labelled: boolean }) {
  const shown = group.items.slice(0, STEP_PREVIEW);
  const rest = group.items.length - shown.length;
  return (
    <div className="mt-2">
      {labelled && <div className="text-xs font-medium text-secondary">{group.label}</div>}
      {group.error && <Banner className="mt-1">Could not check this: {group.error}</Banner>}
      {shown.length > 0 && (
        <ul className="flex flex-col divide-y divide-line/60">
          {shown.map((item) => <ItemRow key={item.key} item={item} />)}
        </ul>
      )}
      {rest > 0 && (
        <Link href={group.href} className="block mt-1 text-xs text-muted hover:text-body">
          and {rest} more →
        </Link>
      )}
    </div>
  );
}

function Summary({ data, refreshing, onRefresh }: { data: HomeAlertsResponse; refreshing: boolean; onRefresh: () => void }) {
  const { total, danger } = data.counts;
  const clear = total === 0;
  const failed = data.groups.filter((g) => g.error).length;
  return (
    <Card className={clear ? "border-success-border" : danger > 0 ? "border-danger-border" : ""}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-xs text-muted">Right now</div>
          <div className={`text-base sm:text-xl font-semibold mt-1 ${clear ? "text-success" : danger > 0 ? "text-danger" : "text-primary"}`}>
            {clear ? "All clear" : `${total} item${total === 1 ? "" : "s"} need${total === 1 ? "s" : ""} attention`}
          </div>
          <div className="text-xs text-secondary mt-1">
            {!clear && danger > 0 && <span className="text-danger">{danger} urgent</span>}
            {!clear && danger > 0 && <span className="text-faint"> · </span>}
            {data.email_enabled
              ? "You also get this list by email each morning."
              : "You do not get this list by email. An admin can switch that on under Settings → Environment → Users."}
            {failed > 0 && <span className="text-danger"> {failed} check{failed === 1 ? "" : "s"} could not run — see below.</span>}
          </div>
        </div>
        <button className="btn-secondary" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? "Checking…" : "Check again"}
        </button>
      </div>
    </Card>
  );
}

function SectionBlock({ section, groups }: { section: AlertSection; groups: AlertGroup[] }) {
  const open = groups.filter((g) => g.items.length > 0 || g.error);
  const clear = groups.filter((g) => g.items.length === 0 && !g.error);
  return (
    <section>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-secondary mb-2">{SECTION_LABEL[section]}</h3>
      <div className="flex flex-col gap-3">
        {open.map((g) => <GroupCard key={g.key} group={g} />)}
        {clear.length > 0 && (
          <Card padding="p-3">
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
              {clear.map((g) => (
                <Link key={g.key} href={g.href} className="hover:text-body">
                  <span className="text-success">✓</span> {g.label}
                </Link>
              ))}
            </div>
          </Card>
        )}
      </div>
    </section>
  );
}

function GroupCard({ group }: { group: AlertGroup }) {
  const danger = group.items.filter((i) => i.severity === "danger").length;
  const shown = group.items.slice(0, PREVIEW);
  const rest = group.items.length - shown.length;
  return (
    <Card className={danger > 0 ? "border-danger-border" : ""}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <h3 className="text-sm font-semibold text-strong truncate">{group.label}</h3>
          {group.items.length > 0 && (
            <Badge tone={danger > 0 ? "danger" : "info"}>{group.items.length}</Badge>
          )}
        </div>
        <Link href={group.href} className="btn-secondary btn-xxs whitespace-nowrap">Open</Link>
      </div>

      {group.error && (
        <Banner className="mt-3">Could not check this: {group.error}</Banner>
      )}

      {shown.length > 0 && (
        <ul className="mt-3 flex flex-col divide-y divide-line/60">
          {shown.map((item) => <ItemRow key={item.key} item={item} />)}
        </ul>
      )}
      {rest > 0 && (
        <Link href={group.href} className="block mt-2 text-xs text-muted hover:text-body">
          and {rest} more →
        </Link>
      )}
    </Card>
  );
}

function ItemRow({ item }: { item: AlertItem }) {
  return (
    <li>
      <Link href={item.href} className="flex gap-3 py-2 group">
        <span
          aria-hidden
          className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.severity === "danger" ? "bg-danger-emphasis" : "bg-info-emphasis"}`}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm text-body group-hover:text-strong">{item.title}</span>
          {item.detail && <span className="block text-xs text-muted mt-0.5">{item.detail}</span>}
        </span>
        {item.when && <span className="text-xs text-faint font-mono tabular-nums whitespace-nowrap mt-0.5">{item.when}</span>}
      </Link>
    </li>
  );
}
