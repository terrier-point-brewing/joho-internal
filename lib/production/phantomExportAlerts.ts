import { SupabaseClient } from "@supabase/supabase-js";
import { BBL_TO_FL_OZ } from "@/lib/constants/production";
import type { PhantomOrigin } from "@/lib/production/writePhantomExport";
import { planTransform, type PhantomTransformPlan } from "@/lib/production/phantomTransformPlan";

/**
 * Phantom-export alerts: taproom bookings that carried barrel excise with no
 * cold-storage stock to deduct. Each open alert is an `export_transactions` row
 * with `is_phantom = true` and `alert_acknowledged_at IS NULL`.
 *
 * NOT all of these are draft swaps, and this module used to assume they were.
 * `recordTaproomConsumption` books draft swaps, keg sales and can sales through
 * one path, so a wholesale keg sale that outran cold storage produced a phantom
 * indistinguishable from a keg drained off a tap — and was then listed as a
 * "draft swap" with a tap number attached to it. `phantom_origin` (see the
 * 20260930090000 migration) carries the kind, and `origin` on the alert exposes
 * it so each kind can be presented and reconciled on its own terms. A tap
 * number is resolved for draft swaps only; nothing else drains a tap.
 *
 * `export_transactions` does not store `variation_id` (see
 * `exportInvoicePreview.ts`'s buildProductLines for the established
 * precedent), so an alert's `variationId` is resolved from
 * `recipe_packaging_variations` → `packaging_variations` on
 * (recipe_id, container_id = packaging_item_id, format = packaging_format).
 * `tapNumber` is resolved from `tap_assignments` on
 * (recipe_id, swap_variation_id). `variationName` rides directly on
 * `export_transactions.variant_label`.
 */

export interface PhantomAlert {
  exportTransactionId: string;
  recipeId: string;
  beerName: string;
  /**
   * Which consumption kind booked this row. Null only on a legacy row the
   * backfill could not resolve to a container; treated as unclassified rather
   * than silently folded into draft swaps.
   */
  origin: PhantomOrigin | null;
  /** Draft swaps only — a sale drains no tap. */
  tapNumber: number | null;
  variationId: string;
  variationName: string;
  /**
   * Container type the row was booked against ("keg", "can", …). The match rule
   * below is scoped to it: a keg resolves against kegs and a can against cans.
   * Null when the container could not be read.
   */
  containerType: string | null;
  quantityKegs: number;
  volumeBbl: number;
  exciseUsd: number;
  occurredAt: string;
}

export interface EligibleLot {
  variationId: string;
  variationName: string;
  batchId: string;
  batchCode: string;
  onHand: number;
}

/**
 * A lot of the right container type that CANNOT resolve the alert, and why.
 * Rendered so an operator sees what cold storage actually holds instead of an
 * empty picker — "nothing matches" and "nothing is here" look identical
 * otherwise, and only one of them is fixable by moving stock around.
 */
export interface AlternativeLot {
  variationName: string;
  batchCode: string;
  onHand: number;
  reason: "different_size" | "not_enough";
}

/**
 * Max per-unit volume gap (fl oz) for a lot to count as the "same size" as a
 * booked row. Keg sizes (661 / 992 / 1984 fl oz) and can pack tiers are far
 * enough apart that a few fl oz of rounding never bleeds across sizes.
 *
 * Flat, and generous, because this compares ONE unit against one booked size —
 * it can afford to be. The other consumer of whole-fl-oz rounding,
 * previewTransform, has to scale its slack with unit count instead, since a
 * transform compares n units against m; see
 * VOLUME_ROUNDING_SLACK_PER_UNIT_FL_OZ. Same underlying fact, different shape.
 *
 * When no lot matches here, the operator's route is to transform stock into the
 * right shape first — which is exactly why that transform has to permit a
 * build-up.
 */
export const SWAP_VOLUME_TOLERANCE_FL_OZ = 5;

/** Per-unit volume (fl oz) a phantom booked: total BBL / units × fl oz per BBL. */
export function phantomPerUnitFlOz(volumeBbl: number, units: number): number {
  return units > 0 ? (volumeBbl / units) * BBL_TO_FL_OZ : 0;
}

