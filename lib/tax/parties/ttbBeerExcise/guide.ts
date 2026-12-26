/**
 * How to file the TTB quarterly excise return (F 5130.Pilot-B): online, as a
 * Pay.gov form that takes payment at the end. The entries follow the ONLINE
 * form's order — the same order the worksheet uses — so they are typed top to
 * bottom without hunting.
 *
 * Lines that are zero are left out: Pay.gov starts them at zero, and listing
 * forty zeroes buries the six numbers that matter.
 */
import type { WorksheetFields } from "@/lib/tax/types";
import {
  isNonZero,
  moneyEntry,
  quantityEntry,
  textEntry,
  usDate,
  type FilingGuide,
  type GuideContext,
  type GuideEntry,
  type GuideEntryGroup,
} from "@/lib/tax/filingGuide";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function str(v: number | string | null | undefined): string {
  return v == null ? "" : String(v);
}

function yesNo(v: number | string | null | undefined): string {
  return Number(v ?? 0) === 1 ? "Yes" : "No";
}

function periodMonths(start: string, end: string): string {
  return `${MONTHS[Number(start.slice(5, 7)) - 1]} – ${MONTHS[Number(end.slice(5, 7)) - 1]}`;
}

/** Lines 28-44, in form order. Only the non-zero ones are listed. */
const OPERATION_LINES: [string, string][] = [
  ["bbl_opening", "28. Total Beer On Hand At Beginning of Period"],
  ["bbl_produced", "29. Total Beer Produced This Period"],
  ["bbl_received_in_bond", "30. Beer Received in Bond"],
  ["bbl_returned_after_removal", "31. Beer Returned to Brewery After Removal"],
  ["bbl_inventory_overage", "32. Physical Inventory Disclosed an Overage"],
  ["bbl_total_available", "33. On Hand at Beginning Plus Additions"],
  ["bbl_exports_without_tax", "34. Exports Without Payment of Tax"],
  ["bbl_transfers_in_bond", "35. Transfers In Bond"],
  ["bbl_other_removals_without_tax", "36. Other Removals Without Payment of Tax"],
  ["bbl_removals_without_tax_total", "37. Total Removals Without Payment of Tax"],
  ["bbl_consumed_or_destroyed", "38. Beer Consumed or Destroyed on Brewery Premises"],
  ["bbl_losses", "39. Losses, Including Breakage and Theft"],
  ["bbl_inventory_shortage", "40. Physical Inventory Disclosed a Shortage"],
  ["bbl_available_recon", "41. On Hand at Beginning Plus Additions (same as line 33)"],
  ["bbl_pilot_a_removals", "42a. Removed Taxpaid on TTB F 5130.Pilot-A"],
  ["bbl_taxpaid_removals_total", "42b. Total Removed Taxpaid This Operational Period"],
  ["bbl_other_subtractions", "43. Total Other Subtractions From Inventory"],
];

/**
 * Line 2b. The worksheet field is a manual one that starts at zero; on an
 * original return the amount paid with the submission IS the amount due, so
 * that is what is shown until someone types a different figure.
 */
function amountPaidWithSubmission(fields: WorksheetFields): number {
  return isNonZero(fields.cents_amount_paid) ? Number(fields.cents_amount_paid) : Number(fields.cents_amount_due ?? 0);
}

