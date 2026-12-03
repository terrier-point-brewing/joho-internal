"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "./shared";
import Banner from "@/app/components/ui/Banner";
import ToggleChip from "@/app/components/ui/ToggleChip";
import PackagingMaterialsBreakdownModal from "./PackagingMaterialsBreakdownModal";
import IngredientDepositBreakdownModal from "./IngredientDepositBreakdownModal";
import { SquareCatalogSelect, SquareDiscountSelect } from "@/app/components/SquareCatalogSelect";
import { useInvoicePreview, useExportSquareCatalogQuery } from "../hooks/queries";
import type { SquareCatalogOptions } from "../types";
import type { ConversionDepositOption, ShippedDepositLine } from "@/lib/production/exportIngredientDeposit";
import type { DepositSummaryState } from "@/lib/production/exportInvoicePreview";
import { fmtUsd } from "@/lib/utils/formatting";
import { isIngredientDepositLine } from "@/lib/production/depositLine";
import { diffInvoiceLines, summarizeLineEdits } from "@/lib/production/invoiceLineEdits";
import { crossesExciseTreatmentBoundary } from "@/lib/tax/parties/ncDorBeerExcise/rates";
import FieldGrid from "@/app/components/ui/FieldGrid";

// Channels an export invoice can be billed under (taproom is not invoiceable
// here). Used by the "Bill as" override selector.
const BILL_AS_OPTIONS: { value: string; label: string }[] = [
  { value: "distribution", label: "Distribution" },
  { value: "contract_brewing", label: "Contract Brewing" },
  { value: "wholesale", label: "Wholesale" },
];

/** Deposit states whose shipments are charged a share on this invoice. */
const DEPOSIT_CHARGED = new Set<DepositSummaryState>(["per_shipment", "unpaid", "over_delivery"]);

/** Why each batch is, or is not, charged — a short tag, with the full reason in the tooltip. */
const DEPOSIT_TAG: Record<DepositSummaryState, string> = {
  per_shipment: "Collected per shipment",
  unpaid: "Charged here",
  over_delivery: "Extra charged here",
  paid_up_front: "Paid up front",
  paid_by_shipment: "Paid on earlier invoices",
  written_off: "Waived",
  deposit_invoice_sent: "On its deposit invoice",
  over_covered: "Covered by deposit",
  no_commitment: "No deal behind it",
};
const DEPOSIT_REASON: Record<DepositSummaryState, string> = {
  per_shipment: "Deposit is being collected as the beer ships — this is the share for these shipments.",
  unpaid: "Deposit was never paid up front — this is the share for these shipments.",
  over_delivery: "More beer than the deposit paid for — the extra is charged its own share.",
  paid_up_front: "Deposit was paid up front.",
  paid_by_shipment: "Deposit was collected on earlier invoices and is marked paid.",
  written_off: "Deposit was written off.",
  deposit_invoice_sent: "Owed on its own deposit invoice, which was sent and is not paid yet.",
  over_covered: "Past the booking, but inside the share the up-front deposit paid for.",
  no_commitment: "No commitment behind this beer — add a deposit below if the partner owes one.",
};

interface DraftLineItem {
  id: string;
  description: string;
  quantity: number;
  unitPriceCents: number;
  squareCatalogVariationId: string | null;
  discountCatalogId?: string | null;
  /**
   * A shipped product with no standing Square link (e.g. beer filled into the
   * customer's own kegs, which must never be sellable in the catalog). The
   * operator nominates a substitute Square item for this invoice only; until
   * they do, the line is unpriced and Generate stays disabled.
   */
  needsSquareItem?: boolean;
  exportTransactionId?: string;
  /** Credit the borrowed item's units back to Square after the invoice is sent. */
  restoreInventory?: boolean;
}

/** Kept in step with MAX_CUSTOMER_NOTE_CHARS in the export invoice route. */
const NOTE_MAX_CHARS = 1000;

type CatalogDiscount = SquareCatalogOptions["discounts"][number];

// Estimate what a Square catalog discount takes off a line's subtotal. Square
// computes the authoritative amount on its side; this is only for showing the
// user a running total in the modal.
function estimateDiscountCents(subtotalCents: number, d: CatalogDiscount | undefined): number {
  if (!d || subtotalCents <= 0) return 0;
  if (d.percentage) {
    const pct = parseFloat(d.percentage);
    if (!Number.isNaN(pct)) return Math.round(subtotalCents * (pct / 100));
  }
  if (d.amountCents != null) return Math.min(d.amountCents, subtotalCents);
  return 0;
}

function discountLabel(d: CatalogDiscount): string {
  if (d.percentage) return `${d.name} (${d.percentage}%)`;
  if (d.amountCents != null) return `${d.name} (${fmtUsd(d.amountCents / 100)})`;
  return d.name;
}

