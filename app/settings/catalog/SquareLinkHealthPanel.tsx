"use client";

import { useState } from "react";
import { useSquareLinkHealthQuery } from "@/app/production/hooks/queries";

/**
 * The standing checks on Square links, in two tiers.
 *
 * "To fix" are faults, and also appear on Home. "Worth a look" are things the
 * app cannot judge — one button shared by two beers, a beer item nothing is
 * linked to — which are sometimes deliberate, so they are listed here, closed,
 * and never nag.
 */
export default function SquareLinkHealthPanel() {
  const { data, error } = useSquareLinkHealthQuery();
  const [open, setOpen] = useState(false);

  if (error) {
    return (
      <div className="mb-4 rounded-lg border border-danger-border/40 bg-danger-surface/10 px-4 py-2.5 text-sm text-danger">
        Could not check the Square links: {(error as Error).message}
      </div>
    );
  }
  if (!data) return null;

  const faults = data.archived.length + data.undeclared.length;
  const questions = data.crossRecipe.length + data.unlinked.length;
  if (faults + questions === 0) return null;

  return (
    <section className="mb-4 rounded-lg border border-line bg-surface/40" aria-label="Square link checks">
      {faults > 0 && (
        <div className="px-4 py-2.5">
          <h2 className="text-sm font-semibold text-strong">{faults === 1 ? "1 Square link to fix" : `${faults} Square links to fix`}</h2>
          <ul className="mt-1.5 space-y-1.5 text-xs text-secondary">
            {data.archived.map((a) => (
              <li key={a.linkId}>
                <span className="text-strong">{a.beer}</span> ({a.packaging}) is linked to <span className="text-strong">{a.squareName}</span>, which is archived in Square. Link it to the item in use.
              </li>
            ))}
            {data.undeclared.map((u) => (
              <li key={`${u.recipeId}:${u.squareName}`}>
                <span className="text-strong">{u.beer}</span>: {u.packagings} packagings sell from <span className="text-strong">{u.squareName}</span> and nothing says that is intended. Open one and choose to move it or to sell both from the same button.
              </li>
            ))}
          </ul>
        </div>
      )}

      {questions > 0 && (
        <div className={faults > 0 ? "border-t border-line/60" : ""}>
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs text-secondary hover:bg-surface/30"
          >
            <span>
              Worth a look: {[
                data.crossRecipe.length > 0 ? `${data.crossRecipe.length} Square button${data.crossRecipe.length === 1 ? "" : "s"} shared by two beers` : null,
                data.unlinked.length > 0 ? `${data.unlinked.length} beer item${data.unlinked.length === 1 ? "" : "s"} in Square not linked to any beer` : null,
              ].filter(Boolean).join(" · ")}
            </span>
            <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          </button>
          {open && (
            <div className="space-y-3 px-4 pb-3 text-xs text-secondary">
              {data.crossRecipe.length > 0 && (
                <div>
                  <p className="font-medium text-strong">One Square button, two beers</p>
                  <p>Fine if they are sold as one beer. If not, a sale of either takes stock from whichever the app picks.</p>
                  <ul className="mt-1 space-y-0.5">
                    {data.crossRecipe.map((c) => (
                      <li key={c.squareVariationId}><span className="text-strong">{c.squareName}</span>: {c.beers.join(" and ")}</li>
                    ))}
                  </ul>
                </div>
              )}
              {data.unlinked.length > 0 && (
                <div>
                  <p className="font-medium text-strong">In Square, linked to no beer</p>
                  <p>Sales of these take no stock here. Fine for something like a flight; otherwise link it in the grid below.</p>
                  <ul className="mt-1 space-y-0.5">
                    {data.unlinked.map((u) => (
                      <li key={`${u.category}:${u.itemName}`}><span className="text-strong">{u.itemName}</span> ({u.category}: {u.variations.join(", ")})</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