interface PhantomTxRow {
  id: string;
  recipe_id: string;
  packaging_item_id: string;
  packaging_format: string | null;
  variant_label: string;
  quantity: number;
  volume_bbl: number;
  total_excise_tax_usd: number;
  created_at: string;
  phantom_origin: PhantomOrigin | null;
  recipes: { beer_name: string } | null;
}

interface RecipeVariationRow {
  recipe_id: string;
  variation_id: string;
  packaging_variations: { id: string; container_id: string; format: string | null } | null;
}

interface ColdStorageLotRow {
  id: string;
  recipe_id: string;
  batch_id: string;
  variation_id: string;
  quantity_on_hand: number;
  brew_batches: { batch_number: string } | null;
  packaging_variations: {
    name: string;
    total_volume_fl_oz: number | null;
    container: { type: string } | null;
  } | null;
}

/** Open, unacknowledged phantom alerts (the in-app list). */
export async function fetchOpenPhantomAlerts(supabase: SupabaseClient): Promise<PhantomAlert[]> {
  const { data, error } = await supabase
    .from("export_transactions")
    .select(
      "id, recipe_id, packaging_item_id, packaging_format, variant_label, quantity, volume_bbl, total_excise_tax_usd, created_at, phantom_origin, recipes(beer_name)",
    )
    .eq("is_phantom", true)
    .is("alert_acknowledged_at", null)
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as unknown as PhantomTxRow[];

  // Container type per booked row, read in one plain query rather than a
  // PostgREST embed — export_transactions reaches packaging_items through a
  // column this table also uses for other purposes, and a disambiguated embed
  // is exactly the shape that has thrown PGRST200 here before.
  //
  // Every lookup below is one query for the whole list. They used to run per
  // alert, one after another, so the list got slower with every open alert —
  // and this list is re-read after every resolve and dismiss.
  const recipeIds = [...new Set(rows.map((r) => r.recipe_id).filter(Boolean))];
  const swapRecipeIds = [
    ...new Set(rows.filter((r) => r.phantom_origin === "draft_swap").map((r) => r.recipe_id).filter(Boolean)),
  ];
  const [containerTypeById, recipeVariations, taps] = await Promise.all([
    fetchContainerTypes(supabase, [...new Set(rows.map((r) => r.packaging_item_id).filter(Boolean))]),
    fetchRecipeVariations(supabase, recipeIds),
    fetchTapAssignments(supabase, swapRecipeIds),
  ]);

  const alerts: PhantomAlert[] = [];
  for (const row of rows) {
    const variationId = matchSwapVariationId(recipeVariations, {
      recipeId: row.recipe_id,
      containerId: row.packaging_item_id,
      format: row.packaging_format,
    });
    // A tap number only means something for a swap. Resolving it for a sale
    // invented an association — the lookup matches on (recipe, swap variation),
    // so any keg sale of a beer that happens to be on tap picked up that tap's
    // number and read as if the tap had been drained.
    const tapNumber =
      row.phantom_origin === "draft_swap"
        ? matchTapNumber(taps, row.recipe_id, variationId)
        : null;
    alerts.push({
      exportTransactionId: row.id,
      recipeId: row.recipe_id,
      beerName: row.recipes?.beer_name ?? "",
      origin: row.phantom_origin,
      containerType: containerTypeById.get(row.packaging_item_id) ?? null,
      tapNumber,
      variationId,
      variationName: row.variant_label,
      quantityKegs: row.quantity,
      volumeBbl: row.volume_bbl,
      exciseUsd: row.total_excise_tax_usd,
      occurredAt: row.created_at,
    });
  }
  return alerts;
}

/** id → container type for the given packaging_items. */
async function fetchContainerTypes(
  supabase: SupabaseClient,
  containerIds: string[],
): Promise<Map<string, string>> {
  const byId = new Map<string, string>();
  if (containerIds.length === 0) return byId;
  const { data, error } = await supabase
    .from("packaging_items")
    .select("id, type")
    .in("id", containerIds);
  if (error) throw new Error(error.message);
  for (const r of (data ?? []) as { id: string; type: string | null }[]) {
    if (r.type) byId.set(r.id, r.type);
  }
  return byId;
}

