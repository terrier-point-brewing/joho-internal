"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import { useUserRole } from "@/lib/hooks/useUserRole";
import { queryKeys } from "@/lib/query-keys";
import { readHomeAlerts } from "./homeAlertsRefresh";
import type { AlertGroup } from "@/lib/alerts/types";
import type { ChecklistKey } from "@/lib/alerts/checklists";

export interface HomeAlertsResponse {
  today: string;
  generated_at: string;
  groups: AlertGroup[];
  counts: { total: number; danger: number };
  email_enabled: boolean;
  /** The standing checklists this person owns. */
  checklists: ChecklistKey[];
  /** True for whoever assigns checklists: they may look at any of them. */
  can_view_all_checklists: boolean;
}

/** How often the list re-checks itself while the tab is in front. */
const LIVE_INTERVAL_MS = 60_000;

/**
 * The alert center's one read, kept current without anyone pressing a button.
 *
 * A to-do list that has to be reloaded to find out an item is done is a list
 * people stop trusting. So this entry, shared by Home and the checklist dock,
 * re-checks itself at every moment something could have changed:
 *
 *   • coming back to the tab — the work was just done in Ramp, Gusto or Square;
 *   • moving to another screen in the app — the work was just done here;
 *   • any saved change made through a mutation, once the saving pauses (see
 *     homeAlertsRefresh.ts);
 *   • once a minute while the tab is in front, for everything else.
 *
 * Each read runs every alert source, so none of these re-reads a list that is
 * under 15 seconds old, except after a save and on arriving at Home.
 *
 * `always` is for Home, which polls for anyone. Elsewhere only someone who
 * owns a checklist is polled for: the read runs every alert source, and it
 * should not run each minute for a person who has nothing pinned to follow.
 */
export function useHomeAlerts({ always = false }: { always?: boolean } = {}) {
  const { user, isPartner } = useUserRole();
  const pathname = usePathname();
  const qc = useQueryClient();
  const enabled = !!user && !isPartner;

  const query = useQuery({
    queryKey: queryKeys.home.alerts(),
    queryFn: () => readHomeAlerts(window.location.pathname, (url) => fetchJson<HomeAlertsResponse>(url)),
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    // Home always re-reads on arrival; the dock only when its copy is old.
    refetchOnMount: always ? "always" : true,
    refetchInterval: (q) => (always || (q.state.data?.checklists.length ?? 0) > 0 ? LIVE_INTERVAL_MS : false),
  });

  // A change of screen is the moment an in-app fix shows up: re-read a list
  // that has gone stale, joining a read already on its way.
  useEffect(() => {
    if (enabled) void qc.refetchQueries({ queryKey: queryKeys.home.alerts(), type: "active", stale: true }, { cancelRefetch: false });
  }, [pathname, enabled, qc]);

  return query;
}
