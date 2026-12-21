"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useSquareSetupQuery, invalidateSquareMappings } from "@/app/production/hooks/queries";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { CAP } from "@/lib/auth/capabilities";
import type { PendingBeer, PendingSlot } from "@/lib/production/squareSetup";
import type { CreatePreview } from "@/lib/square/catalogCreate.server";
import { priceKey } from "@/lib/square/catalogCreate";

const SQUARE_ITEMS_URL = "https://app.squareup.com/dashboard/items/library";

/**
 * The handover from the brewer to the taproom manager: every beer with a
 * packaging that has no Square item behind it, and exactly what to create.
 *
 * It sits above the grid because it is the grid, read for its gaps — a beer
 * leaves this list when its last packaging is linked or marked as not sold in
 * Square, with nothing to tick off by hand. Nothing here writes to Square.
 */
export default function SquareSetupPanel({
  onOpenCell,
}: {
  onOpenCell: (recipeId: string, colKey: string) => void;
}) {
  const { data, error } = useSquareSetupQuery();
  const { can } = usePermissions();
  const canLink = can(CAP.catalogOperate);
  const params = useSearchParams();
  // Home links here with ?setup=1&q=<beer>: open that beer's sheet straight away.
  const focus = params.get("setup") === "1" ? (params.get("q") ?? "").toLowerCase() : null;
  const [toggled, setToggled] = useState<Record<string, boolean>>({});

  if (error) {
    return (
      <div className="mb-4 rounded-lg border border-danger-border/40 bg-danger-surface/10 px-4 py-2.5 text-sm text-danger">
        Could not check which beers still need setting up in Square: {(error as Error).message}
      </div>
    );
  }
  const pending = data?.pending ?? [];
  if (pending.length === 0) return null;

  return (
    <section className="mb-4 rounded-lg border border-info-border/40 bg-info-surface/10" aria-label="Beers to set up in Square">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-info-border/30 px-4 py-2.5">
        <div>
          <h2 className="text-sm font-semibold text-strong">
            {pending.length === 1 ? "1 beer to set up in Square" : `${pending.length} beers to set up in Square`}
          </h2>
          <p className="text-xs text-secondary">
            Create the items below in Square with exactly these names, then press Refresh from Square. The app finds them by name and asks you to confirm.
          </p>
        </div>
        <a href={SQUARE_ITEMS_URL} target="_blank" rel="noreferrer" className="btn-secondary">
          Open Square items
        </a>
      </header>
      <ul className="divide-y divide-info-border/20">
        {pending.map((beer) => {
          const open = toggled[beer.recipeId] ?? (focus !== null ? beer.recipeName.toLowerCase() === focus : pending.length === 1);
          return (
            <BeerSetup
              key={beer.recipeId}
              beer={beer}
              open={open}
              canLink={canLink}
              onToggle={() => setToggled((t) => ({ ...t, [beer.recipeId]: !open }))}
              onOpenCell={onOpenCell}
            />
          );
        })}
      </ul>
    </section>
  );
}

