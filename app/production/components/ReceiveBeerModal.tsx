"use client";

import { useMemo, useState } from "react";
import { Modal, Field, ModalActions } from "@/app/components/ui/Modal";
import Banner from "@/app/components/ui/Banner";
import ToggleChip from "@/app/components/ui/ToggleChip";
import { SearchCombobox, type SearchComboboxItem } from "@/components/ui/SearchCombobox";
import { usePackagingVariationsQuery, useRecipePackagingVariationsQuery, useRecipesQuery } from "../hooks/queries";
import type { PackagingVariation } from "../types";

// Record beer bought from another brewery (guest beer) as on hand in cold
// storage. It is NOT a brew: the units land on a purchased placeholder batch
// with volume 0, so produced volume and yields do not move.
//
// Excise depends on how it arrived. In bond (the default): the tax is unpaid
// and becomes ours when the beer ships, exactly like house beer. Tax-paid: the
// brewery that made it already paid, and it never reaches our excise record.
//
// Supplier, cost and date are the operator's record of the delivery
// (beer_receipts). The purchase itself is booked by the expense feed.

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export default function ReceiveBeerModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: () => void;
}) {
  const { data: recipes = [], isPending: recipesLoading } = useRecipesQuery();
  const { data: variations = [] } = usePackagingVariationsQuery();
  const { data: recipeVariations = [] } = useRecipePackagingVariationsQuery();

  const [recipeId, setRecipeId] = useState("");
  const [variationId, setVariationId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [supplier, setSupplier] = useState("");
  const [costUsd, setCostUsd] = useState("");
  const [receivedOn, setReceivedOn] = useState(todayIso);
  const [taxStatus, setTaxStatus] = useState<"in_bond" | "tax_paid">("in_bond");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recipeItems = useMemo<SearchComboboxItem[]>(
    () =>
      [...recipes]
        .sort((a, b) => a.beer_name.localeCompare(b.beer_name))
        .map((r) => ({ id: r.id, label: r.beer_name, sub: r.style ?? null })),
    [recipes],
  );

  // The packaging this beer is declared in, plus any generic (house) keg — the
  // same rule TransferModal applies at kegging/canning time, and the same one
  // the server enforces. A can SKU is a specific label on a specific beer, so
  // cans have no generic fallback.
  const targets = useMemo(() => {
    if (!recipeId) return [] as PackagingVariation[];
    const linked = recipeVariations
      .filter((rv) => rv.recipe_id === recipeId)
      .map((rv) => rv.packaging_variations)
      .filter((v): v is PackagingVariation => v != null && v.is_active);
    const genericKegs = variations.filter(
      (v) => v.is_active && v.partner_id == null && v.container?.type === "keg" && !linked.some((l) => l.id === v.id),
    );
    return [...linked, ...genericKegs]
      .filter((v) => v.container?.type === "keg" || v.container?.type === "can")
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [recipeId, recipeVariations, variations]);
  const targetItems = useMemo<SearchComboboxItem[]>(() => targets.map((v) => ({ id: v.id, label: v.name })), [targets]);

  function selectRecipe(id: string) {
    setRecipeId(id);
    // A different beer declares a different set of packaging.
    setVariationId("");
  }

  const qtyNum = Number(quantity);
  const qtyOk = Number.isFinite(qtyNum) && qtyNum > 0;
  const costNum = costUsd.trim() === "" ? null : Number(costUsd);
  const costOk = costNum === null || (Number.isFinite(costNum) && costNum >= 0);
  const blocked = !recipeId || !variationId || !qtyOk || !costOk || !receivedOn;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (blocked) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/production/cold-storage/receive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipe_id: recipeId,
          variation_id: variationId,
          quantity: qtyNum,
          supplier: supplier.trim() || null,
          cost_usd: costNum,
          received_on: receivedOn,
          tax_status: taxStatus,
          note: note.trim() || null,
        }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Could not record that delivery.");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record that delivery.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Receive Purchased Beer" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-xs text-muted">
          Beer bought from another brewery, going into cold storage. It is booked as on hand only —
          not as a brew — so batch yields are untouched. It sells through the taproom and Export Bay
          exactly like house stock.
        </p>

        <Field label="Beer" required>
          <SearchCombobox
            value={recipeId}
            onChange={selectRecipe}
            items={recipeItems}
            placeholder={recipesLoading ? "Loading…" : "Search beers…"}
            emptyLabel="No beers match"
            required
          />
        </Field>

        <Field label="Packaging" required hint={recipeId ? undefined : "pick the beer first"}>
          <SearchCombobox
            value={variationId}
            onChange={setVariationId}
            items={targetItems}
            placeholder={!recipeId ? "Select a beer first…" : targets.length === 0 ? "No packaging declared for this beer" : "Search packaging…"}
            emptyLabel="No packaging matches"
            disabled={!recipeId || targets.length === 0}
            required
          />
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Units received" required hint="kegs or cases, as packaged">
            <input
              type="number"
              inputMode="numeric"
              min="1"
              step="1"
              className="inp w-full"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </Field>
          <Field label="Received on" required>
            <input
              type="date"
              className="inp w-full"
              value={receivedOn}
              onChange={(e) => setReceivedOn(e.target.value)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Supplier" hint="the brewery it came from">
            <input
              type="text"
              className="inp w-full"
              value={supplier}
              onChange={(e) => setSupplier(e.target.value)}
              placeholder="Optional"
            />
          </Field>
          <Field label="Total cost ($)" hint="for this delivery, if known">
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              className="inp w-full"
              value={costUsd}
              onChange={(e) => setCostUsd(e.target.value)}
              placeholder="Optional"
            />
          </Field>
        </div>

        <Field
          label="Excise"
          hint={taxStatus === "in_bond" ? "tax is unpaid — we owe it when this beer ships" : "the brewery that made it already paid — no excise when it ships"}
        >
          <div className="flex gap-1">
            <ToggleChip active={taxStatus === "in_bond"} onClick={() => setTaxStatus("in_bond")}>In bond</ToggleChip>
            <ToggleChip active={taxStatus === "tax_paid"} onClick={() => setTaxStatus("tax_paid")}>Tax-paid</ToggleChip>
          </div>
        </Field>

        <Field label="Note">
          <input
            type="text"
            className="inp w-full"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional"
          />
        </Field>

        {!costOk && <Banner tone="danger">Cost must be a non-negative dollar amount.</Banner>}
        {error && <Banner tone="danger">{error}</Banner>}

        <ModalActions submitting={submitting} onCancel={onClose} label="Receive Beer" disabled={blocked} />
      </form>
    </Modal>
  );
}
