/**
 * How to file NC DOR Sales & Use (Form E-500): online, on NC DOR's e-Services
 * site, paid by bank draft on the same visit. The portal's boxes carry the
 * paper form's line numbers, so every entry is named by its line.
 */
import type { WorksheetFields } from "@/lib/tax/types";
import { NC_COUNTIES } from "./rates";
import {
  isNonZero,
  moneyEntry,
  monthYear,
  type FilingGuide,
  type GuideEntry,
  type GuideEntryGroup,
} from "@/lib/tax/filingGuide";

/** Lines 4-12 of the E-500, in form order. */
const RATE_LINE_NAMES: [number, string][] = [
  [4, "General State Rate 4.75%"],
  [5, "3% State Rate"],
  [6, "Modular & Manufactured Homes"],
  [7, "2% Food Rate"],
  [8, "2% County Rate"],
  [9, "2.25% County Rate"],
  [10, "0.5% Transit County Rate"],
  [11, "0.25% Transit County Rate"],
  [12, "1% Additional County Rate"],
];

function entryGroups(fields: WorksheetFields): GuideEntryGroup[] {
  const lines: GuideEntry[] = [];
  const add = (key: string, box: string) => {
    if (isNonZero(fields[key])) lines.push(moneyEntry(box, fields[key]));
  };

  add("line1_gross_receipts", "Line 1 — Gross Receipts");
  add("line2_sales_for_resale", "Line 2 — Sales for Resale");
  add("line3_exempt", "Line 3 — Exempt Sales");
  for (const [n, name] of RATE_LINE_NAMES) {
    add(`line${n}_purchases`, `Line ${n} — ${name}: Purchases for Use`);
    add(`line${n}_receipts`, `Line ${n} — ${name}: Receipts`);
    add(`line${n}_tax`, `Line ${n} — ${name}: Tax`);
  }
  add("line13_total", "Line 13 — Total Tax Due");
  add("line14_excess", "Line 14 — Excess Collections");
  add("line16_penalty", "Line 16 — Penalty");
  add("line17_interest", "Line 17 — Interest");
  add("line18_less_prepay", "Line 18 — Less: Prepayment");
  add("line19_prepay_next", "Line 19 — Prepayment for Next Period");
  add("line20_credit", "Line 20 — Credit");
  if (lines.length > 0) lines.push(moneyEntry("Line 21 — Total Due", fields.line21_total_due));

  const counties: GuideEntry[] = [];
  for (const c of NC_COUNTIES) {
    const add2 = (suffix: string, rate: string) => {
      const key = `county_${c.code}_${suffix}`;
      if (isNonZero(fields[key])) counties.push(moneyEntry(`${c.name} County — ${rate}`, fields[key]));
    };
    add2("2pct", "2% Tax");
    add2("225pct", "2.25% Tax");
    add2("transit", "Transit Tax");
  }

  const groups: GuideEntryGroup[] = [
    {
      title: "Form E-500",
      emptyText: "No sales this period. File the return with every box at zero.",
      entries: lines,
    },
  ];
  if (counties.length > 0) groups.push({ title: "County schedule (Form E-536)", entries: counties });
  return groups;
}

export const ncDorSalesUseGuide: FilingGuide = {
  key: "nc_dor_sales_use",
  method: "online",
  portalName: "NC DOR e-Services",
  fileSteps: (ctx) => [
    `Open the portal, sign in with the general manager's login, and start a Sales and Use Tax return (Form E-500) for ${monthYear(ctx.periodEnd)}.`,
    "When it asks who is filing, use the account number below. The return is in the general manager's name, not yours.",
    "Type each figure below into the box with the same line number. Leave every other box empty.",
    "Before you submit, the portal's Total Due must match Line 21 below. If it doesn't, stop and tell an admin.",
  ],
  entryGroups,
  amountDueCents: (fields) => (fields.line21_total_due == null ? null : Number(fields.line21_total_due)),
  pay: {
    steps: (amount) => [
      `Pay ${amount} on the portal's payment page, straight after the return.`,
      "Choose bank draft and enter the bank details below. A card adds a fee.",
      "Keep the confirmation page open — step 5 needs its confirmation number. Save it as a PDF.",
    ],
    needsBankAccount: true,
  },
  reference: {
    label: "Confirmation number",
    hint: "On the portal's confirmation page, shown after you submit.",
  },
};