function entryGroups(fields: WorksheetFields, ctx: GuideContext): GuideEntryGroup[] {
  const id = ctx.identity;
  const isFinal = Number(fields.flag_final_return ?? 0) === 1;

  const header: GuideEntry[] = [
    textEntry("This is my final return", isFinal ? "Tick" : "Leave unticked", false),
    ...(isFinal ? [textEntry("3e. Discontinuation date", str(fields.final_return_date))] : []),
    textEntry("3d. Submission Version", str(fields.submission_version) || "Original", false),
    textEntry("2c. Form of Payment", str(fields.payment_form) || "ACH", false),
    textEntry("3b. Period Covers", "Quarterly", false),
    textEntry("3a. Reporting Year", str(fields.reporting_year) || ctx.periodStart.slice(0, 4)),
    textEntry("3c. Excise Tax Period", periodMonths(ctx.periodStart, ctx.periodEnd), false),
    textEntry("1. Serial Number", str(fields.serial_number)),
  ];

  const brewery: GuideEntry[] = [
    textEntry("4. Brewer's Notice Number", id["reg:federal_ttb:ttb_brewers_notice"] || "—"),
    textEntry("5. Employer Identification Number (EIN)", id["reg:irs:fein"] || "—"),
    textEntry("6a. Brewery Contact Name", id.contact_name || "—"),
    textEntry("6b. Brewery Contact Phone Number", id.contact_phone || "—"),
    textEntry("6c. Brewery Contact Email Address", id.contact_email || "—"),
    textEntry("7a. Brewery Name", id.legal_name || "—"),
    textEntry("7b. Brewery Premises Address", id.premises_street || "—"),
    textEntry("7c. Premises Address Continued", id.premises_city_line || "—"),
  ];

  const operations: GuideEntry[] = OPERATION_LINES.filter(([key]) => isNonZero(fields[key])).map(([key, box]) =>
    quantityEntry(box, fields[key], 2),
  );
  operations.push(quantityEntry("44. Total Beer On Hand At End of Period", fields.bbl_ending, 2));

  const questions: GuideEntry[] = [
    textEntry("45. Part of a Controlled Group?", yesNo(fields.flag_controlled_group), false),
    textEntry("46. Removed and paid tax on beer produced under contract?", yesNo(fields.flag_contract_removals), false),
    textEntry("50. Date Signed", str(fields.signer_date) || usDate(ctx.today)),
  ];

  const tax: GuideEntry[] = [];
  const tier = (label: string, bblKey: string) => {
    if (isNonZero(fields[bblKey])) tax.push(quantityEntry(label, fields[bblKey], 2));
  };
  tier("8. Beer produced and removed @ $3.50 per barrel — barrels", "bbl_rate_reduced");
  if (isNonZero(fields.bbl_rate_reduced)) {
    tax.push(textEntry("8. \"I produced this beer and I am eligible for this rate\"", "Tick", false));
  }
  tier("9. Beer produced and removed @ $16.00 per barrel — barrels", "bbl_rate_16");
  tier("10. Beer Removed @ $18.00 per barrel — barrels", "bbl_rate_18");
  tax.push(moneyEntry("11. Total Excise Tax Liability", fields.cents_total_tax));
  if (isNonZero(fields.cents_increasing_adjustments)) {
    tax.push(moneyEntry("12. Total Increasing Adjustments", fields.cents_increasing_adjustments));
  }
  if (isNonZero(fields.cents_decreasing_adjustments)) {
    tax.push(moneyEntry("14. Total Decreasing Adjustments", fields.cents_decreasing_adjustments));
  }
  tax.push(moneyEntry("15. Amount Due With This Return", fields.cents_amount_due));
  if (isNonZero(fields.cents_previously_paid)) {
    tax.push(textEntry("2c. Serial Number of prior submission", str(fields.prev_serial_number)));
    tax.push(moneyEntry("2a. Amount Previously Paid", fields.cents_previously_paid));
  }
  tax.push(moneyEntry("2b. Amount Paid With This Submission", amountPaidWithSubmission(fields)));

  const hasScheduleA =
    Number(fields.flag_schedule_a_increasing ?? 0) === 1 ||
    Number(fields.flag_schedule_a_decreasing ?? 0) === 1 ||
    isNonZero(fields.cents_increasing_adjustments) ||
    isNonZero(fields.cents_decreasing_adjustments);

  return [
    { title: "Return header", entries: header },
    { title: "Brewery", entries: brewery },
    {
      title: "Schedule A",
      emptyText: hasScheduleA
        ? "This return has Schedule A adjustments. Copy each row from the full worksheet in step 1."
        : "Leave both Schedule A boxes unticked.",
      entries: [],
    },
    { title: "Brewery operations (barrels) — every line not listed stays at 0", entries: operations },
    { title: "Questions and signature", entries: questions },
    { title: "Excise tax calculation", entries: tax },
  ];
}

export const ttbBeerExciseGuide: FilingGuide = {
  key: "ttb_beer_excise",
  method: "online",
  portalName: "Pay.gov",
  fileSteps: () => [
    "Sign in to Pay.gov with the general manager's login, open the form (TTB F 5130.Pilot-B) and continue to it.",
    "Fill it in from top to bottom. The list below is in the same order as the form.",
    "Leave every box that isn't listed at zero or unticked. The contact and signature are the general manager's, not yours.",
    "Line 15 on Pay.gov must match Line 15 below. If it doesn't, stop and tell an admin.",
  ],
  entryGroups,
  amountDueCents: (fields) => (fields.cents_amount_due == null ? null : Number(fields.cents_amount_due)),
  pay: {
    steps: (amount) => [
      `After the form, Pay.gov asks for payment. The amount is ${amount}.`,
      "Choose bank account (ACH) and enter the bank details below.",
      "Save the confirmation as a PDF — step 5 needs its Pay.gov Tracking ID.",
    ],
    needsBankAccount: true,
  },
  reference: {
    label: "Pay.gov Tracking ID",
    hint: "On the Pay.gov confirmation page and in its email.",
  },
};
