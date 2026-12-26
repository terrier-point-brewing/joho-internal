/**
 * How to file Wake County's Prepared Food & Beverage tax: online, in Wake
 * County's File Online portal, signed in with the gross receipts account
 * number and its PIN.
 */
import type { WorksheetFields } from "@/lib/tax/types";
import { moneyEntry, monthYear, type FilingGuide, type GuideEntryGroup } from "@/lib/tax/filingGuide";

function entryGroups(fields: WorksheetFields): GuideEntryGroup[] {
  const entries = [];
  if (fields.wake_gross_receipts_cents != null) {
    entries.push(moneyEntry("Gross Receipts", fields.wake_gross_receipts_cents));
  }
  entries.push(moneyEntry("Applicable (taxable) Gross Receipts", fields.wake_applicable_receipts_cents));
  entries.push(moneyEntry("Tax Owed", fields.wake_tax_owed_cents));
  return [{ entries }];
}

export const wakeCountyFoodBeverageGuide: FilingGuide = {
  key: "wake_county_food_beverage",
  method: "online",
  portalName: "Wake County File Online",
  fileSteps: (ctx) => [
    "Open the portal and sign in with the Wake County account number and PIN below.",
    "If it asks for a name or signature, give the general manager's, from the contact details below.",
    `Choose the Prepared Food & Beverage return for ${monthYear(ctx.periodEnd)}.`,
    "Type the figures below into the matching boxes.",
    "The tax the portal works out must match Tax Owed below. If it doesn't, stop and tell an admin.",
  ],
  entryGroups,
  amountDueCents: (fields) => (fields.wake_tax_owed_cents == null ? null : Number(fields.wake_tax_owed_cents)),
  pay: {
    steps: (amount) => [
      `Pay ${amount} on the portal's payment page, straight after the return.`,
      "Pay from the bank account below if the portal offers it. A card adds a fee.",
      "Save the receipt as a PDF — step 5 needs its confirmation number.",
    ],
    needsBankAccount: true,
  },
  reference: {
    label: "Confirmation number",
    hint: "On the receipt the portal shows after payment.",
  },
};