function BeerSetup({
  beer,
  open,
  canLink,
  onToggle,
  onOpenCell,
}: {
  beer: PendingBeer;
  open: boolean;
  canLink: boolean;
  onToggle: () => void;
  onOpenCell: (recipeId: string, colKey: string) => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const found = beer.missing.filter((m) => m.match);
  const toCreate = beer.missing.filter((m) => !m.match);

  async function confirmLinks() {
    setBusy(true);
    setMessage(null);
    let linked = 0;
    let taken = 0;
    try {
      for (const slot of found) {
        const res = await fetch("/api/production/recipe-square-links", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(linkBody(beer.recipeId, slot)),
        });
        // Already another packaging's item: a person decides that in the cell.
        if (res.status === 409) { taken++; continue; }
        if (!res.ok) {
          const json = await res.json().catch(() => ({}));
          throw new Error((json as { error?: string }).error ?? "Could not link");
        }
        linked++;
      }
      setMessage(
        taken > 0
          ? `Linked ${linked}. ${taken} left alone because that Square item already belongs to another packaging — open it below to decide.`
          : null,
      );
    } catch (err) {
      setMessage(`${linked > 0 ? `Linked ${linked}, then stopped: ` : ""}${(err as Error).message}`);
    } finally {
      await invalidateSquareMappings(qc);
      setBusy(false);
    }
  }

  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-surface/30"
      >
        <span className="min-w-0">
          <span className="text-sm font-medium text-strong">{beer.recipeName}</span>
          {beer.partnerName && <span className="ml-2 text-xs text-muted">{beer.partnerName}</span>}
          <span className="block text-xs text-secondary">{summary(toCreate.length, found.length)}</span>
        </span>
        <span className="shrink-0 text-muted" aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>

      {open && (
        <div className="space-y-3 px-4 pb-4">
          {found.length > 0 && (
            <div className="rounded-md border border-success-border/40 bg-success-surface/10 px-3 py-2.5">
              <p className="text-xs font-medium text-strong">Found in Square — confirm the link</p>
              <ul className="mt-1.5 space-y-1">
                {found.map((slot) => (
                  <li key={`${slot.colKey}:${slot.variationId}`} className="text-xs text-secondary">
                    <span className="text-strong">{slot.label}</span>
                    {slot.variationName !== slot.label && slot.packaging !== "draft" ? ` (${slot.variationName})` : ""}
                    {" → "}
                    {slot.match!.itemName}
                    {slot.match!.variationName ? ` · ${slot.match!.variationName}` : ""}
                  </li>
                ))}
              </ul>
              {canLink && (
                <button type="button" onClick={confirmLinks} disabled={busy} className="btn-primary mt-2">
                  {busy ? "Linking…" : found.length === 1 ? "Confirm this link" : `Confirm these ${found.length} links`}
                </button>
              )}
            </div>
          )}

          {beer.sheet.map((item) => (
            <div key={item.packaging} className="rounded-md border border-line bg-surface/40">
              <div className="border-b border-line/60 px-3 py-2">
                <p className="text-xs text-muted">Create this item in Square</p>
                <p className="text-sm font-semibold text-strong select-all">{item.itemName}</p>
                <p className="mt-0.5 text-xs text-secondary">
                  Category: <span className="text-strong">{item.category}</span>
                  {item.taxes.length > 0 && (
                    <>
                      {" · "}Taxes: <span className="text-strong">{item.taxes.join(" + ")}</span>
                    </>
                  )}
                </p>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-muted">
                    <th className="px-3 py-1.5 font-medium">Variation name</th>
                    <th className="px-3 py-1.5 font-medium">Price</th>
                    <th className="hidden px-3 py-1.5 font-medium sm:table-cell">Stock</th>
                  </tr>
                </thead>
                <tbody>
                  {item.variations.map((v) => (
                    <tr key={v.name} className="border-t border-line/40">
                      <td className="px-3 py-1.5 font-medium text-strong select-all">{v.name}</td>
                      <td className="px-3 py-1.5 text-secondary">{v.price === "no price" ? "Leave blank" : "You set it"}</td>
                      <td className="hidden px-3 py-1.5 text-secondary sm:table-cell">{v.stock}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

          {canLink && beer.sheet.length > 0 && <CreateInSquare beer={beer} />}

          {toCreate.length > 0 && (
            <p className="text-xs text-secondary">
              Not sold in Square?{" "}
              {toCreate.map((slot, i) => (
                <span key={`${slot.colKey}:${slot.variationId}`}>
                  {i > 0 && ", "}
                  <button
                    type="button"
                    className="underline hover:text-strong"
                    onClick={() => onOpenCell(beer.recipeId, slot.colKey)}
                  >
                    {slot.label}
                  </button>
                </span>
              ))}{" "}
              — open it and choose Ignore, or pick an existing Square item by hand.
            </p>
          )}

          {message && <p className="text-xs text-danger">{message}</p>}
        </div>
      )}
    </li>
  );
}

function summary(toCreate: number, found: number): string {
  const parts: string[] = [];
  if (toCreate > 0) parts.push(`${toCreate} packaging${toCreate === 1 ? "" : "s"} not in Square yet`);
  if (found > 0) parts.push(`${found} found in Square, waiting for you to confirm`);
  return parts.join(" · ");
}

function linkBody(recipeId: string, slot: PendingSlot): Record<string, unknown> {
  const body: Record<string, unknown> = {
    recipe_id: recipeId,
    packaging: slot.packaging,
    square_variation_id: slot.match!.squareVariationId,
    square_item_id: slot.match!.squareItemId,
    item_name: slot.match!.itemName,
    variation_name: slot.match!.variationName,
  };
  if (slot.variationId) body.variation_id = slot.variationId;
  return body;
}

/**
 * "Create in Square": shows exactly what the app would create for this beer,
 * with the prices to charge, and creates it on approval.
 *
 * While the app is not yet allowed to send it (lib/square/createGate.ts) this is
 * a preview only: the button is replaced by a line saying so.
 */
function CreateInSquare({ beer }: { beer: PendingBeer }) {
  const qc = useQueryClient();
  const [preview, setPreview] = useState<CreatePreview | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"preview" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // One key per approval: pressing twice, or retrying after a timeout, can
  // never make a second copy of the item.
  const [attemptKey] = useState(() => crypto.randomUUID());

  function cents(): Record<string, number> | string {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(prices)) {
      if (v.trim() === "") continue;
      const n = Math.round(Number(v) * 100);
      if (!Number.isFinite(n) || n <= 0) return `"${v}" is not a price.`;
      out[k] = n;
    }
    return out;
  }

  async function call(dryRun: boolean) {
    const p = cents();
    if (typeof p === "string") { setError(p); return; }
    setBusy(dryRun ? "preview" : "create");
    setError(null);
    try {
      const res = await fetch("/api/production/square-setup/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dryRun ? { recipe_id: beer.recipeId, prices: p, dry_run: true } : { recipe_id: beer.recipeId, prices: p, idempotency_key: attemptKey }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((json as { error?: string }).error ?? "Something went wrong");
      if (dryRun) {
        setPreview(json as CreatePreview);
      } else {
        const r = json as { created: { itemName: string }[]; linked: number; warning?: string };
        setDone(r.warning ?? `Created ${r.created.map((c) => c.itemName).join(", ")} in Square and linked ${r.linked} here.`);
        await invalidateSquareMappings(qc);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (done) return <p className="rounded-md border border-success-border/40 bg-success-surface/10 px-3 py-2 text-xs text-strong">{done}</p>;

  if (!preview) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => call(true)}>
          {busy ? "Checking Square…" : "Or let the app create these"}
        </button>
        {error && <span className="text-xs text-danger">{error}</span>}
      </div>
    );
  }

  const { plan } = preview;
  return (
    <div className="rounded-md border border-accent-border/40 bg-accent-muted/10 px-3 py-2.5">
      <p className="text-xs font-medium text-strong">What the app would create in Square</p>
      <p className="mt-0.5 text-xs text-secondary">
        Set up the same way as the beers already there. Prices start at what most of them charge; change any before you approve.
      </p>

      {plan.items.map((item) => (
        <div key={item.packaging} className="mt-2">
          <p className="text-xs font-semibold text-strong">{item.itemName}</p>
          <ul className="mt-1 space-y-1">
            {item.variations.map((v) => {
              const k = priceKey(item.packaging, v.name);
              return (
                <li key={v.name} className="flex flex-wrap items-center gap-2 text-xs text-secondary">
                  <span className="w-40 text-strong">{v.name}</span>
                  {v.priceCents == null ? (
                    <span>No price. Holds the stock.</span>
                  ) : (
                    <label className="flex items-center gap-1">
                      <span>$</span>
                      <input
                        inputMode="decimal"
                        aria-label={`Price for ${item.itemName} ${v.name}`}
                        className="w-20 rounded border border-line bg-canvas px-1.5 py-0.5 text-strong"
                        value={prices[k] ?? (v.priceCents / 100).toFixed(2)}
                        onChange={(e) => setPrices((p) => ({ ...p, [k]: e.target.value }))}
                      />
                    </label>
                  )}
                  {v.takesStockFrom && (
                    <span className="text-muted">takes {v.takesStockFrom.quantity} from {v.takesStockFrom.name}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      {plan.problems.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-danger">
          {plan.problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {preview.canCreate ? (
          <button
            type="button"
            className="btn-primary"
            disabled={busy !== null || plan.problems.length > 0 || plan.items.length === 0}
            onClick={() => call(false)}
          >
            {busy === "create" ? "Creating…" : "Create in Square"}
          </button>
        ) : (
          <span className="text-xs text-secondary">
            Preview only. Creating from the app is switched off until the first trial has been approved, so for now create these in Square by hand.
          </span>
        )}
        {error && <span className="text-xs text-danger">{error}</span>}
      </div>
    </div>
  );
}