/**
 * Resolve the swap packaging variation for a phantom row via its container +
 * format. `export_transactions` stores no `variation_id`, so it is derived
 * from `recipe_packaging_variations` on (recipe_id, container_id, format).
 * Shared by the alert list and the reconcile path. Returns "" when unresolved.
 */
export async function resolveSwapVariationId(
  supabase: SupabaseClient,
  { recipeId, containerId, format }: { recipeId: string; containerId: string; format: string | null },
): Promise<string> {
  const rows = await fetchRecipeVariations(supabase, [recipeId]);
  return matchSwapVariationId(rows, { recipeId, containerId, format });
}

async function fetchRecipeVariations(supabase: SupabaseClient, recipeIds: string[]): Promise<RecipeVariationRow[]> {
  if (recipeIds.length === 0) return [];
  const { data, error } = await supabase
    .from("recipe_packaging_variations")
    .select("recipe_id, variation_id, packaging_variations(id, container_id, format)")
    .in("recipe_id", recipeIds);
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as RecipeVariationRow[];
}

function matchSwapVariationId(
  rows: RecipeVariationRow[],
  { recipeId, containerId, format }: { recipeId: string; containerId: string; format: string | null },
): string {
  const match = rows.find(
    (rv) =>
      rv.recipe_id === recipeId &&
      rv.packaging_variations?.container_id === containerId &&
      rv.packaging_variations?.format === format,
  );
  return match?.variation_id ?? "";
}

interface TapAssignmentRow {
  recipe_id: string;
  swap_variation_id: string | null;
  tap_number: number | null;
}

async function fetchTapAssignments(supabase: SupabaseClient, recipeIds: string[]): Promise<TapAssignmentRow[]> {
  if (recipeIds.length === 0) return [];
  const { data, error } = await supabase
    .from("tap_assignments")
    .select("recipe_id, swap_variation_id, tap_number")
    .in("recipe_id", recipeIds);
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as TapAssignmentRow[];
}

/** The tap this swap variation drains, or null if not assigned to a tap. */
function matchTapNumber(rows: TapAssignmentRow[], recipeId: string, variationId: string): number | null {
  if (!variationId) return null;
  return rows.find((t) => t.recipe_id === recipeId && t.swap_variation_id === variationId)?.tap_number ?? null;
}

/**
 * Cold-storage lots of the alert's recipe, split into those that can resolve it
 * and those that cannot.
 *
 * A lot is ELIGIBLE when it is the same container type the row was booked
 * against, holds the SAME per-unit volume (so excise/volume stay valid — they
 * are never recomputed), and has enough on hand to cover the whole row. As
 * before, *every* same-size variation the recipe holds is offered, so a
 * mislinked booked variation is still resolvable against the stock physically
 * drawn.
 *
 * Previously this was keg-only, which meant a can sale that outran cold storage
 * could never be resolved — not even when the exact matching 4-packs were
 * sitting in cold storage — because cans were filtered out before any of the
 * other rules ran. The rules themselves are unchanged; they simply are no
 * longer scoped to one container type.
 *
 * Everything of the right container type that fails a rule comes back as an
 * ALTERNATIVE with the reason, so the UI can say what is actually on hand.
 * Reconciliation still demands an exact match — the fix for a near-miss is to
 * put the right stock in cold storage first, not to relax the rule.
 */
export async function fetchLotOptions(supabase: SupabaseClient, alert: PhantomAlert): Promise<LotOptions> {
  const [options] = await fetchLotOptionsForAlerts(supabase, [alert]);
  return options;
}

export interface LotOptions {
  eligible: EligibleLot[];
  alternatives: AlternativeLot[];
  transforms: PhantomTransformPlan[];
}

