/**
 * Validation for the cash deposit log's two writes. Pure, so the rules a
 * person meets on the form are the rules the tests hold.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface CashDepositInput {
  covers_from: string;
  covers_through: string;
  counted_cents: number;
  deposited_on: string | null;
  notes: string | null;
}

function isDate(v: unknown): v is string {
  return typeof v === "string" && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

function cents(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000_00 ? v : null;
}

function note(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : null;
}

function depositDate(v: unknown, today: string): { value: string | null } | { error: string } {
  if (v == null || v === "") return { value: null };
  if (!isDate(v)) return { error: "The deposit date is not a date." };
  if (v > today) return { error: "The deposit date cannot be in the future." };
  return { value: v };
}

export function parseCashDepositInput(body: unknown, today: string): CashDepositInput | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!isDate(b.covers_from) || !isDate(b.covers_through)) return { error: "Say which days the cash covers." };
  if (b.covers_from > b.covers_through) return { error: "The first day covered is after the last." };
  if (b.covers_through > today) return { error: "The cash cannot cover days that have not happened yet." };
  const counted = cents(b.counted_cents);
  if (counted === null) return { error: "Enter the amount counted." };
  const deposited = depositDate(b.deposited_on, today);
  if ("error" in deposited) return deposited;
  if (deposited.value && deposited.value < b.covers_from) return { error: "The deposit date is before the days it covers." };
  return {
    covers_from: b.covers_from,
    covers_through: b.covers_through,
    counted_cents: counted,
    deposited_on: deposited.value,
    notes: note(b.notes),
  };
}

export type CashDepositPatch = Partial<Pick<CashDepositInput, "counted_cents" | "deposited_on" | "notes">>;

export function parseCashDepositPatch(body: unknown, today: string): CashDepositPatch | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const patch: CashDepositPatch = {};
  if ("counted_cents" in b) {
    const counted = cents(b.counted_cents);
    if (counted === null) return { error: "Enter the amount counted." };
    patch.counted_cents = counted;
  }
  if ("deposited_on" in b) {
    const deposited = depositDate(b.deposited_on, today);
    if ("error" in deposited) return deposited;
    patch.deposited_on = deposited.value;
  }
  if ("notes" in b) patch.notes = note(b.notes);
  if (Object.keys(patch).length === 0) return { error: "Nothing to change." };
  return patch;
}