export default function InvoicePreviewModal({
  transactionIds,
  onClose,
  onCreated,
}: {
  transactionIds: string[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const [billAsChannel, setBillAsChannel] = useState<string | null>(null);
  const { data, isPending, error: previewError } = useInvoicePreview(transactionIds, billAsChannel);
  // isPending, not isLoading: isLoading is `isPending && isFetching`, so a retry
  // React Query has paused reads as false while there is still no data — the
  // modal would render its body with no line items for a load that never landed.
  // Gated on transactionIds because the preview query is `enabled`-gated, and a
  // disabled query stays pending forever.
  const previewPending = transactionIds.length > 0 && isPending;
  const { data: catalog } = useExportSquareCatalogQuery();
  const [lineItems, setLineItems] = useState<DraftLineItem[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // Line id whose Packaging Materials cost derivation is open in a sub-modal.
  const [breakdownLineId, setBreakdownLineId] = useState<string | null>(null);

  // ── Manual invoice mode ────────────────────────────────────────────────────
  const [invoiceMode, setInvoiceMode] = useState<"square" | "manual">("square");
  const [manualSource, setManualSource] = useState<"quickbooks" | "other">("quickbooks");
  const [manualRef, setManualRef] = useState("");
  const [manualDate, setManualDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [overrideReason, setOverrideReason] = useState("");
  // Customer-visible note carried onto the Square invoice. Square-only: a
  // manually-recorded invoice is raised in QuickBooks, so there is no invoice
  // here for a note to appear on.
  const [customerNote, setCustomerNote] = useState("");

  const effectiveLineItems = lineItems ?? data?.lineItems ?? [];
  // Why the generated lines were edited — required whenever they were.
  const [lineEditReason, setLineEditReason] = useState("");
  const materialBreakdowns = data?.materialBreakdowns ?? {};
  const openBreakdown = breakdownLineId ? materialBreakdowns[breakdownLineId] : undefined;
  const channel = data?.channel ?? null;
  const discountsApply = channel === "distribution" || channel === "wholesale";

  // ── Billing-channel override ────────────────────────────────────────────────
  const shippedChannel = data?.shippedChannel ?? null;
  const isOverride = !!shippedChannel && !!channel && channel !== shippedChannel;
  const crossesExcise = isOverride && shippedChannel != null && channel != null
    && crossesExciseTreatmentBoundary(shippedChannel, channel);

  // ── Catalog lookups ─────────────────────────────────────────────────────────
  const items = useMemo(() => catalog?.items ?? [], [catalog]);
  const discounts = useMemo(() => catalog?.discounts ?? [], [catalog]);

  const variationIndex = useMemo(() => {
    const m = new Map<string, { itemId: string; itemName: string; variationName: string; priceCents: number | null }>();
    for (const it of items) {
      for (const v of it.variations) {
        m.set(v.variationId, {
          itemId: it.itemId,
          itemName: it.itemName,
          variationName: v.variationName,
          priceCents: v.priceCents ?? null,
        });
      }
    }
    return m;
  }, [items]);

  const discountById = useMemo(
    () => new Map(discounts.map((d) => [d.id, d])),
    [discounts]
  );

  // Whether the notice speaks about one shipment or several — the preview flags
  // the selection as a whole, and a multi-row selection can mix the two.
  const isMixedAdHoc = transactionIds.length > 1;

  const defaultDiscount = data?.defaultDiscountCatalogId
    ? discountById.get(data.defaultDiscountCatalogId)
    : undefined;

  // ── Ingredient deposit (manual, contract-brewing only) ────────────────────
  // Not automatic: a shipment that WAS a contract-brewing allocation already
  // paid its deposit up front, so adding this to every contract invoice would
  // charge those partners twice. The operator adds it when a distribution
  // shipment is being re-billed as contract brewing and never paid one.
  const [depositPending, setDepositPending] = useState(false);
  const [depositError, setDepositError] = useState<string | null>(null);
  const [depositWarnings, setDepositWarnings] = useState<string[]>([]);
  // Which shipped batches were made by converting another beer, and which of
  // their bases the operator has said the partner already paid for. Both arrive
  // from the same endpoint the deposit does, so the choices can only ever
  // describe batches actually on this invoice.
  const [conversionOptions, setConversionOptions] = useState<ConversionDepositOption[]>([]);
  const [excludedByBatch, setExcludedByBatch] = useState<Record<string, string[]>>({});
  // The deposit lines this modal put on the invoice, so re-running the
  // calculation replaces them instead of stacking a second charge underneath.
  const [depositLineIds, setDepositLineIds] = useState<string[]>([]);
  // Per-line derivation of each deposit charge, keyed by the line id the route
  // minted — so "How is this calculated?" opens the right one even after the
  // operator edits the description.
  const [depositBreakdowns, setDepositBreakdowns] = useState<Record<string, ShippedDepositLine>>({});
  const [depositBreakdownLineId, setDepositBreakdownLineId] = useState<string | null>(null);
  const openDepositBreakdown = depositBreakdownLineId ? depositBreakdowns[depositBreakdownLineId] : undefined;
  const hasDepositLine = effectiveLineItems.some(isIngredientDepositLine);

  // Allocations behind these shipments whose deposit was never collected — the
  // preview computed this from invoice_paid_at, so unlike the ad-hoc notice it
  // is a fact, not a judgment: the deposit line gets added automatically (still
  // removable). Runs once per preview load; a removed line stays removed.
  // An allocation whose standing deposit invoice was already sent is the one
  // exception: that invoice collects the deposit, so charging it here too would
  // bill the partner twice. Those are noted as outstanding and left alone.
  const allUnpaidDeposits = data?.unpaidDepositAllocations ?? [];
  const unpaidDeposits = allUnpaidDeposits.filter((d) => !d.depositInvoiceSent);
  const awaitingDeposits = allUnpaidDeposits.filter((d) => d.depositInvoiceSent);
  const awaitingTxIds = new Set(awaitingDeposits.flatMap((d) => d.transactionIds));
  // The shipments a deposit line may be computed for — everything selected
  // except those already covered by a sent deposit invoice.
  const depositTxIds = transactionIds.filter((id) => !awaitingTxIds.has(id));
  // Beer shipped beyond every booked deposit on a contract invoice. There is no
  // product line to price it, so it would go out for packaging fees alone;
  // when no wider deposit line already covers these rows, add one for exactly
  // them.
  const overDeliveryIds = data?.overDeliveryTransactionIds ?? [];
  const depositSummary = data?.depositSummary ?? [];
  // The deposit line currently on the invoice for each batch, if any.
  const depositLineByBatch = new Map(
    effectiveLineItems.flatMap((li) => (depositBreakdowns[li.id] ? [[depositBreakdowns[li.id].batchId, depositBreakdowns[li.id]] as const] : [])),
  );
  const autoDepositRan = useRef(false);
  // The shipments the current deposit lines were computed for.
  const [depositScopeIds, setDepositScopeIds] = useState<string[]>([]);
  useEffect(() => {
    if (autoDepositRan.current) return;
    if (!data || data.channel !== "contract_brewing") return;
    if (hasDepositLine) return;
    // Only the shipments that actually owe a share: those drawn against an
    // unpaid allocation, plus beer beyond every booking. A combined invoice
    // also carries shipments whose deposit was paid up front — one unpaid
    // batch among them must not put a deposit line on all the others.
    const owingIds = [...new Set([...unpaidDeposits.flatMap((d) => d.transactionIds), ...overDeliveryIds])];
    if (owingIds.length > 0) {
      autoDepositRan.current = true;
      void loadIngredientDeposit(excludedByBatch, owingIds);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once when the preview lands.
  }, [data]);

  // Hand edits against what the system generated. Deposit lines this modal
  // added itself are not edits.
  const lineEdits = useMemo(
    () => (data ? diffInvoiceLines(data.lineItems, lineItems ?? data.lineItems, new Set(depositLineIds)) : []),
    [data, lineItems, depositLineIds],
  );
  const needsLineEditReason = lineEdits.length > 0 && !lineEditReason.trim();

  function excludeParam(exclusions: Record<string, string[]>): string {
    const pairs = Object.entries(exclusions).flatMap(([batchId, recipeIds]) =>
      recipeIds.map((recipeId) => `${batchId}:${recipeId}`)
    );
    return pairs.length ? `&exclude=${pairs.join(",")}` : "";
  }

  async function loadIngredientDeposit(exclusions: Record<string, string[]>, onlyIds?: string[]) {
    setDepositPending(true);
    setDepositError(null);
    try {
      const ids = onlyIds && onlyIds.length > 0 ? onlyIds : depositTxIds;
      setDepositScopeIds(ids);
      const res = await fetch(
        `/api/production/export/ingredient-deposit?ids=${ids.join(",")}${excludeParam(exclusions)}`
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Couldn't compute the ingredient deposit");
      const added = (body.lineItems ?? []) as DraftLineItem[];
      setDepositWarnings(body.warnings ?? []);
      setConversionOptions((body.conversionOptions ?? []) as ConversionDepositOption[]);
      if (added.length === 0) {
        setDepositError("No ingredient deposit could be computed for these shipments.");
        return;
      }
      const kept = effectiveLineItems.filter((li) => !depositLineIds.includes(li.id));
      setDepositLineIds(added.map((li) => li.id));
      // Replaced wholesale rather than merged: the previous run's ids are gone
      // from the invoice, so keeping their derivations would leak a stale
      // breakdown behind a line that no longer exists.
      setDepositBreakdowns((body.depositBreakdowns ?? {}) as Record<string, ShippedDepositLine>);
      setDepositBreakdownLineId(null);
      setLineItems([...kept, ...added]);
    } catch (e) {
      setDepositError(e instanceof Error ? e.message : "Couldn't compute the ingredient deposit");
    } finally {
      setDepositPending(false);
    }
  }

  // Excluding a base implies excluding everything above it — the bills nest, so
  // "the partner already paid for the Mule" necessarily means they paid for the
  // Pilsner the Mule was made from. Ticking one box therefore ticks the rest of
  // the chain, and unticking releases only what sits below.
  function toggleExclusion(option: ConversionDepositOption, recipeId: string) {
    const chain = option.ancestors.map((a) => a.recipeId);
    const depth = chain.indexOf(recipeId);
    const current = excludedByBatch[option.batchId] ?? [];
    // A valid selection is always a tail of the chain, so ticking takes
    // everything from here down and unticking takes everything strictly below.
    const next = current.includes(recipeId) ? chain.slice(depth + 1) : chain.slice(depth);
    const exclusions = { ...excludedByBatch, [option.batchId]: next };
    setExcludedByBatch(exclusions);
    // Same shipments the line already covers — re-running must not widen it.
    void loadIngredientDeposit(exclusions, depositScopeIds);
  }

  // ── Line mutations ────────────────────────────────────────────────────────
  function updateLine(id: string, patch: Partial<DraftLineItem>) {
    setLineItems(effectiveLineItems.map((li) => (li.id === id ? { ...li, ...patch } : li)));
  }

  function removeLine(id: string) {
    setLineItems(effectiveLineItems.filter((li) => li.id !== id));
  }

  function addLine() {
    setLineItems([
      ...effectiveLineItems,
      { id: crypto.randomUUID(), description: "", quantity: 1, unitPriceCents: 0, squareCatalogVariationId: null, discountCatalogId: null },
    ]);
  }

  // Picking a Square catalog item fills in the mapped variation, its name, and
  // its catalog price — the way Square's own invoice editor behaves.
  function pickCatalogItem(id: string, variationId: string | null) {
    if (!variationId) {
      updateLine(id, { squareCatalogVariationId: null });
      return;
    }
    const v = variationIndex.get(variationId);
    const line = effectiveLineItems.find((li) => li.id === id);
    updateLine(id, {
      squareCatalogVariationId: variationId,
      // A substitute-item line keeps its drafted description: it names what
      // actually shipped ("Oktoberfest · Fortnight - 1/6 Keg"), which the
      // borrowed catalog item's own name would otherwise erase from the invoice.
      description: line?.needsSquareItem
        ? line.description
        : v ? `${v.itemName}${v.variationName ? ` · ${v.variationName}` : ""}` : line?.description ?? "",
      ...(v?.priceCents != null ? { unitPriceCents: v.priceCents } : {}),
    });
  }

  function applyDefaultDiscountToAll() {
    const discId = data?.defaultDiscountCatalogId;
    if (!discId) return;
    setLineItems(effectiveLineItems.map((li) => ({ ...li, discountCatalogId: discId })));
  }

  function clearAllDiscounts() {
    setLineItems(effectiveLineItems.map((li) => ({ ...li, discountCatalogId: null })));
  }

  // ── Totals ───────────────────────────────────────────────────────────────
  const subtotalCents = effectiveLineItems.reduce((s, li) => s + li.quantity * li.unitPriceCents, 0);
  const discountCents = invoiceMode === "square"
    ? effectiveLineItems.reduce(
        (s, li) => s + estimateDiscountCents(li.quantity * li.unitPriceCents, li.discountCatalogId ? discountById.get(li.discountCatalogId) : undefined),
        0
      )
    : 0;
  const netTotalCents = subtotalCents - discountCents;

  const manualValid = subtotalCents > 0 && effectiveLineItems.length > 0 &&
    (manualSource === "other" || manualRef.trim().length > 0);

  // A shipment drafted without a Square link must be pointed at an item before a
  // Square invoice can be raised — otherwise it would go out as an unpriced
  // custom line. Manual invoices carry no Square catalog identity at all, so the
  // gate doesn't apply there.
  const unlinkedProductLines = invoiceMode === "square"
    ? effectiveLineItems.filter((li) => li.needsSquareItem && !li.squareCatalogVariationId).length
    : 0;

  async function handleCreate() {
    setCreating(true);
    setCreateError(null);
    try {
      if (invoiceMode === "square") {
        const res = await fetch("/api/production/export/invoice", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "generate",
            transactionIds,
            lineItems: effectiveLineItems,
            // Which batch each deposit line covers, so the charge is recorded
            // against the right allocation (per invoice, per drop).
            depositLines: effectiveLineItems
              .filter((li) => depositBreakdowns[li.id])
              .map((li) => ({ lineId: li.id, batchId: depositBreakdowns[li.id].batchId, shippedBbl: depositBreakdowns[li.id].shippedBbl })),
            bill_as_channel: billAsChannel ?? undefined,
            override_reason: isOverride ? overrideReason.trim() : undefined,
            customer_note: customerNote.trim() || undefined,
            line_edits: lineEdits.length > 0 ? lineEdits : undefined,
            line_edit_reason: lineEdits.length > 0 ? lineEditReason.trim() : undefined,
          }),
        });
        if (!res.ok) throw new Error((await res.json()).error ?? "Failed to create invoice");
      } else {
        const res = await fetch("/api/production/export/invoice", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "record",
            transactionIds,
            source: manualSource,
            external_ref: manualRef.trim() || undefined,
            invoice_date: manualDate,
            total_cents: subtotalCents,
            lineItems: effectiveLineItems,
            depositLines: effectiveLineItems
              .filter((li) => depositBreakdowns[li.id])
              .map((li) => ({ lineId: li.id, batchId: depositBreakdowns[li.id].batchId, shippedBbl: depositBreakdowns[li.id].shippedBbl })),
            bill_as_channel: billAsChannel ?? undefined,
            override_reason: isOverride ? overrideReason.trim() : undefined,
            line_edits: lineEdits.length > 0 ? lineEdits : undefined,
            line_edit_reason: lineEdits.length > 0 ? lineEditReason.trim() : undefined,
          }),
        });
        if (!res.ok) throw new Error((await res.json()).error ?? "Failed to record invoice");
      }
      onCreated();
    } catch (e: unknown) {
      setCreateError(e instanceof Error ? e.message : "Error");
    } finally {
      setCreating(false);
    }
  }

  const title = invoiceMode === "square"
    ? `Generate Invoice — ${data?.customerName ?? "…"}`
    : `Manual Invoice — ${data?.customerName ?? "…"}`;

  // Shared so it renders both in the normal body and in the preview-error state —
  // a mixed-channel selection errors until an override is chosen, so the selector
  // must stay reachable to recover from that error.
  const billAsSelector = (
    <div className="space-y-1">
      <label className="block text-xs text-secondary">Bill as</label>
      <select
        className="inp-sm w-56"
        value={billAsChannel ?? shippedChannel ?? ""}
        onChange={(e) => {
          // Rebuild for the new channel — discard edited lines so they can't be
          // billed under the newly-selected channel (a line-item/channel mismatch).
          setBillAsChannel(e.target.value === shippedChannel ? null : e.target.value);
          setLineItems(null);
        }}
      >
        {BILL_AS_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </div>
  );

  return (
    <>
    <Modal title={title} onClose={onClose} extraWide>
      {previewPending ? (
        <p className="text-sm text-muted">Loading line items…</p>
      ) : previewError ? (
        <div className="space-y-4">
          {billAsSelector}
          <Banner tone="danger">
            {previewError instanceof Error ? previewError.message : "Failed to load preview"}
          </Banner>
          <div className="flex justify-end pt-1">
            <button onClick={onClose} className="btn-secondary">Cancel</button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* ── Mode toggle ─────────────────────────────────────────────────── */}
          <div className="flex gap-1">
            <ToggleChip active={invoiceMode === "square"} onClick={() => setInvoiceMode("square")}>
              Via Square
            </ToggleChip>
            <ToggleChip active={invoiceMode === "manual"} onClick={() => setInvoiceMode("manual")}>
              Manual
            </ToggleChip>
          </div>

          {/* ── Bill-as channel override ────────────────────────────────────── */}
          {billAsSelector}

          {isOverride && (
            <>
              <Banner tone="info">
                Shipped as <span className="font-medium">{shippedChannel}</span>; billing as{" "}
                <span className="font-medium">{channel}</span>. The shipment record and excise reporting are unchanged.
              </Banner>
              {crossesExcise && (
                <Banner tone="danger">
                  This shipment is reported to NC DOR as <span className="font-medium">{shippedChannel}</span>.
                  Billing it as <span className="font-medium">{channel}</span> does not change TPB&rsquo;s excise
                  liability — do not add an excise charge unless you also intend to reclassify the shipment for tax reporting.
                </Banner>
              )}
              <div className="space-y-1">
                <label className="text-xs text-secondary">Reason <span className="text-danger">*</span></label>
                <input
                  className="inp-sm w-full"
                  value={overrideReason}
                  placeholder="e.g. Fortnight pumpkin ale — billed contract per agreement"
                  onChange={(e) => setOverrideReason(e.target.value)}
                />
              </div>
            </>
          )}

          {/* ── Ad-hoc shipment notice ───────────────────────────────────────
              Ad-hoc stock left the Export Bay with no commitment behind it, so
              no ingredient deposit was ever collected up front. Whether this
              partner owes one is still a question about their agreement, so
              this points at the button rather than pressing it. */}
          {data?.adHoc && (
            <Banner tone="accent">
              {isMixedAdHoc ? "Some of these shipments were" : "This shipment was"} raised{" "}
              <span className="font-medium">ad-hoc</span> — no commitment behind{" "}
              {isMixedAdHoc ? "them" : "it"}, so no ingredient deposit was collected up front.
              {channel === "contract_brewing"
                ? " Add one below if the batch's ingredients are this partner's to pay for."
                : " Bill as Contract Brewing if the batch's ingredients are this partner's to pay for."}
            </Banner>
          )}

          {/* ── Ingredient deposits, batch by batch ───────────────────────────
              One row per batch on the invoice: charged a share here or not,
              and the reason either way. Replaces three separate notices that
              each described one case and left the other batches unexplained. */}
          {channel === "contract_brewing" && depositSummary.length > 0 && (
            <div className="rounded-lg border border-line bg-surface p-3 space-y-2">
              <p className="text-xs font-medium text-secondary">Ingredient deposits on this invoice</p>
              <ul className="space-y-1.5">
                {depositSummary.map((row, i) => {
                  const charged = DEPOSIT_CHARGED.has(row.state);
                  const line = row.batchId ? depositLineByBatch.get(row.batchId) : undefined;
                  // A batch has one deposit line however many reasons put beer on it.
                  const firstChargedRow = depositSummary.findIndex((r) => r.batchId === row.batchId && DEPOSIT_CHARGED.has(r.state)) === i;
                  return (
                    <li key={`${row.batchId}-${row.state}`} className="flex items-baseline justify-between gap-3 text-xs">
                      <span className="text-body">
                        <span className="font-medium">{row.beerName ?? "Unknown beer"}</span>
                        {row.batchNumber && <span className="text-faint"> · {row.batchNumber}</span>}
                        <span className="text-faint"> · {row.bbl.toFixed(2)} bbl</span>
                        <span className="text-faint" title={DEPOSIT_REASON[row.state]}> · {DEPOSIT_TAG[row.state]}</span>
                      </span>
                      <span className={`shrink-0 tabular-nums ${charged ? "text-body font-medium" : "text-faint"}`}>
                        {!charged
                          ? "Not charged"
                          : line
                            ? firstChargedRow
                              ? `${fmtUsd(line.depositCents / 100)} · ${line.percentage.toFixed(1)}% of the batch`
                              : "In the line above"
                            : depositPending ? "Calculating…" : "Owed — not on this invoice"}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {depositSummary.some((r) => r.state === "per_shipment" || r.state === "unpaid") && (
                <p className="text-xs text-faint">
                  A deposit not paid up front is collected as the beer ships: each invoice charges the share for
                  the beer on it. It is marked paid once the whole booking has shipped and been paid for.
                </p>
              )}
            </div>
          )}

          {/* ── Line edits need a reason ─────────────────────────────────── */}
          {lineEdits.length > 0 && (
            <div className="rounded border border-accent-border bg-accent-muted/30 px-3 py-2 space-y-1.5">
              <p className="text-xs text-accent-soft">
                Lines differ from what was generated: <span className="font-medium">{summarizeLineEdits(lineEdits)}</span>.
                The edit is recorded on the invoice with your reason.
              </p>
              <div className="space-y-1">
                <label className="text-xs text-secondary">Reason <span className="text-danger">*</span></label>
                <input
                  className="inp-sm w-full"
                  value={lineEditReason}
                  placeholder="e.g. agreed rate for this partner; keg cleaning waived"
                  onChange={(e) => setLineEditReason(e.target.value)}
                />
              </div>
            </div>
          )}

          {/* ── Ingredient deposit ─────────────────────────────────────────── */}
          {channel === "contract_brewing" && !hasDepositLine && depositTxIds.length > 0 && (
            <div className="space-y-1">
              <button
                onClick={() => loadIngredientDeposit(excludedByBatch)}
                disabled={depositPending}
                className="btn-secondary"
              >
                {depositPending ? "Calculating…" : "+ Add Ingredient Deposit"}
              </button>
              <p className="text-xs text-faint">
                Charges these shipments their share of each batch&rsquo;s ingredient cost. Only use it for
                beer whose deposit was never paid.
              </p>
            </div>
          )}

          {/* ── Conversion exclusions ──────────────────────────────────────────
              A conversion recipe's bill is complete — Transfusion Pilsner lists
              the Pilsner's grain as well as its own grape juice — so a full-bill
              deposit re-charges malt the base batch already paid for. Only the
              operator knows whether this partner covered that base, so the
              choice is theirs, per batch. */}
          {hasDepositLine && conversionOptions.length > 0 && (
            <div className="rounded-lg border border-line bg-surface p-3 space-y-3">
              <div>
                <p className="text-xs font-medium text-secondary">Converted beer — what has the partner already paid for?</p>
                <p className="text-xs text-faint">
                  Tick a beer to leave its ingredients out of the deposit. Ticking one further up the
                  chain also excludes everything it was made from.
                </p>
              </div>
              {conversionOptions.map((option) => {
                const excluded = excludedByBatch[option.batchId] ?? [];
                return (
                  <div key={option.batchId} className="space-y-1.5">
                    <p className="text-xs text-secondary">
                      {option.beerName}
                      {option.batchNumber && <span className="text-faint"> · {option.batchNumber}</span>}
                    </p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                      {option.ancestors.map((ancestor) => (
                        <label key={ancestor.recipeId} className="flex items-center gap-1.5 text-xs text-body">
                          <input
                            type="checkbox"
                            className="accent-amber-500"
                            checked={excluded.includes(ancestor.recipeId)}
                            disabled={depositPending}
                            onChange={() => toggleExclusion(option, ancestor.recipeId)}
                          />
                          Exclude {ancestor.beerName}
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {depositError && <Banner tone="danger">{depositError}</Banner>}
          {depositWarnings.length > 0 && (
            <Banner tone="accent">
              <ul className="list-disc pl-4 space-y-0.5">
                {depositWarnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </Banner>
          )}

          {/* ── Preview advisories (missing costs, unresolved materials) ──────── */}
          {(data?.warnings?.length ?? 0) > 0 && (
            <Banner tone="accent">
              <ul className="list-disc pl-4 space-y-0.5">
                {data!.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </Banner>
          )}

          {/* ── Manual-only fields ──────────────────────────────────────────── */}
          {invoiceMode === "manual" && (
            <FieldGrid cols={3} phone={1} className="rounded-lg bg-surface border border-line p-3">
              <div className="space-y-1">
                <label className="text-xs text-secondary">Source</label>
                <select
                  value={manualSource}
                  onChange={(e) => setManualSource(e.target.value as "quickbooks" | "other")}
                  className="inp w-full"
                >
                  <option value="quickbooks">QuickBooks</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs text-secondary">
                  {manualSource === "quickbooks" ? <>QB Invoice # <span className="text-danger">*</span></> : "Reference # (optional)"}
                </label>
                <input
                  type="text"
                  value={manualRef}
                  onChange={(e) => setManualRef(e.target.value)}
                  placeholder={manualSource === "quickbooks" ? "e.g. INV-1042" : "e.g. PO-5678"}
                  className="inp w-full"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-secondary">Invoice date</label>
                <input
                  type="date"
                  value={manualDate}
                  onChange={(e) => setManualDate(e.target.value)}
                  className="inp w-full"
                />
              </div>
            </FieldGrid>
          )}

          {/* ── Bulk-discount banner (distribution / wholesale, Square mode) ──── */}
          {invoiceMode === "square" && discountsApply && (
            defaultDiscount ? (
              <Banner tone="info" className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="flex-1 min-w-[12rem]">
                  <span className="font-medium">{discountLabel(defaultDiscount)}</span> is the mapped{" "}
                  {channel === "distribution" ? "bulk" : "wholesale"} discount for this channel. Adjust or
                  remove it per line below, or apply other discounts at your discretion.
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <button onClick={applyDefaultDiscountToAll} className="btn-secondary">
                    Apply to all
                  </button>
                  <button onClick={clearAllDiscounts} className="btn-secondary">
                    Clear all
                  </button>
                </span>
              </Banner>
            ) : (
              <Banner tone="accent">
                No {channel === "distribution" ? "bulk" : "wholesale"} discount is mapped for this channel — set
                one under Export Settings → Service Mappings &amp; Discounts, or pick a discount manually per line.
              </Banner>
            )
          )}

          {/* ── Line items ──────────────────────────────────────────────────── */}
          <div className="space-y-2">
            {effectiveLineItems.map((li) => {
              const mapped = li.squareCatalogVariationId ? variationIndex.get(li.squareCatalogVariationId) : undefined;
              const lineSub = li.quantity * li.unitPriceCents;
              const lineDiscount = invoiceMode === "square" && li.discountCatalogId
                ? estimateDiscountCents(lineSub, discountById.get(li.discountCatalogId))
                : 0;
              const breakdown = materialBreakdowns[li.id];

              return (
                <div key={li.id} className="rounded-lg border border-line p-3 space-y-2.5">
                  {/* Square catalog item picker + remove */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <label className="block text-[11px] uppercase tracking-wide text-muted">Square line item</label>
                      <SquareCatalogSelect
                        items={items}
                        itemId={mapped?.itemId ?? null}
                        variationId={li.squareCatalogVariationId}
                        onChange={(_itemId, variationId) => pickCatalogItem(li.id, variationId)}
                      />
                      {li.needsSquareItem && !li.squareCatalogVariationId ? (
                        <p className="text-[11px] text-danger">
                          No Square link for this shipment — pick the item to bill it against.
                        </p>
                      ) : li.needsSquareItem ? (
                        <>
                          <p className="text-[11px] text-accent">
                            Billed against a substitute item for this invoice only — no mapping is created.
                          </p>
                          <label className="flex items-start gap-1.5 text-[11px] text-secondary">
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={li.restoreInventory !== false}
                              onChange={(e) => updateLine(li.id, { restoreInventory: e.target.checked })}
                            />
                            <span>
                              Add these {li.quantity} back to Square&rsquo;s count after sending — Square deducts the
                              substitute item for units it never held. Untick only if you already counted them in.
                            </span>
                          </label>
                        </>
                      ) : li.squareCatalogVariationId ? (
                        <p className="text-[11px] text-success">
                          ✓ Mapped{mapped ? `: ${mapped.itemName}${mapped.variationName ? ` · ${mapped.variationName}` : ""}` : " to Square catalog"}
                        </p>
                      ) : (
                        <p className="text-[11px] text-muted">Custom line — not linked to a Square catalog item</p>
                      )}
                    </div>
                    <button
                      onClick={() => removeLine(li.id)}
                      className="btn-danger btn-xxs shrink-0"
                      aria-label="Remove line item"
                    >
                      ×
                    </button>
                  </div>

                  {/* Description */}
                  <div className="space-y-1">
                    <label className="block text-[11px] uppercase tracking-wide text-muted">Description</label>
                    <input
                      className="inp-sm w-full"
                      value={li.description}
                      placeholder="Line description shown on the invoice"
                      onChange={(e) => updateLine(li.id, { description: e.target.value })}
                    />
                  </div>

                  {/* Qty / Unit price / Discount / Total */}
                  <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
                    <div className="space-y-1">
                      <label className="block text-[11px] uppercase tracking-wide text-muted">Qty</label>
                      <input
                        type="number" inputMode="numeric" min={0} step="1"
                        className="inp-sm w-16 text-right"
                        value={li.quantity}
                        onChange={(e) => updateLine(li.id, { quantity: Number(e.target.value) })}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[11px] uppercase tracking-wide text-muted">Unit price</label>
                      <input
                        type="number" inputMode="decimal" min={0} step="0.01"
                        className="inp-sm w-24 text-right"
                        value={(li.unitPriceCents / 100).toFixed(2)}
                        onChange={(e) => updateLine(li.id, { unitPriceCents: Math.round(Number(e.target.value) * 100) })}
                      />
                    </div>
                    {invoiceMode === "square" && (
                      <div className="space-y-1">
                        <label className="block text-[11px] uppercase tracking-wide text-muted">Discount</label>
                        <SquareDiscountSelect
                          discounts={discounts}
                          value={li.discountCatalogId ?? null}
                          onChange={(discId) => updateLine(li.id, { discountCatalogId: discId })}
                        />
                      </div>
                    )}
                    <div className="ml-auto text-right space-y-0.5">
                      <label className="block text-[11px] uppercase tracking-wide text-muted">Line total</label>
                      {lineDiscount > 0 ? (
                        <span className="text-sm text-body tabular-nums">
                          <span className="text-faint line-through mr-1.5">{fmtUsd(lineSub / 100)}</span>
                          {fmtUsd((lineSub - lineDiscount) / 100)}
                        </span>
                      ) : (
                        <span className="text-sm text-body tabular-nums">{fmtUsd(lineSub / 100)}</span>
                      )}
                      {breakdown && (
                        <button
                          onClick={() => setBreakdownLineId(li.id)}
                          className="block ml-auto text-2xs text-accent hover:text-accent-soft underline"
                        >
                          How is this calculated?
                        </button>
                      )}
                      {depositBreakdowns[li.id] && (
                        <button
                          onClick={() => setDepositBreakdownLineId(li.id)}
                          className="block ml-auto text-2xs text-accent hover:text-accent-soft underline"
                        >
                          How is this calculated?
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <button onClick={addLine} className="btn-secondary">
            + Add line item
          </button>

          {/* ── Note to the customer ────────────────────────────────────────
              Goes onto the Square invoice itself and the email that carries it,
              so it is the place to say what the line items cannot: that this
              invoice is late, that a shipment was re-billed, that a credit
              follows. Square-only — a manual invoice is raised elsewhere. */}
          {invoiceMode === "square" && (
            <div className="space-y-1">
              <label className="text-xs text-secondary">Note to the customer</label>
              <textarea
                className="inp-sm w-full min-h-16"
                value={customerNote}
                maxLength={NOTE_MAX_CHARS}
                placeholder="e.g. This shipment went out on July 20 and we missed the invoice — apologies for the late bill."
                onChange={(e) => setCustomerNote(e.target.value)}
              />
              <p className="text-[11px] text-faint">
                Appears on the invoice and in the email Square sends.{" "}
                {customerNote.length > 0 && `${customerNote.length}/${NOTE_MAX_CHARS}`}
              </p>
            </div>
          )}

          {/* ── Totals ──────────────────────────────────────────────────────── */}
          <div className="pt-2 border-t border-line space-y-1">
            {discountCents > 0 && (
              <>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-secondary">Subtotal</span>
                  <span className="text-body tabular-nums">{fmtUsd(subtotalCents / 100)}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-secondary">Discounts (est.)</span>
                  <span className="text-success tabular-nums">−{fmtUsd(discountCents / 100)}</span>
                </div>
              </>
            )}
            <div className="flex items-center justify-between">
              <span className="text-sm text-secondary">Total{discountCents > 0 ? " (est.)" : ""}</span>
              <span className="text-sm font-medium text-primary tabular-nums">{fmtUsd(netTotalCents / 100)}</span>
            </div>
            {discountCents > 0 && (
              <p className="text-[11px] text-faint">Square calculates the exact discounted total when the invoice is created.</p>
            )}
          </div>

          {invoiceMode === "manual" && (
            <p className="text-xs text-muted">
              Manual invoices are recorded as <span className="text-body">Unpaid</span> — use &ldquo;Mark Paid&rdquo; once payment is received.
              Square catalog discounts don&rsquo;t apply to manually-recorded invoices.
            </p>
          )}

          {unlinkedProductLines > 0 && (
            <p className="text-xs text-danger">
              {unlinkedProductLines === 1 ? "1 line has" : `${unlinkedProductLines} lines have`} no Square item yet —
              pick one above to price and bill {unlinkedProductLines === 1 ? "it" : "them"}.
            </p>
          )}

          {createError && <p className="text-xs text-danger">{createError}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="btn-secondary" disabled={creating}>Cancel</button>
            <button
              onClick={handleCreate}
              disabled={creating || effectiveLineItems.length === 0 || unlinkedProductLines > 0 || (invoiceMode === "manual" && !manualValid) || (isOverride && !overrideReason.trim()) || needsLineEditReason}
              className="btn-primary"
            >
              {creating
                ? (invoiceMode === "square" ? "Generating…" : "Recording…")
                : (invoiceMode === "square" ? "Generate Invoice" : "Create Manual Invoice")}
            </button>
          </div>
        </div>
      )}
    </Modal>
    {openBreakdown && (
      <PackagingMaterialsBreakdownModal
        breakdown={openBreakdown}
        onClose={() => setBreakdownLineId(null)}
      />
    )}
    {openDepositBreakdown && (
      <IngredientDepositBreakdownModal
        line={openDepositBreakdown}
        onClose={() => setDepositBreakdownLineId(null)}
      />
    )}
    </>
  );
}
