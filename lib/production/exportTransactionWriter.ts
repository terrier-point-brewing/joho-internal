import { SupabaseClient } from "@supabase/supabase-js";
import { computeExciseTaxBreakdown } from "@/lib/production/exciseTax";

export type ExportTransactionStatus = "invoice_required" | "unpaid" | "paid";

/**
 * The initial invoice-lifecycle status for a freshly written export row.
 *
 * Taproom consumption is internal — payment is already collected at the
 * point of sale, so those rows are terminal ('paid') and never enter the
 * invoicing workflow. Every partner channel (distribution / wholesale /
 * contract_brewing) still starts at 'invoice_required'.
 */
export function initialExportStatus(channel: string): ExportTransactionStatus {
  return channel === "taproom" ? "paid" : "invoice_required";
}

/**
 * Whether `batchId` is a purchased (guest beer) placeholder bought TAX-PAID —
 * see brew_batches.purchase_tax_status. Purchased beer received in bond is not:
 * its excise is ours to pay, so it is taxed like beer brewed here.
 */
export async function isTaxPaidPurchaseBatch(supabase: SupabaseClient, batchId: string | null): Promise<boolean> {
  if (!batchId) return false;
  const { data, error } = await supabase
    .from("brew_batches")
    .select("source, purchase_tax_status")
    .eq("id", batchId)
    .maybeSingle();
  if (error) throw new Error(`Could not read the batch's source: ${error.message}`);
  return data?.source === "purchased" && data?.purchase_tax_status === "tax_paid";
}

/**
 * Inserts an export_transactions row plus its export_transaction_taxes children.
 *
 * batchId identifies which batch allocation is being fulfilled — it is NOT a
 * cold-storage depletion pointer. Cold storage is depleted separately via
 * depleteColdStorageInventory (by recipe + variation, oldest-first) and the
 * two operations are intentionally independent.
 *
 * allocationId is explicit (not inferred from batchId) because the regular
 * Ship flow passes the credited allocation's id while ad-hoc exports pass
 * null — there is no allocation to credit.
 */
export async function writeExportTransaction(
  supabase: SupabaseClient,
  params: {
    shipmentId: string;
    batchId: string | null;
    recipeId: string;
    packagingItemId: string;
    /** The packaging variation shipped — the authoritative link, resolved by id downstream. */
    variationId: string | null;
    /** The variation's name at ship time. Display only; readers must not key on it. */
    variantLabel: string;
    quantity: number;
    volumeBbl: number;
    channel: string;
    recipientId: string | null;
    recipientName: string | null;
    allocationId: string | null;
    notes?: string | null;
    packagingFormat: string;
    unitsPerPackage: number;
    overAllocation?: boolean;
    sourceRef?: string | null;
    isPhantom?: boolean;
    /**
     * Which consumption kind booked a phantom row (see writePhantomExport).
     * Only meaningful alongside `isPhantom`; null on every regular shipment.
     */
    phantomOrigin?: "draft_swap" | "keg_sale" | "can_sale" | null;
    /**
     * Canning packaging loss % inherited from the run that filled these cans, so
     * a Packaging Materials invoice line bills the same container/lid/label
     * quantity that was physically consumed. 0 for kegs and for runs with no loss.
     */
    packagingLossPct?: number;
    /**
     * Stock shipped with no commitment behind it. Distinct from a null
     * `allocationId`, which taproom consumption, over-deliveries and revision
     * reversals also carry — this says the shipment was CREATED ad-hoc, which is
     * what tells an invoice that no ingredient deposit was collected up front.
     */
    isAdHoc?: boolean;
    /** Credited a contract allocation whose deposit was not yet paid at ship time. */
    shippedBeforeDeposit?: boolean;
  }
): Promise<string> {
  // Purchased (guest) beer bought TAX-PAID had its excise paid by the brewery
  // that made it. Draining it is a sale, not a removal from our bond, so no
  // excise is computed or billed on the row. The row itself is still written:
  // it is what depletes cold storage and what Square sold. Purchased beer
  // received IN BOND is the opposite — the tax is ours — and is taxed here
  // like house beer. The DB trigger stamps `is_tax_paid_purchase` from the
  // same batch field, so the TTB / NC reads agree even if this lookup were
  // ever skipped.
  const taxPaid = await isTaxPaidPurchaseBatch(supabase, params.batchId);
  const taxBreakdown = taxPaid ? [] : await computeExciseTaxBreakdown(supabase, params.volumeBbl);
  const totalExciseTaxUsd = Math.round(taxBreakdown.reduce((s, t) => s + t.amountUsd, 0) * 100) / 100;

  const { data: exportTx, error: exTxErr } = await supabase
    .from("export_transactions")
    .insert({
      shipment_id: params.shipmentId,
      batch_id: params.batchId,
      recipe_id: params.recipeId,
      allocation_id: params.allocationId,
      packaging_item_id: params.packagingItemId,
      variation_id: params.variationId,
      variant_label: params.variantLabel,
      quantity: params.quantity,
      packaging_format: params.packagingFormat,
      units_per_package: params.unitsPerPackage,
      volume_bbl: Math.round(params.volumeBbl * 10000) / 10000,
      channel: params.channel,
      status: initialExportStatus(params.channel),
      recipient_id: params.recipientId,
      recipient_name: params.recipientName,
      total_excise_tax_usd: totalExciseTaxUsd,
      source_transfer_id: null,
      source_ref: params.sourceRef ?? null,
      notes: params.notes ?? null,
      over_allocation: params.overAllocation ?? false,
      is_phantom: params.isPhantom ?? false,
      phantom_origin: params.phantomOrigin ?? null,
      packaging_loss_pct: params.packagingLossPct ?? 0,
      is_ad_hoc: params.isAdHoc ?? false,
      shipped_before_deposit: params.shippedBeforeDeposit ?? false,
    })
    .select("id")
    .single();
  if (exTxErr) throw new Error(exTxErr.message);

  if (taxBreakdown.length > 0) {
    const { error: taxErr } = await supabase.from("export_transaction_taxes").insert(
      taxBreakdown.map((t) => ({
        export_transaction_id: exportTx.id,
        excise_tax_rate_id: t.rateId,
        tax_name: t.name,
        unit: t.unit,
        rate_usd: t.rateUsd,
        amount_usd: t.amountUsd,
      }))
    );
    if (taxErr) throw new Error(taxErr.message);
  }

  return exportTx.id;
}
