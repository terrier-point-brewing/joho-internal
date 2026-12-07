"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { CAP } from "@/lib/auth/capabilities";
import { fetchJson } from "../../production/hooks/queries";
import { Modal, Field, ModalActions } from "@/app/components/ui/Modal";
import Badge from "@/app/components/ui/Badge";
import Banner from "@/app/components/ui/Banner";
import ButtonGroup from "@/app/components/ButtonGroup";
import DraftStatsHelp from "./DraftStatsHelp";
import DraftTrendView, { type TrendSummaryColumn } from "./DraftTrendView";
import type { RecipeSquareLinkRow, AvailableInventoryLine, RecipePackagingVariation } from "../../production/types";
import {
  type DraftUrgency,
  DRAFT_URGENCY_CARD,
  DRAFT_URGENCY_BADGE,
  DRAFT_URGENCY_LABEL,
  DRAFT_URGENCY_DAYS_TEXT,
} from "./categoryStyles";

// ─── Types ────────────────────────────────────────────────────────────────────

interface TapMetrics {
  current_fl_oz: number;
  current_bbl: number;
  daily_fl_oz: number;
  daily_bbl: number;
  is_retired: boolean;
}

/** A queued beer change on this tap, awaiting its Draft Restock ring. */
interface QueuedSwap {
  id: string;
  to_recipe_id: string;
  to_beer_name: string;
  to_variation_name: string;
  opened_at: string;
}

interface TapRow {
  tap_number: number;
  recipe_id: string | null;
  label: string | null;
  beer_name: string | null;
  metrics: TapMetrics | null;
  /** Present while a swap is queued — the card still shows the OUTGOING beer. */
  queued_swap?: QueuedSwap | null;
}

/**
 * A tap whose beer poured without a keg being booked out of cold storage — or
 * whose next Draft Restock has nothing to draw. See lib/reports/draftBookingGap.
 */
interface BookingGap {
  tapNumber: number;
  beerName: string | null;
  kind: "never_booked" | "unbooked_kegs" | "restock_due" | "missed_restock" | "no_keg_to_draw";
  unbookedKegs: number;
  detail: string;
}

interface DraftStatsData {
  tap_count: number;
  taps: TapRow[];
  booking_gaps?: BookingGap[];
}

interface TapConfig {
  tap_count: number;
  draft_restock_item_id: string | null;
  taps: {
    tap_number: number;
    recipe_id: string | null;
    label: string | null;
    restock_variation_id?: string | null;
    swap_variation_id?: string | null;
    swap_volume_fl_oz?: number | null;
    recipes?: { beer_name: string } | null;
  }[];
}

interface SquareCatalogVariation {
  variation_id: string;
  item_id: string;
  item_name: string;
  variation_name: string;
}

interface RecipeOption {
  id: string;
  beer_name: string;
}

/** A recipe's configured keg variation, with an optional on-hand hint —
 *  present for every active keg variation regardless of cold-storage stock. */
interface SwapKegOption {
  variation_id: string;
  variation_name: string;
  total_volume_fl_oz: number | null;
  quantity_on_hand: number | null;
}

type DraftView = "taps" | "shrinkage";

// "Loss" on screen, "shrinkage" in the data — the key and endpoint are unchanged.
const DRAFT_VIEWS: { key: DraftView; label: string }[] = [
  { key: "taps",      label: "Taps" },
  // Sell-through moved to Performance → Items (the "Fl oz" metric), which
  // adds the per-pour transactions and a custom range; Loss stays here because
  // it is about kegs coming off, not sales.
  { key: "shrinkage", label: "Loss" },
];

const oz = (v: number) => Math.round(v).toLocaleString();

