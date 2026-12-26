import { describe, it, expect } from "vitest";
import {
  completionProblems,
  parseAmountInput,
  toCompletionInput,
  type CompletionFacts,
  type CompletionInput,
} from "./completeForm";

function input(overrides: Partial<CompletionInput> = {}): CompletionInput {
  return {
    confirmation_number: "22261201001665",
    amount_paid_cents: 83549,
    submitted_on: "2026-12-01",
    notes: null,
    warnings_acknowledged: false,
    ...overrides,
  };
}

function facts(overrides: Partial<CompletionFacts> = {}): CompletionFacts {
  return {
    isOpen: true,
    approved: true,
    computed: true,
    warningCount: 0,
    amountDueCents: 83549,
    today: "2026-12-20",
    referenceLabel: "Confirmation number",
    filesAttached: 1,
    filesNeeded: 1,
    byMail: false,
    ...overrides,
  };
}

describe("completionProblems", () => {
  it("passes a filing that is computed, paid in full and has its proof", () => {
    expect(completionProblems(input(), facts())).toEqual([]);
  });

  it("wants the files the general manager's report depends on, but only while the filing is open", () => {
    const missing = completionProblems(input(), facts({ filesAttached: 1, filesNeeded: 2, byMail: true }));
    expect(missing).toEqual(["Attach the payment confirmation, next to the finished forms."]);
    expect(completionProblems(input(), facts({ isOpen: false, filesAttached: 0 }))).toEqual([]);
  });

  it("refuses an open filing the general manager has not approved, and leaves old records correctable", () => {
    expect(completionProblems(input(), facts({ approved: false }))).toEqual(["The general manager hasn't approved this return yet."]);
    expect(completionProblems(input(), facts({ approved: false, isOpen: false }))).toEqual([]);
  });

  it("allows a zero payment when nothing was due", () => {
    expect(completionProblems(input({ amount_paid_cents: 0 }), facts({ amountDueCents: 0 }))).toEqual([]);
  });

  it("refuses a filing whose figures were never worked out", () => {
    const problems = completionProblems(input(), facts({ computed: false, amountDueCents: null }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/haven't been worked out/);
  });

  it("refuses while a warning is unanswered, and passes once it is", () => {
    expect(completionProblems(input(), facts({ warningCount: 2 }))[0]).toMatch(/warnings/);
    expect(completionProblems(input({ warnings_acknowledged: true }), facts({ warningCount: 2 }))).toEqual([]);
  });

  it("refuses a missing proof, naming it the way the filing does", () => {
    const problems = completionProblems(
      input({ confirmation_number: "  " }),
      facts({ referenceLabel: "Pay.gov Tracking ID" }),
    );
    expect(problems).toEqual(["Pay.gov Tracking ID is missing."]);
  });

  it.each(["tbc", "n/a", "NA", "to_be_confirmed", "TBD", "-", "???", "none"])(
    "refuses the placeholder %s on an open filing",
    (placeholder) => {
      expect(completionProblems(input({ confirmation_number: placeholder }), facts())[0]).toMatch(/placeholder/);
    },
  );

  it("does not mistake a real reference for a placeholder", () => {
    expect(completionProblems(input({ confirmation_number: "286J5QQC" }), facts())).toEqual([]);
    expect(completionProblems(input({ confirmation_number: "No payment due" }), facts())).toEqual([]);
  });

  it("refuses a missing, negative or fractional amount", () => {
    for (const amount of [null, -1, 10.5]) {
      expect(completionProblems(input({ amount_paid_cents: amount }), facts())[0]).toMatch(/amount paid/);
    }
  });

  it("refuses a missing, malformed or future filing date", () => {
    expect(completionProblems(input({ submitted_on: null }), facts())[0]).toMatch(/date it was filed/);
    expect(completionProblems(input({ submitted_on: "12/01/2026" }), facts())[0]).toMatch(/date it was filed/);
    expect(completionProblems(input({ submitted_on: "2026-12-21" }), facts())[0]).toMatch(/future/);
  });

  it("needs a reason when the payment differs from what was due", () => {
    // Wake County beer & wine, 2026: $50.00 due, $60.00 paid — a one-time late fee.
    const paidMore = input({ amount_paid_cents: 6000 });
    expect(completionProblems(paidMore, facts({ amountDueCents: 5000 }))[0]).toMatch(
      /You paid \$60\.00 but \$50\.00 was due/,
    );
    expect(
      completionProblems({ ...paidMore, notes: "One-time $10 late fee" }, facts({ amountDueCents: 5000 })),
    ).toEqual([]);
  });

  it("lets an old completed filing be corrected without the open-only checks", () => {
    // Recorded before the gate existed: never computed, "n/a" as its proof.
    const old = input({ confirmation_number: "n/a", amount_paid_cents: 0 });
    expect(completionProblems(old, facts({ isOpen: false, computed: false, amountDueCents: null }))).toEqual([]);
  });

  it("still asks a corrected filing why its amount differs", () => {
    const edited = input({ amount_paid_cents: 6000 });
    expect(completionProblems(edited, facts({ isOpen: false, amountDueCents: 5000 }))).toHaveLength(1);
  });
});

describe("parseAmountInput", () => {
  it("reads dollars, with or without $ and commas", () => {
    expect(parseAmountInput("835.49")).toBe(83549);
    expect(parseAmountInput("$1,108.87")).toBe(110887);
    expect(parseAmountInput("0")).toBe(0);
  });

  it("treats blank or junk as not entered, never as zero", () => {
    expect(parseAmountInput("")).toBeNull();
    expect(parseAmountInput("   ")).toBeNull();
    expect(parseAmountInput("abc")).toBeNull();
    expect(parseAmountInput("-5")).toBeNull();
  });
});

describe("toCompletionInput", () => {
  it("trims text and turns blanks into null", () => {
    expect(
      toCompletionInput(
        { confirmationNumber: " ABC ", amountPaidInput: "10", submittedOn: "2026-12-01", notes: "  " },
        true,
      ),
    ).toEqual({
      confirmation_number: "ABC",
      amount_paid_cents: 1000,
      submitted_on: "2026-12-01",
      notes: null,
      warnings_acknowledged: true,
    });
  });
});
