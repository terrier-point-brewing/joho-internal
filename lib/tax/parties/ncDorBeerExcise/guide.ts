/**
 * How to file NC DOR beer excise (Forms B-C-710 and B-C-715).
 *
 * The RETURN goes by post: NC DOR offers no electronic filing for it — "A
 * paper return must be submitted, even if payment is made electronically"
 * (B-C-710 instructions, Web 1-23). The PAYMENT is made online in NC DOR's
 * eBusiness Center, which is "pay only" for alcoholic beverage taxes. Both
 * forms are due the 15th of the following month, and a posted return counts
 * as filed on its postmark.
 *
 * Sources (ncdor.gov, read 2026-12-20): the B-C-710 form and instructions,
 * the B-C-715 form, the eBusiness Center and Payment Methods pages. The
 * mailing address is printed on both forms.
 *
 * Money and gallons are whole numbers on these forms. The dollar figures here
 * use the same whole-dollar rule the worksheet already shows
 * (`floorCentsToWholeDollar`), so the screen never shows two different
 * amounts for one line.
 */
import type { WorksheetFields } from "@/lib/tax/types";
import { floorCentsToWholeDollar } from "@/lib/tax/beerExciseWorksheetMath";
import {
  isNonZero,
  monthYear,
  quantityEntry,
  textEntry,
  usDate,
  wholeDollarEntry,
  type FilingGuide,
  type GuideContext,
  type GuideEntry,
  type GuideEntryGroup,
} from "@/lib/tax/filingGuide";
import { SHIPPING_REPORT_FIELD, parseShippingReportLines } from "./shippingReport";

/** Where the payment is made when Settings holds no link of its own. */
export const NC_DOR_EBUSINESS_CENTER_URL = "https://eservices.dor.nc.gov/aces/";

function header(ctx: GuideContext): GuideEntry[] {
  return [
    textEntry("Month ended", usDate(ctx.periodEnd)),
    textEntry("Date (beside the signature)", usDate(ctx.today)),
  ];
}

function entryGroups(fields: WorksheetFields, ctx: GuideContext): GuideEntryGroup[] {
  const noTransactions = !isNonZero(fields.gal_total_available);

  const part1: GuideEntry[] = [];
  const gallons = (key: string, box: string, always = false) => {
    if (always || isNonZero(fields[key])) part1.push(quantityEntry(box, fields[key]));
  };
  const dollars = (key: string, box: string, always = false) => {
    if (always || isNonZero(fields[key])) part1.push(wholeDollarEntry(box, fields[key]));
  };
  if (!noTransactions) {
    gallons("gal_beginning_inventory", "Line 1 — Beginning Inventory");
    gallons("gal_produced_for_sale", "Line 2 — Total Gallons Received", true);
    gallons("gal_total_available", "Line 3 — Total Gallons Available", true);
    if (isNonZero(fields.gal_allowable_deductions) || isNonZero(fields.gal_deduction_other)) {
      part1.push(
        quantityEntry(
          "Line 4a — Allowable Deductions",
          Number(fields.gal_allowable_deductions ?? 0) + Number(fields.gal_deduction_other ?? 0),
        ),
      );
    }
    gallons("gal_adjustments_part3", "Line 4b — Adjustments to Taxable Transactions");
    gallons("gal_military_part4", "Line 4c — Military Sales");
    gallons("gal_ending_inventory", "Line 4d — Ending Inventory");
    gallons("gal_taxable", "Line 5 — Total Taxable Gallons", true);
    dollars("cents_excise_due", "Line 6 — Total Excise Tax Due", true);
    dollars("cents_discount", "Line 7 — Discount");
    dollars("cents_net_tax_due", "Line 8 — Net Tax Due", true);
    dollars("cents_penalty", "Line 9 — Penalty");
    dollars("cents_interest", "Line 10 — Interest");
    dollars("cents_total_payment_due", "Line 11 — Total Payment Due", true);
  }

  const shipments = parseShippingReportLines(fields[SHIPPING_REPORT_FIELD]);
  const shippingEntries: GuideEntry[] = [];
  shipments.forEach((line, i) => {
    const n = i + 1;
    shippingEntries.push(textEntry(`Row ${n} — Invoice Date`, usDate(line.invoiceDate)));
    shippingEntries.push(textEntry(`Row ${n} — Invoice Number`, line.invoiceNumber ?? "—"));
    shippingEntries.push(
      textEntry(`Row ${n} — Wholesaler Name and Address`, [line.name, line.address].filter(Boolean).join(", ") || "—"),
    );
    shippingEntries.push(quantityEntry(`Row ${n} — Gallons`, line.gallons));
  });
  if (shipments.length > 0) shippingEntries.push(quantityEntry("Total Gallons", fields.gal_wholesale));

  return [
    { title: "Top of both forms", entries: header(ctx) },
    {
      title: "Form B-C-710 — Part 1",
      emptyText: "Nothing was sold this period. Fill in the \"No Transactions\" circle and leave Part 1 empty.",
      entries: part1,
    },
    {
      title: "Form B-C-715 — Shipping Report",
      emptyText: "No shipments to wholesalers this period. Fill in the \"No Transactions\" circle — the report is still due.",
      entries: shippingEntries,
    },
  ];
}

export const ncDorBeerExciseGuide: FilingGuide = {
  key: "nc_dor_beer_excise",
  method: "mail",
  portalName: "NC DOR, by post",
  fileSteps: (ctx) => [
    `Download both forms below. They already carry the brewery's details and the general manager's signature; this is the ${monthYear(ctx.periodEnd)} return.`,
    "Type the figures below into the boxes with the same names. Type them — NC DOR does not accept handwriting — and use no commas.",
    "Check that the general manager's signature and the date show on both forms.",
    "Save each finished form as a PDF and attach both below. Don't post them: the general manager prints and posts them once the tax is paid.",
  ],
  entryGroups,
  amountDueCents: (fields) =>
    fields.cents_total_payment_due == null ? null : floorCentsToWholeDollar(fields.cents_total_payment_due),
  mail: {
    steps: (ctx) => [
      "Download the two finished forms from the files below and print both. Check that your signature and the date show on each.",
      "Put both printed forms in an envelope. No payment goes in with them: it was made online.",
      `Post it to the address below, postmarked by ${usDate(ctx.dueDate)}. If that day is a weekend or state holiday, the next business day counts.`,
    ],
    enclose: ["Form B-C-710, signed and dated", "Form B-C-715, signed and dated"],
    addressLines: ["North Carolina Department of Revenue", "PO Box 25000", "Raleigh, NC 27640"],
  },
  pay: {
    steps: (amount, ctx) => [
      "Pay online in the NC DOR eBusiness Center. Sign in with the general manager's NCID.",
      `Choose the alcoholic beverage (beer) tax, the period ${monthYear(ctx.periodEnd)}, and pay ${amount}.`,
      "Choose bank draft and enter the bank details below — it has no fee. A card costs $2 per $100.",
      `Submit before 5 pm Eastern on the business day before ${usDate(ctx.dueDate)}. A late payment loses the 2% discount.`,
      "Save the confirmation page as a PDF before closing it — step 5 needs its confirmation number.",
    ],
    needsBankAccount: true,
    portal: { name: "NC DOR eBusiness Center", url: NC_DOR_EBUSINESS_CENTER_URL },
  },
  reference: {
    label: "Payment confirmation number",
    hint: "On the eBusiness Center confirmation page and in its email. If nothing was due, type \"No payment due\".",
  },
};