const SHRINKAGE_COLUMNS: TrendSummaryColumn[] = [
  { label: "Avg (fl oz)", title: "Average fl oz unaccounted for per keg", value: (r) => oz(r.mean) },
  { label: "Avg %", title: "Average share of the keg unaccounted for", hide: "sm", value: (r) => (r.aux_mean != null ? `${r.aux_mean.toFixed(1)}%` : "—") },
  { label: "Kegs", title: "Kegs replaced in the range", hide: "sm", value: (r) => r.count.toLocaleString() },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

function daysUntilEmpty(flOz: number, dailyFlOz: number) {
  if (dailyFlOz <= 0) return null;
  return Math.floor(flOz / dailyFlOz);
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function DraftStatsTab() {
  const qc = useQueryClient();

  // isPending, not isLoading: isLoading is `isPending && isFetching`, so a retry
  // React Query has paused reads as false while there is still no data — the tap
  // grid would render empty and the shrinkage panel would claim "no shrinkage
  // data found" for a load that never landed.
  const { data: stats, isPending, error, refetch } = useQuery({
    queryKey: queryKeys.taproom.draftStats(),
    queryFn:  () => fetchJson<DraftStatsData>("/api/taproom/draft-stats"),
    staleTime: 5 * 60_000,
  });

  const { data: tapConfig, refetch: refetchConfig } = useQuery({
    queryKey: queryKeys.taproom.tapConfig(),
    queryFn:  () => fetchJson<TapConfig>("/api/taproom/tap-config"),
    staleTime: 60_000,
  });

  // Draft-only Square links (for recipe selector filter)
  const { data: links = [] } = useQuery({
    queryKey: queryKeys.production.recipeSquareLinks(),
    queryFn:  () => fetchJson<RecipeSquareLinkRow[]>("/api/production/recipe-square-links"),
    staleTime: 5 * 60_000,
  });

  // Square catalog variations (for the per-tap "Draft Restock" line mapping).
  const { data: catalogVariations = [] } = useQuery({
    queryKey: queryKeys.production.squareCatalog(),
    queryFn:  () => fetchJson<SquareCatalogVariation[]>("/api/production/square-catalog"),
    staleTime: 5 * 60_000,
  });

  // Cold-storage on-hand kegs, used solely for the "(N on hand)" hint below —
  // the swap dropdown itself lists every configured keg variation regardless
  // of stock (a phantom export is booked when cold storage is short).
  const { data: coldStorage = [] } = useQuery({
    queryKey: queryKeys.production.exportBayInventory(),
    queryFn:  () => fetchJson<AvailableInventoryLine[]>("/api/production/export-bay/inventory"),
    staleTime: 60_000,
  });

  // Every recipe's active keg variations, regardless of stock — the source of
  // truth for the "keg to drain" dropdown (fetched once, unfiltered, and
  // grouped client-side since many taps/recipes render at once).
  const { data: recipePackagingVariations = [] } = useQuery({
    queryKey: queryKeys.production.recipePackagingVariations(),
    queryFn:  () => fetchJson<RecipePackagingVariation[]>("/api/production/recipe-packaging-variations"),
    staleTime: 5 * 60_000,
  });

  // Cold-storage on-hand per (recipe, keg variation). Keyed by both because the
  // generic house kegs (1/2/1/4/1/6 Keg) are shared across beers — variation
  // alone would collapse every recipe's kegs into one number (and show the same
  // count on every tap). Mirrors the draft-stats route's reserve lookup.
  const onHandByRecipeVar = new Map<string, number>();
  for (const line of coldStorage) {
    if (line.container_type !== "keg" || line.quantity_on_hand <= 0) continue;
    onHandByRecipeVar.set(`${line.recipe_id}|${line.variation_id}`, line.quantity_on_hand);
  }

  // Per-recipe keg variations configured (container = keg), with an on-hand
  // hint cross-referenced from cold storage — present whether or not there's
  // any stock. Generic house kegs are explicit recipe_packaging_variations links
  // (backfilled + auto-linked on recipe creation), so they surface here per
  // recipe like any other keg.
  const kegOptionsByRecipe = new Map<string, SwapKegOption[]>();
  for (const link of recipePackagingVariations) {
    const variation = link.packaging_variations;
    if (!variation || variation.container?.type !== "keg") continue;
    const list = kegOptionsByRecipe.get(link.recipe_id) ?? [];
    list.push({
      variation_id: link.variation_id,
      variation_name: variation.name,
      total_volume_fl_oz: variation.total_volume_fl_oz,
      quantity_on_hand: onHandByRecipeVar.get(`${link.recipe_id}|${link.variation_id}`) ?? null,
    });
    kegOptionsByRecipe.set(link.recipe_id, list);
  }

  // Full-keg volume is the packaging variation's coded fl oz — never hand-entered.
  const codedVolumeFor = (line: SwapKegOption): number | null => line.total_volume_fl_oz;
  const isSixthKeg = (line: SwapKegOption): boolean => /\b1\/6\b/.test(line.variation_name);
  // "1/6 Keg · 661 fl oz (3 on hand)": the volume IS the recount target, so it
  // lives in the option rather than in a read-only field of its own.
  const kegOptionLabel = (k: SwapKegOption): string => {
    const vol = codedVolumeFor(k);
    return `${k.variation_name}${vol != null ? ` · ${vol.toLocaleString()} fl oz` : ""}${
      k.quantity_on_hand != null ? ` (${k.quantity_on_hand} on hand)` : ""}`;
  };


  // Two tiers. Running the taps — retire, queue a swap, fill an empty tap,
  // change keg size — is the taproom manager's. Tap SETUP (count, Draft Restock
  // item and lines, overwriting a tap outright) is a level above.
  const { can } = usePermissions();
  const canOperateTaps = can(CAP.taproomPerformanceOperate);
  const canSetUpTaps = can(CAP.taproomPerformanceManage);
  const [showHelp, setShowHelp] = useState(false);

  const [view, setView] = useState<DraftView>("taps");
  const [editingTaps, setEditingTaps] = useState(false);
  const [tapCountInput, setTapCountInput] = useState("");
  // No swap_volume_fl_oz here: the recount target is the chosen keg variation's
  // coded volume, so it is looked up from swap_variation_id at render time. When
  // the editor carried its own copy, opening and saving the panel round-tripped
  // whatever was already stored — which is how a legacy 660 outlived the 661 on
  // the variation it pointed at.
  const [tapEdits, setTapEdits] = useState<Record<number, {
    recipe_id: string; label: string; restock_variation_id: string;
    swap_variation_id: string;
  }>>({});
  const [restockItemId, setRestockItemId] = useState("");
  const [saving, setSaving] = useState(false);
  const [retiringSaving, setRetiringSaving] = useState<string | null>(null);

  // ── Swap keg ────────────────────────────────────────────────────────────────
  // Queueing a swap records a frozen note of both sides and does NOT touch the tap
  // assignment — the Draft Restock ring is what books it and flips the card.
  const [swapTap, setSwapTap] = useState<number | null>(null);
  // Two buttons, one queue. "beer" puts a different beer on (or the first beer
  // on an empty tap); "size" keeps the beer and changes only its keg.
  const [swapMode, setSwapMode] = useState<"beer" | "size">("beer");
  const [swapRecipeId, setSwapRecipeId] = useState("");
  const [swapKegId, setSwapKegId] = useState("");
  const [swapRetire, setSwapRetire] = useState(true);
  const [swapSubmitting, setSwapSubmitting] = useState(false);
  const [swapError, setSwapError] = useState<string | null>(null);
  const [cancellingSwap, setCancellingSwap] = useState<string | null>(null);

  // ── Trade taps ──────────────────────────────────────────────────────────────
  // Two kegs already pouring change places (or one moves to an empty tap). Unlike
  // everything above this is immediate and books nothing: no keg left cold
  // storage, so there is no ring to wait for.
  const [tradeTap, setTradeTap] = useState<number | null>(null);
  const [tradeWith, setTradeWith] = useState("");
  const [tradeSubmitting, setTradeSubmitting] = useState(false);
  const [tradeError, setTradeError] = useState<string | null>(null);

  // Variations belonging to the chosen "Draft Restock" Square item, for the
  // per-tap dropdowns. Empty until an item is selected.
  const restockVariations = catalogVariations.filter((v) => v.item_id === restockItemId);
  // Distinct Square items, for the restock-item picker.
  const catalogItems = Array.from(
    new Map(catalogVariations.map((v) => [v.item_id, v.item_name])).entries(),
  )
    .map(([item_id, item_name]) => ({ item_id, item_name }))
    .sort((a, b) => a.item_name.localeCompare(b.item_name));

  // Tap numbers that already have a restock line mapped (for the at-a-glance badge).
  const restockMappedTaps = new Set(
    (tapConfig?.taps ?? []).filter((t) => t.restock_variation_id).map((t) => t.tap_number),
  );

  const err = error instanceof Error ? error.message : null;

  // Flat list of recipes with draft links (for tap assignment dropdown)
  const draftRecipes: RecipeOption[] = links
    .filter((l) => l.packaging === "draft" && l.recipes?.beer_name)
    .reduce<RecipeOption[]>((acc, l) => {
      if (!acc.find((r) => r.id === l.recipe_id)) {
        acc.push({ id: l.recipe_id, beer_name: l.recipes!.beer_name! });
      }
      return acc;
    }, [])
    .sort((a, b) => a.beer_name.localeCompare(b.beer_name));

  function startEditTaps() {
    // Pull the latest Square catalog so a just-synced restock item is selectable
    // without a manual page reload — and the same for the three lists behind the
    // dropdowns below, each of which is cached for 5 minutes. A beer mapped to
    // draft in Settings → Catalog moments ago must be pickable here now; waiting
    // out a staleTime reads as "the beer is missing", not "the cache is warm".
    qc.invalidateQueries({ queryKey: queryKeys.production.squareCatalog() });
    qc.invalidateQueries({ queryKey: queryKeys.production.recipeSquareLinks() });
    qc.invalidateQueries({ queryKey: queryKeys.production.recipePackagingVariations() });
    setTapCountInput(String(stats?.tap_count ?? tapConfig?.tap_count ?? 8));
    setRestockItemId(tapConfig?.draft_restock_item_id ?? "");
    const edits: Record<number, {
      recipe_id: string; label: string; restock_variation_id: string;
      swap_variation_id: string;
    }> = {};
    // Recipe/label come from the richest source; restock + swap config live only
    // on the tap-config payload, so key those in by tap number from there.
    const restockByTap = new Map((tapConfig?.taps ?? []).map((t) => [t.tap_number, t.restock_variation_id ?? ""]));
    const swapVarByTap = new Map((tapConfig?.taps ?? []).map((t) => [t.tap_number, t.swap_variation_id ?? ""]));
    const src = stats?.taps ?? tapConfig?.taps ?? [];
    for (const t of src) {
      edits[t.tap_number] = {
        recipe_id: t.recipe_id ?? "",
        label: t.label ?? "",
        restock_variation_id: restockByTap.get(t.tap_number) ?? "",
        swap_variation_id: swapVarByTap.get(t.tap_number) ?? "",
      };
    }
    setTapEdits(edits);
    setEditingTaps(true);
  }

  function getTapEdit(n: number) {
    return tapEdits[n] ?? { recipe_id: "", label: "", restock_variation_id: "", swap_variation_id: "" };
  }
  function setTapEdit(n: number, field: "recipe_id" | "label" | "restock_variation_id" | "swap_variation_id", val: string) {
    setTapEdits((e) => ({ ...e, [n]: { ...getTapEdit(n), [field]: val } }));
  }

  // Auto-map each tap to the restock variation whose name contains its tap
  // number (e.g. "Tap 3"), for the chosen restock item. Never clobbers a slot
  // that already has a mapping.
  function autoMatchRestock() {
    const count = parseInt(tapCountInput) || 8;
    setTapEdits((e) => {
      const next = { ...e };
      for (let n = 1; n <= count; n++) {
        const cur = next[n] ?? getTapEdit(n);
        if (cur.restock_variation_id) continue;
        const match = restockVariations.find((v) => new RegExp(`\\b0*${n}\\b`).test(v.variation_name));
        if (match) next[n] = { ...cur, restock_variation_id: match.variation_id };
      }
      return next;
    });
  }

  // Fill each tap's swap keg from its recipe's on-hand cold-storage kegs: the
  // sole SKU when there's one, else the largest-volume. Never clobbers a manual
  // pick. Picking the keg IS picking the recount volume — nothing else to fill.
  function autoMapKegs() {
    setTapEdits((prev) => {
      const next = { ...prev };
      for (let n = 1; n <= (tapsToRender.length || 0); n++) {
        const cur = next[n] ?? { recipe_id: "", label: "", restock_variation_id: "", swap_variation_id: "" };
        if (!cur.recipe_id || cur.swap_variation_id) continue;
        const kegs = kegOptionsByRecipe.get(cur.recipe_id) ?? [];
        if (kegs.length === 0) continue;
        // Bias toward 1/6 kegs whenever one is on hand; else sole SKU, else largest.
        const sixths = kegs.filter(isSixthKeg);
        const pool = sixths.length ? sixths : kegs;
        const pick = pool.length === 1
          ? pool[0]
          : [...pool].sort((a, b) => (codedVolumeFor(b) ?? 0) - (codedVolumeFor(a) ?? 0))[0];
        next[n] = { ...cur, swap_variation_id: pick.variation_id };
      }
      return next;
    });
  }

  async function saveTaps() {
    setSaving(true);
    const count = parseInt(tapCountInput) || 8;
    const taps = Array.from({ length: count }, (_, i) => {
      const e = tapEdits[i + 1] ?? { recipe_id: "", label: "", restock_variation_id: "", swap_variation_id: "" };
      return {
        tap_number: i + 1,
        recipe_id: e.recipe_id || null,
        label: e.label || null,
        restock_variation_id: e.restock_variation_id || null,
        swap_variation_id: e.swap_variation_id || null,
      };
    });
    try {
      const res = await fetch("/api/taproom/tap-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tap_count: count, draft_restock_item_id: restockItemId || null, taps }),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "Error");
      setEditingTaps(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.taproom.draftStats() }),
        qc.invalidateQueries({ queryKey: queryKeys.taproom.tapConfig() }),
      ]);
    } catch (e) {
      alert(e instanceof Error ? e.message : "Error");
    } finally {
      setSaving(false);
    }
  }

  async function toggleRetire(recipeId: string, currentlyRetired: boolean) {
    setRetiringSaving(recipeId);
    try {
      const res = await fetch("/api/production/taproom-recipe-settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipe_id: recipeId, is_retired: !currentlyRetired }),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "Error");
      await qc.invalidateQueries({ queryKey: queryKeys.taproom.draftStats() });
    } catch (e) {
      alert(e instanceof Error ? e.message : "Error");
    } finally {
      setRetiringSaving(null);
    }
  }

  // The tap being swapped, and whether its outgoing beer pours anywhere else. The
  // draft SKU is per recipe, so a beer on two taps can't be written off or zeroed
  // on one — that also makes retiring it the wrong default.
  const swapSourceTap = swapTap != null ? stats?.taps.find((t) => t.tap_number === swapTap) : undefined;
  const outgoingOnOtherTap = !!swapSourceTap?.recipe_id
    && (stats?.taps ?? []).some((t) => t.tap_number !== swapTap && t.recipe_id === swapSourceTap.recipe_id);
  const configByTap = new Map((tapConfig?.taps ?? []).map((t) => [t.tap_number, t]));
  const swapSourceConfig = swapTap != null ? configByTap.get(swapTap) : undefined;
  // Same beer, different keg — a keg-size change rather than a beer change, so
  // nothing is written off or retired, and the size already on is not a choice.
  const swapSameBeer = !!swapRecipeId && swapRecipeId === swapSourceTap?.recipe_id;
  const swapKegChoices = (kegOptionsByRecipe.get(swapRecipeId) ?? [])
    .filter((k) => !swapSameBeer || k.variation_id !== swapSourceConfig?.swap_variation_id);

  function openSwap(tapNumber: number, mode: "beer" | "size") {
    // Same staleness trap as startEditTaps — "Beer going on" is the same draft
    // list, and a swap is exactly when a just-mapped seasonal gets picked.
    qc.invalidateQueries({ queryKey: queryKeys.production.recipeSquareLinks() });
    qc.invalidateQueries({ queryKey: queryKeys.production.recipePackagingVariations() });
    setSwapTap(tapNumber);
    setSwapMode(mode);
    // A keg-size change is the same beer by definition — nothing to pick.
    setSwapRecipeId(mode === "size" ? (stats?.taps.find((t) => t.tap_number === tapNumber)?.recipe_id ?? "") : "");
    setSwapKegId("");
    setSwapRetire(true);
    setSwapError(null);
  }

  function closeSwap() {
    setSwapTap(null);
    setSwapError(null);
  }

  async function submitSwap(e: React.FormEvent) {
    e.preventDefault();
    if (swapTap == null) return;
    setSwapSubmitting(true);
    setSwapError(null);
    try {
      const res = await fetch("/api/taproom/tap-swaps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tap_number:      swapTap,
          to_recipe_id:    swapRecipeId,
          to_variation_id: swapKegId,
          // Never offered when the beer is still on another tap.
          retire_outgoing: swapRetire && !outgoingOnOtherTap && !swapSameBeer,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not save the change");
      if (body.warning) setSwapError(body.warning);
      else closeSwap();
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.taproom.draftStats() }),
        qc.invalidateQueries({ queryKey: queryKeys.taproom.tapConfig() }),
      ]);
    } catch (err) {
      setSwapError(err instanceof Error ? err.message : "Could not save the change");
    } finally {
      setSwapSubmitting(false);
    }
  }

  async function cancelSwap(swapId: string) {
    setCancellingSwap(swapId);
    try {
      const res = await fetch(`/api/taproom/tap-swaps?id=${encodeURIComponent(swapId)}`, { method: "DELETE" });
      if (!res.ok) throw new Error((await res.json()).error ?? "Could not cancel the swap");
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.taproom.draftStats() }),
        qc.invalidateQueries({ queryKey: queryKeys.taproom.tapConfig() }),
      ]);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Could not cancel the swap");
    } finally {
      setCancellingSwap(null);
    }
  }

  const tradeSourceTap = tradeTap != null ? stats?.taps.find((t) => t.tap_number === tradeTap) : undefined;
  const tradeTargetTap = tradeWith ? stats?.taps.find((t) => t.tap_number === Number(tradeWith)) : undefined;
  // A tap with a change queued can't trade: that note froze what is coming off it.
  const tradeChoices = (stats?.taps ?? []).filter((t) => t.tap_number !== tradeTap && !t.queued_swap);

  function openTrade(tapNumber: number) {
    setTradeTap(tapNumber);
    setTradeWith("");
    setTradeError(null);
  }

  function closeTrade() {
    setTradeTap(null);
    setTradeError(null);
  }

  async function submitTrade(e: React.FormEvent) {
    e.preventDefault();
    if (tradeTap == null || !tradeWith) return;
    setTradeSubmitting(true);
    setTradeError(null);
    try {
      const res = await fetch("/api/taproom/tap-trades", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tap_a: tradeTap, tap_b: Number(tradeWith) }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not trade the taps");
      closeTrade();
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.taproom.draftStats() }),
        qc.invalidateQueries({ queryKey: queryKeys.taproom.tapConfig() }),
      ]);
    } catch (err) {
      setTradeError(err instanceof Error ? err.message : "Could not trade the taps");
    } finally {
      setTradeSubmitting(false);
    }
  }

  const tapsToRender = editingTaps
    ? Array.from({ length: parseInt(tapCountInput) || 8 }, (_, i) => i + 1)
    : Array.from({ length: stats?.tap_count ?? tapConfig?.tap_count ?? 8 }, (_, i) => i + 1);

  // Hidden while the tap list is being edited: half-saved config would make the
  // warnings churn, and the operator is already looking at the thing to fix.
  const bookingGaps = editingTaps ? [] : (stats?.booking_gaps ?? []);
  const gapTapCount = new Set(bookingGaps.map((g) => g.tapNumber)).size;
  // "Not booking" is the accusation; a keg that is merely due a ring hasn't
  // done anything wrong yet, so the headline softens when that's all there is.
  const onlyDue = bookingGaps.length > 0 && bookingGaps.every((g) => g.kind === "restock_due");

  return (
    <div>
      {/* ── Toolbar: view switcher left, page actions right ── */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        {/* Hidden mid-edit: switching views would strand a half-edited tap list. */}
        {editingTaps ? <div /> : (
          <ButtonGroup tabs={DRAFT_VIEWS} activeKey={view} onSelect={setView} />
        )}
        <div className="flex flex-wrap gap-2">
          <button onClick={() => setShowHelp(true)} className="btn-secondary">
            How to use
          </button>
          <button onClick={() => refetch()} className="btn-secondary">
            Refresh
          </button>
          {canSetUpTaps && view === "taps" && (
            <button onClick={editingTaps ? saveTaps : startEditTaps} disabled={saving} className="btn-primary">
              {saving ? "Saving…" : editingTaps ? "Save Taps" : "Configure Taps"}
            </button>
          )}
          {editingTaps && (
            <button onClick={() => setEditingTaps(false)} className="btn-secondary">
              Cancel
            </button>
          )}
        </div>
      </div>

      {err && <p className="text-sm text-danger mb-3">{err}</p>}

      {view === "shrinkage" && (
        <DraftTrendView
          title="Draft loss"
          subtitle="Lower is better"
          endpoint="/api/taproom/draft-shrinkage"
          queryKey={queryKeys.taproom.draftShrinkage}
          mode="mean"
          unit="fl oz"
          chartTitle={(g) => `Average loss per keg, by ${g} (fl oz)`}
          defaultGrouping="week"
          defaultRange="90"
          summaryColumns={SHRINKAGE_COLUMNS}
          overallLabel="All beers"
          emptyText="No keg replacements recorded in this range."
          lines={{
            endpoint: "/api/taproom/draft-shrinkage/lines",
            queryKey: queryKeys.taproom.draftShrinkageLines,
            valueLabel: "Lost (fl oz)",
            formatValue: (v) => `${Math.round(v).toLocaleString()} oz`,
          }}
        />
      )}

      {/* ── Kegs that went on without a ring ──────────────────────────────────
          The amber accent box is the house caution pattern — there is no
          `warning` tone in this app.

          This is the one thing the tap cards cannot show. Assigning a beer to a
          tap makes the card read correctly and starts attributing pours, but
          books no inventory: only the Draft Restock ring draws the keg out of
          cold storage and puts it on the excise record. The two are
          indistinguishable on screen, which is why the FIRST keg on a newly
          assigned tap is the one that goes missing. Named per tap, with the
          remedy, because "something is off" is not actionable at 4pm on a
          Friday. */}
      {view === "taps" && bookingGaps.length > 0 && (
        <Banner tone="accent" className="mb-4">
          {/* Counted by TAP, not by finding — one tap can raise two (an unbooked
              keg AND no keg left to draw), and "6 taps" over five taps is the
              kind of small wrongness that makes an operator stop trusting the
              rest of the number. */}
          <p className="font-semibold">
            {onlyDue
              ? (gapTapCount === 1
                ? "One tap needs its next swap rung"
                : `${gapTapCount} taps need their next swap rung`)
              : (gapTapCount === 1
                ? "One tap is not booking its kegs"
                : `${gapTapCount} taps are not booking their kegs`)}
          </p>
          <ul className="mt-1.5 space-y-1">
            {bookingGaps.map((g, i) => (
              <li key={`${g.tapNumber}-${g.kind}-${i}`} className="leading-snug">
                <span className="font-medium">
                  Tap {g.tapNumber}
                  {g.beerName ? ` · ${g.beerName}` : ""}
                </span>{" "}
                — {g.detail}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs">
            Ring <span className="font-medium">Draft Restock</span>{" "}in Square every time a keg goes on — assigning a beer here doesn&rsquo;t book it.
          </p>
        </Banner>
      )}

      {/* ── Tap count editor ── */}
      {editingTaps && (
        <div className="mb-4 flex items-center gap-3 p-3 rounded-lg bg-surface border border-line-strong">
          <label className="text-xs text-secondary whitespace-nowrap">Number of taps:</label>
          <input
            type="number" inputMode="decimal" min="1" max="32" className="inp w-20 text-center"
            value={tapCountInput}
            onChange={(e) => setTapCountInput(e.target.value)}
          />
        </div>
      )}

      {/* ── Draft Restock mapping + Square setup explainer ── */}
      {editingTaps && (
        <div className="mb-6 p-4 rounded-lg bg-surface border border-line-strong space-y-3">
          <h3 className="text-sm font-semibold text-strong">
            Pick which Square Draft Restock line belongs to each tap.
          </h3>

          {/* Square setup explainer */}
          <details className="text-xs rounded-md border border-line bg-canvas/40 px-3 py-2">
            <summary className="cursor-pointer text-secondary font-medium select-none">
              How to set up the Square line item
            </summary>
            <ol className="mt-2 ml-4 list-decimal space-y-1 text-muted leading-relaxed">
              <li>In Square, create one item named <span className="text-body">Draft Restock</span> (or similar), priced <span className="text-body">$0.00</span>.</li>
              <li>Add one <span className="text-body">variation per tap</span>, named so the tap number is clear — e.g. <span className="text-body">&ldquo;Tap 1&rdquo;, &ldquo;Tap 2&rdquo;…</span></li>
              <li>Leave <span className="text-body">inventory tracking off</span> for this item — it&rsquo;s a swap marker, not stock.</li>
              <li>Run <span className="text-body">Sync Catalog</span> (Settings → Square Mappings), then pick the item and map each tap below.</li>
            </ol>
          </details>

          {/* Restock item picker + auto-match */}
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-secondary whitespace-nowrap">Restock item:</label>
            <select
              className="inp-sm w-56"
              value={restockItemId}
              onChange={(e) => setRestockItemId(e.target.value)}
            >
              <option value="">— select Square item —</option>
              {catalogItems.map((it) => (
                <option key={it.item_id} value={it.item_id}>{it.item_name}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={autoMatchRestock}
              disabled={!restockItemId || restockVariations.length === 0}
              className="btn-secondary"
            >
              Auto-match by tap #
            </button>
            <button
              type="button"
              onClick={autoMapKegs}
              className="btn-secondary"
            >
              Auto-map kegs
            </button>
          </div>
        </div>
      )}

      {/* ── Tap grid ── */}
      {view !== "taps" ? null : isPending ? (
        <p className="text-faint text-sm py-10 text-center">Loading tap data from Square…</p>
      ) : (
        // Two cards across on a phone: eight taps were ~1,500px of scrolling one
        // per row. Editing needs the width for its selects, so it stays one-up.
        <div className={`grid ${editingTaps ? "grid-cols-1" : "grid-cols-2 max-sm:gap-2"} sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 mb-8`}>
          {tapsToRender.map((tapNum) => {
            const tap = stats?.taps.find((t) => t.tap_number === tapNum);
            const edit = getTapEdit(tapNum);
            const isRetired = tap?.metrics?.is_retired ?? false;
            const daysLeft = tap?.metrics
              ? daysUntilEmpty(tap.metrics.current_bbl, tap.metrics.daily_bbl)
              : null;
            // Three-tier urgency by days remaining: good → low → critical.
            // A retired tap keeps its normal good/low coloring while it still
            // has beer and only greys out (dashed "retired" style) once it hits
            // critical (empty / ≤3 days) — a retired keg is meant to blow, not
            // be reordered. An unassigned slot stays neutral "none".
            // A tap with beer on hand but no pours yet has no rate to forecast
            // from (daysLeft null) — that is "fresh", not critical; only a null
            // forecast with nothing left on tap is truly critical.
            const hasBeer = (tap?.metrics?.current_fl_oz ?? 0) > 0;
            const urgency: DraftUrgency =
              !tap?.recipe_id                      ? "none"
              : daysLeft === null && hasBeer       ? "fresh"
              : daysLeft === null || daysLeft <= 3 ? (isRetired ? "retired" : "critical")
              : daysLeft <= 7                      ? "low"
              : "good";

            // Shared data-category palette (see categoryStyles.ts) — exempt from
            // token migration per UI_STANDARD.
            const cardCls = DRAFT_URGENCY_CARD;
            const badgeCls = DRAFT_URGENCY_BADGE;
            const badgeLabel = DRAFT_URGENCY_LABEL;
            const daysLeftCls = DRAFT_URGENCY_DAYS_TEXT[urgency];

            return (
              <div
                key={tapNum}
                className={`rounded-lg border p-2.5 sm:p-3 flex flex-col gap-2 min-w-0 transition-colors ${cardCls[urgency]}`}
              >
                {/* Tap number + urgency badge */}
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="text-xs font-semibold text-muted uppercase tracking-wider flex items-center gap-1">
                    Tap {tapNum}
                    {!editingTaps && restockMappedTaps.has(tapNum) && (
                      <span
                        title="Draft Restock line item mapped — keg swaps auto-recount this tap"
                        className="text-accent-soft normal-case tracking-normal"
                      >
                        ⟳
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {isRetired && (
                      <span className="text-xs px-1.5 py-0.5 rounded border border-line-strong text-muted uppercase tracking-wide">
                        Retired
                      </span>
                    )}
                    {badgeLabel[urgency] && (
                      <span className={`text-xs px-1.5 py-0.5 rounded border font-medium ${badgeCls[urgency]!.wrap} ${badgeCls[urgency]!.text}`}>
                        {badgeLabel[urgency]}
                      </span>
                    )}
                  </div>
                </div>

                {/* Recipe assignment */}
                {editingTaps ? (
                  <div className="space-y-2">
                    <div className="space-y-1">
                      <label className="block text-xs text-secondary">Beer on this tap</label>
                      <select
                        className="inp-sm w-full"
                        value={edit.recipe_id}
                        onChange={(e) => setTapEdit(tapNum, "recipe_id", e.target.value)}
                      >
                        <option value="">— empty tap —</option>
                        {draftRecipes.map((r) => (
                          <option key={r.id} value={r.id}>{r.beer_name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-secondary">Tap label (optional)</label>
                      <input
                        className="inp-sm w-full"
                        placeholder="e.g. House lager"
                        value={edit.label}
                        onChange={(e) => setTapEdit(tapNum, "label", e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs text-secondary">Restock line</label>
                      <select
                        className="inp-sm w-full disabled:opacity-40"
                        value={edit.restock_variation_id}
                        disabled={!restockItemId}
                        title={restockItemId ? "Square Draft Restock variation for this tap" : "Pick the restock item above first"}
                        onChange={(e) => setTapEdit(tapNum, "restock_variation_id", e.target.value)}
                      >
                        <option value="">— restock variation —</option>
                        {restockVariations.map((v) => (
                          <option key={v.variation_id} value={v.variation_id}>{v.variation_name}</option>
                        ))}
                      </select>
                    </div>
                    {(() => {
                      const kegs = kegOptionsByRecipe.get(edit.recipe_id) ?? [];
                      // "Needs a swap keg" means no keg variation is configured for
                      // this recipe at all — not that cold storage is out of stock
                      // (a short swap still books via a phantom export).
                      const needsKeg = !!edit.recipe_id && kegs.length === 0;
                      return (
                        <div className="space-y-1">
                          {/* The keg's coded volume rides in the option label — it is
                              the recount target, so there is nothing else to show. */}
                          <label className="block text-xs text-secondary">Keg size</label>
                          <select
                            className="inp-sm w-full disabled:opacity-40"
                            value={edit.swap_variation_id}
                            disabled={!edit.recipe_id}
                            title="Keg drained and refilled when this tap's Draft Restock is rung"
                            onChange={(e) => setTapEdit(tapNum, "swap_variation_id", e.target.value)}
                          >
                            <option value="">— keg size —</option>
                            {kegs.map((k) => (
                              <option key={k.variation_id} value={k.variation_id}>{kegOptionLabel(k)}</option>
                            ))}
                          </select>
                          {needsKeg && (
                            <p className="text-xs text-danger">No keg configured for this beer</p>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ) : (
                  <div>
                    {tap?.beer_name ? (
                      <p className="text-sm font-medium text-primary">{tap.beer_name}</p>
                    ) : (
                      <p className="text-sm text-faint italic">Empty</p>
                    )}
                    {tap?.label && <p className="text-xs text-muted">{tap.label}</p>}
                    {/* The keg size this tap is set to — what the next Draft
                        Restock ring pulls from cold storage and refills to. */}
                    {tap?.recipe_id && (() => {
                      const cfg = configByTap.get(tapNum);
                      const keg = (kegOptionsByRecipe.get(tap.recipe_id) ?? [])
                        .find((k) => k.variation_id === cfg?.swap_variation_id);
                      const vol = cfg?.swap_volume_fl_oz ?? null;
                      if (!cfg?.swap_variation_id) {
                        return <p className="text-xs text-danger mt-0.5">No keg size set</p>;
                      }
                      return (
                        <p className="text-xs text-muted mt-0.5">
                          Keg: <span className="text-body">{keg?.variation_name ?? "—"}</span>
                          {vol != null && <span className="tabular-nums"> · {vol.toLocaleString()} fl oz</span>}
                        </p>
                      );
                    })()}
                    {/* Queued swap: the card deliberately still shows the OUTGOING
                        beer and its real metrics — this is only the hint that a
                        change is staged until the bartender rings the restock. */}
                    {tap?.queued_swap && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <Badge tone="info">→ {tap.queued_swap.to_beer_name} queued</Badge>
                        <span className="text-2xs text-faint">{tap.queued_swap.to_variation_name}</span>
                        {canOperateTaps && <button
                          onClick={() => cancelSwap(tap.queued_swap!.id)}
                          disabled={cancellingSwap === tap.queued_swap.id}
                          className="btn-secondary btn-xxs"
                        >
                          {cancellingSwap === tap.queued_swap.id ? "…" : "Cancel"}
                        </button>}
                      </div>
                    )}
                  </div>
                )}

                {/* Metrics: the two numbers that drive a decision, plus the level
                    on tap. A negative level is a fault and reads as one. */}
                {!editingTaps && tap?.metrics && (
                  <>
                    <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-xs">
                      <div>
                        <span className="text-faint">days left</span>
                        <p className={`tabular-nums font-semibold ${daysLeftCls}`}>
                          {daysLeft !== null ? `~${daysLeft}d` : urgency === "fresh" ? "no pours yet" : "—"}
                        </p>
                      </div>
                      <div>
                        <span className="text-faint">oz / day</span>
                        <p className="text-body tabular-nums">
                          {tap.metrics.daily_fl_oz > 0 ? Math.round(tap.metrics.daily_fl_oz).toLocaleString() : "—"}
                        </p>
                      </div>
                    </div>
                    <div className="text-xs">
                      <span className="text-faint">on tap</span>
                      <p
                        className={`tabular-nums ${tap.metrics.current_fl_oz < 0 ? "text-danger" : "text-body"}`}
                        title={tap.metrics.current_fl_oz < 0 ? "Negative on-tap level — ring a Draft Restock to swap the keg" : undefined}
                      >
                        {tap.metrics.current_fl_oz.toLocaleString()} fl oz · {tap.metrics.current_bbl.toFixed(2)} BBL
                      </p>
                    </div>
                  </>
                )}

                {/* Day-to-day actions. Outside the metrics block so an EMPTY tap
                    — which has no metrics — still offers "Set beer". Everything
                    here queues; the Draft Restock ring is what books it. */}
                {!editingTaps && canOperateTaps && tap && (
                  <div className="flex flex-wrap items-center gap-1.5 self-start">
                    {tap.recipe_id && tap.metrics && (
                      <button
                        onClick={() => toggleRetire(tap.recipe_id!, isRetired)}
                        disabled={retiringSaving === tap.recipe_id}
                        className="btn-secondary btn-xxs"
                      >
                        {retiringSaving === tap.recipe_id ? "…" : isRetired ? "Unretire" : "Mark Retired"}
                      </button>
                    )}
                    {/* Deliberately shown on retired/greyed cards too — a retired
                        tap at critical is exactly the one wanting a swap queued. */}
                    {!tap.queued_swap && (
                      restockMappedTaps.has(tapNum) ? (
                        <>
                          <button onClick={() => openSwap(tapNum, "beer")} className="btn-secondary btn-xxs">
                            {tap.recipe_id ? "Swap beer" : "Set beer"}
                          </button>
                          {tap.recipe_id && (
                            <button onClick={() => openSwap(tapNum, "size")} className="btn-secondary btn-xxs">
                              Change keg size
                            </button>
                          )}
                        </>
                      ) : (
                        // No Draft Restock line means no ring could ever book a
                        // queued change — setup, shown only to who can do it.
                        canSetUpTaps && (
                          <button onClick={startEditTaps} className="btn-secondary btn-xxs">
                            Map Draft Restock line
                          </button>
                        )
                      )
                    )}
                    {/* Needs no Draft Restock line — a trade books nothing, so it
                        is offered on any tap with a keg and no change queued. */}
                    {tap.recipe_id && !tap.queued_swap && (
                      <button onClick={() => openTrade(tapNum)} className="btn-secondary btn-xxs">
                        Trade taps
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ── Swap keg confirm ── */}
      {swapTap != null && (
        <Modal
          title={`${swapMode === "size" ? "Change keg size" : swapSourceTap?.recipe_id ? "Swap beer" : "Set beer"} — Tap ${swapTap}`}
          onClose={closeSwap}
        >
          <form onSubmit={submitSwap} className="space-y-4">
            <p className="text-xs text-muted">
              Takes effect when <span className="text-body font-medium">Draft Restock Tap {swapTap}</span> is rung.
            </p>

            {swapMode === "size" ? (
              <Field label="Beer">
                <p className="text-sm text-body">
                  {swapSourceTap?.beer_name ?? "—"}
                  <span className="text-xs text-muted">
                    {" "}· currently {(kegOptionsByRecipe.get(swapRecipeId) ?? [])
                      .find((k) => k.variation_id === swapSourceConfig?.swap_variation_id)?.variation_name ?? "no keg size set"}
                  </span>
                </p>
              </Field>
            ) : (
              <Field label="Beer going on" required>
                <select
                  className="inp w-full"
                  value={swapRecipeId}
                  required
                  onChange={(e) => { setSwapRecipeId(e.target.value); setSwapKegId(""); }}
                >
                  <option value="">— select beer —</option>
                  {/* The beer already on is not a swap — that is Change keg size. */}
                  {draftRecipes.filter((r) => r.id !== swapSourceTap?.recipe_id).map((r) => (
                    <option key={r.id} value={r.id}>{r.beer_name}</option>
                  ))}
                </select>
              </Field>
            )}

            <Field label={swapMode === "size" ? "New keg size" : "Keg going on"} required>
              <select
                className="inp w-full disabled:opacity-40"
                value={swapKegId}
                required
                disabled={!swapRecipeId}
                onChange={(e) => setSwapKegId(e.target.value)}
              >
                <option value="">— keg size —</option>
                {swapKegChoices.map((k) => (
                  <option key={k.variation_id} value={k.variation_id}>{kegOptionLabel(k)}</option>
                ))}
              </select>
              {swapRecipeId && swapKegChoices.length === 0 && (
                <p className="text-xs text-danger mt-1">
                  {swapSameBeer
                    ? "This beer has no other keg size configured."
                    : "This beer has no keg configured."}
                </p>
              )}
            </Field>

            {/* The residual is Square's calculated on-hand for the outgoing draft
                SKU — the same number the card shows — so no extra fetch. A same-
                beer size change writes nothing off, so it says nothing. */}
            {!swapSameBeer && swapSourceTap?.metrics && swapSourceTap.recipe_id && (
              <Banner tone={outgoingOnOtherTap ? "accent" : "info"}>
                {outgoingOnOtherTap ? (
                  <>
                    {swapSourceTap.beer_name} is also on another tap, so its remaining beer
                    can&rsquo;t be written off here — draft levels are tracked per beer, not per tap.
                  </>
                ) : (
                  <>
                    Writing off ~
                    <span className="tabular-nums font-medium">
                      {Math.max(0, Math.round(swapSourceTap.metrics.current_fl_oz)).toLocaleString()}
                    </span>{" "}
                    fl oz of {swapSourceTap.beer_name} as loss when this is rung.
                  </>
                )}
              </Banner>
            )}

            {swapSourceTap?.recipe_id && !outgoingOnOtherTap && !swapSameBeer && (
              <label className="flex items-start gap-2 text-xs text-body">
                <input
                  type="checkbox"
                  checked={swapRetire}
                  onChange={(e) => setSwapRetire(e.target.checked)}
                  className="mt-0.5"
                />
                <span>Also retire {swapSourceTap.beer_name}</span>
              </label>
            )}

            {/* The one step the app can't do: the Draft Restock line is named
                in Square, and a stale name is how the wrong tap gets rung. */}
            {swapRecipeId && !swapSameBeer && (
              <Banner tone="accent">
                Reminder: when the keg goes on, rename <span className="font-medium">Tap {swapTap}</span>&rsquo;s
                Draft Restock line in Square to{" "}
                <span className="font-medium">
                  {draftRecipes.find((r) => r.id === swapRecipeId)?.beer_name ?? "the new beer"}
                </span>.
              </Banner>
            )}

            {swapError && <Banner>{swapError}</Banner>}

            <ModalActions
              submitting={swapSubmitting}
              onCancel={closeSwap}
              label="Save"
              disabled={!swapRecipeId || !swapKegId}
            />
          </form>
        </Modal>
      )}

      {/* ── Trade taps confirm ── */}
      {tradeTap != null && (
        <Modal title={`Trade taps — Tap ${tradeTap}`} onClose={closeTrade}>
          <form onSubmit={submitTrade} className="space-y-4">
            <p className="text-xs text-muted">
              For a keg that is already pouring and moves to another tap. Takes effect right away —
              no Draft Restock to ring, and nothing is written off.
            </p>

            <Field label="Keg on this tap">
              <p className="text-sm text-body">{tradeSourceTap?.beer_name ?? "—"}</p>
            </Field>

            <Field label="Trade with" required>
              <select
                className="inp w-full"
                value={tradeWith}
                required
                onChange={(e) => setTradeWith(e.target.value)}
              >
                <option value="">— select tap —</option>
                {tradeChoices.map((t) => (
                  <option key={t.tap_number} value={t.tap_number}>
                    Tap {t.tap_number} · {t.beer_name ?? "empty"}
                  </option>
                ))}
              </select>
            </Field>

            {tradeTargetTap && (
              <Banner tone="info">
                {tradeTargetTap.recipe_id ? (
                  <>
                    <span className="font-medium">{tradeSourceTap?.beer_name}</span> moves to Tap {tradeTargetTap.tap_number},
                    and <span className="font-medium">{tradeTargetTap.beer_name}</span> moves to Tap {tradeTap}.
                  </>
                ) : (
                  <>
                    <span className="font-medium">{tradeSourceTap?.beer_name}</span> moves to Tap {tradeTargetTap.tap_number}.
                    Tap {tradeTap} becomes empty.
                  </>
                )}
              </Banner>
            )}

            {/* Same manual step as a beer swap: the lines are named in Square,
                and a stale name is how the wrong tap gets rung next time. */}
            {tradeTargetTap && (
              <Banner tone="accent">
                Reminder: rename the Draft Restock lines for{" "}
                <span className="font-medium">Tap {tradeTap}</span> and{" "}
                <span className="font-medium">Tap {tradeTargetTap.tap_number}</span> in Square to match.
              </Banner>
            )}

            {tradeError && <Banner>{tradeError}</Banner>}

            <ModalActions
              submitting={tradeSubmitting}
              onCancel={closeTrade}
              label="Trade"
              disabled={!tradeWith}
            />
          </form>
        </Modal>
      )}

      {showHelp && <DraftStatsHelp onClose={() => setShowHelp(false)} canSetUpTaps={canSetUpTaps} />}

    </div>
  );
}