/** fetchLotOptions for a whole list, in input order, for two queries in total. */
export async function fetchLotOptionsForAlerts(supabase: SupabaseClient, alerts: PhantomAlert[]): Promise<LotOptions[]> {
  if (alerts.length === 0) return [];
  const [{ data, error }, targets] = await Promise.all([
    supabase
      .from("cold_storage_inventory")
      .select(
        "id, recipe_id, batch_id, variation_id, quantity_on_hand, brew_batches(batch_number), packaging_variations(name, total_volume_fl_oz, container:packaging_items!packaging_variations_container_id_fkey(type))",
      )
      .in("recipe_id", [...new Set(alerts.map((a) => a.recipeId))]),
    fetchTargetVariations(supabase, [...new Set(alerts.map((a) => a.variationId).filter(Boolean))]),
  ]);
  if (error) throw new Error(error.message);
  const lots = (data ?? []) as unknown as ColdStorageLotRow[];
  return alerts.map((alert) =>
    sortLotsForAlert(
      alert,
      lots.filter((l) => l.recipe_id === alert.recipeId),
      targets.get(alert.variationId) ?? null,
    ),
  );
}

function sortLotsForAlert(alert: PhantomAlert, rows: ColdStorageLotRow[], target: TargetVariation | null): LotOptions {
  const perUnit = phantomPerUnitFlOz(alert.volumeBbl, alert.quantityKegs);

  const eligible: EligibleLot[] = [];
  const alternatives: AlternativeLot[] = [];
  const transforms: PhantomTransformPlan[] = [];

  for (const r of rows) {
    const pv = r.packaging_variations;
    // Unknown container type can't be matched against; a booked row with no
    // container type can't be matched at all.
    if (!pv?.container?.type || pv.container.type !== alert.containerType) continue;

    const variationName = pv.name ?? "";
    const batchCode = r.brew_batches?.batch_number ?? "";
    const onHand = Number(r.quantity_on_hand);

    const sameSize =
      pv.total_volume_fl_oz != null &&
      Math.abs(Number(pv.total_volume_fl_oz) - perUnit) <= SWAP_VOLUME_TOLERANCE_FL_OZ;
    if (!sameSize) {
      alternatives.push({ variationName, batchCode, onHand, reason: "different_size" });
      // Wrong shape is not necessarily a dead end: a case of cans can become
      // the cans that were rung. Offered as a PROPOSAL only — see
      // phantomTransformPlan for why nothing here happens on its own.
      if (target) {
        const plan = planTransform({
          lotId: r.id,
          lotVariationId: r.variation_id,
          lotVariationName: variationName,
          lotVolumeFlOz: Number(pv.total_volume_fl_oz ?? 0),
          onHand,
          batchId: r.batch_id,
          batchCode,
          targetVariationId: target.id,
          targetVariationName: target.name,
          targetVolumeFlOz: target.volumeFlOz,
          unitsNeeded: alert.quantityKegs,
        });
        if (plan) transforms.push(plan);
      }
      continue;
    }
    if (onHand < alert.quantityKegs) {
      alternatives.push({ variationName, batchCode, onHand, reason: "not_enough" });
      continue;
    }

    eligible.push({
      variationId: r.variation_id,
      variationName,
      batchId: r.batch_id,
      batchCode,
      onHand,
    });
  }

  return { eligible, alternatives, transforms };
}

/**
 * The variations a transform has to produce: the ones the rows were booked
 * against, by id. The STORED volume drives the plan's maths, not the excise-derived per-unit
 * figure — the transform is checked against `packaging_variations` by the
 * database, so the plan has to be computed from the same numbers.
 */
async function fetchTargetVariations(
  supabase: SupabaseClient,
  variationIds: string[],
): Promise<Map<string, TargetVariation>> {
  const byId = new Map<string, TargetVariation>();
  if (variationIds.length === 0) return byId;
  const { data, error } = await supabase
    .from("packaging_variations")
    .select("id, name, total_volume_fl_oz")
    .in("id", variationIds);
  if (error) throw new Error(error.message);
  for (const row of (data ?? []) as { id: string; name: string; total_volume_fl_oz: number | null }[]) {
    if (row.total_volume_fl_oz == null) continue;
    byId.set(row.id, { id: row.id, name: row.name ?? "", volumeFlOz: Number(row.total_volume_fl_oz) });
  }
  return byId;
}

interface TargetVariation {
  id: string;
  name: string;
  volumeFlOz: number;
}
