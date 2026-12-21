// lib/production/variationNaming.ts
//
// The names in the new-beer chain are derived, not typed.
//
// A packaging variation's name used to be a text box pre-filled by the bulk
// creator and then edited by hand. That is where "CBC Carolina Pale Ale  - 16oz
// Labeled Can" (two spaces), "CBC Shadow Forge - 16 oz Labeled Can 4-Pack" (its
// loose sibling says "16oz") and "Fortnight Porter - 16 oz Labeled Can - 16oz
// Labeled Can 4-Pack" (the suffix twice) came from. A variation is fully
// described by its container, its label and its format, so its name is a
// function of those three and nothing else. The server derives it on every
// create; the forms only preview it.
//
// The one thing still typed is the packaging item's own name (the label, the
// printed can, the keg). Rename that and new variations follow.

import type { PackagingVariationFormat } from "@/app/production/types";

/** Trim, and collapse any run of whitespace to one space. */
export function normalizeName(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

const FORMAT_SUFFIX: Record<PackagingVariationFormat, string> = {
  loose: "",
  "4-pack": "4-Pack",
  "6-pack": "6-Pack",
  case: "Case",
};

export interface NamingContainer {
  type: string;
  name: string;
  volume_fl_oz: number | null;
}

/** "16oz" from the container's volume; falls back to the size written in its name. */
function canSizeLabel(container: NamingContainer): string {
  if (container.volume_fl_oz != null && Number.isFinite(Number(container.volume_fl_oz))) {
    return `${Number(container.volume_fl_oz)}oz`;
  }
  const m = normalizeName(container.name).match(/(\d+(?:\.\d+)?)\s*oz/i);
  return m ? `${m[1]}oz` : normalizeName(container.name);
}

/** "CBC Epic Hazy IPA Label" -> "CBC Epic Hazy IPA". */
function baseFromLabel(labelName: string): string {
  const n = normalizeName(labelName);
  return n.replace(/\s*label$/i, "").trim() || n;
}

/** "CBC Epic Hazy IPA 16oz Can" -> "CBC Epic Hazy IPA". */
function baseFromPrintedCan(containerName: string): string {
  const n = normalizeName(containerName);
  return n
    .replace(/\s*(can|blank)$/i, "")
    .replace(/\s*\d+(?:\.\d+)?\s*oz$/i, "")
    .trim();
}

/**
 * The one name a variation can have.
 *
 *   keg                         -> the keg's own name            "1/2 Keg"
 *   labeled can  (label given)  -> "<label> - 16oz Labeled Can [4-Pack|6-Pack|Case]"
 *   printed can  (no label)     -> "<can>   - 16oz Printed Can [4-Pack|6-Pack|Case]"
 *   blank can    (no label)     -> "16oz Blank Can [4-Pack|6-Pack|Case]"
 */
export function deriveVariationName(input: {
  container: NamingContainer;
  labelName: string | null;
  format: PackagingVariationFormat;
}): string {
  const { container, labelName, format } = input;
  if (container.type === "keg") return normalizeName(container.name);

  const size = canSizeLabel(container);
  const suffix = FORMAT_SUFFIX[format] ?? "";
  const base = labelName ? baseFromLabel(labelName) : baseFromPrintedCan(container.name);
  // A blank can with no label carries no beer's name at all ("16oz Blank").
  if (!base) return normalizeName(`${size} Blank Can ${suffix}`);
  const kind = labelName ? "Labeled Can" : "Printed Can";
  return normalizeName(`${base} - ${size} ${kind} ${suffix}`);
}
