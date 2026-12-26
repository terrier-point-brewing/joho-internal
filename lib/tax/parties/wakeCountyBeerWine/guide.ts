/**
 * How to renew the Wake County beer & wine licences: once a year, online, in
 * the same File Online portal as the food & beverage return.
 */
import type { WorksheetFields } from "@/lib/tax/types";
import { moneyEntry, type FilingGuide, type GuideEntry, type GuideEntryGroup } from "@/lib/tax/filingGuide";
import { BEER_WINE_LICENSE_TYPES, licenseFeeFieldKey } from "./rates";

function entryGroups(fields: WorksheetFields): GuideEntryGroup[] {
  const entries: GuideEntry[] = [];
  for (const type of BEER_WINE_LICENSE_TYPES) {
    const fee = fields[licenseFeeFieldKey(type.value)];
    if (fee != null) entries.push(moneyEntry(`Renew: ${type.label}`, fee));
  }
  if (entries.length > 0) entries.push(moneyEntry("Total renewal fee", fields.wake_bw_total_fee_cents));
  return [
    {
      emptyText: "No licence is selected on this filing's schedule. Ask an admin to set the licences held.",
      entries,
    },
  ];
}

export const wakeCountyBeerWineGuide: FilingGuide = {
  key: "wake_county_beer_wine",
  method: "online",
  portalName: "Wake County File Online",
  fileSteps: (ctx) => [
    "Open the portal and sign in with the Wake County account number and PIN below.",
    "If it asks for a name or signature, give the general manager's, from the contact details below.",
    `Choose Beer & Wine License renewal for the licence year starting ${ctx.periodStart.slice(0, 4)}.`,
    "Renew exactly the licences listed below, and no others.",
    "If the portal's total is higher than the total below, it has added a late fee. Pay what the portal shows and say so in step 5.",
  ],
  entryGroups,
  amountDueCents: (fields) =>
    fields.wake_bw_total_fee_cents == null ? null : Number(fields.wake_bw_total_fee_cents),
  pay: {
    steps: (amount) => [
      `Pay ${amount} on the portal's payment page, straight after the renewal.`,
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
