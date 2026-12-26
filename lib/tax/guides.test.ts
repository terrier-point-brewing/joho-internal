import { describe, it, expect } from "vitest";
import "./parties";
import { listParties } from "./registry";
import { getFilingGuide, listFilingGuides } from "./guides";
import type { GuideContext, GuideEntryGroup } from "./filingGuide";
import { moneyEntry, quantityEntry, usDate, wholeDollarEntry, monthYear } from "./filingGuide";

const ctx: GuideContext = {
  periodStart: "2026-11-01",
  periodEnd: "2026-11-30",
  dueDate: "2026-12-15",
  today: "2026-12-01",
  identity: {
    "reg:federal_ttb:ttb_brewers_notice": "BR-NC-00000",
    "reg:irs:fein": "00-0000000",
    legal_name: "Example Brewing LLC",
    contact_name: "Pat Example",
  },
};

function entry(groups: GuideEntryGroup[], box: string) {
  return groups.flatMap((g) => g.entries).find((e) => e.box.startsWith(box));
}

describe("filing guides", () => {
  it("has a guide for every registered filing, and no guide without one", () => {
    const partyKeys = listParties().map((p) => p.key).sort();
    const guideKeys = listFilingGuides().map((g) => g.key).sort();
    expect(guideKeys).toEqual(partyKeys);
  });

  it.each(listFilingGuides().map((g) => [g.key, g] as const))("%s says how to file, pay and prove it", (_key, guide) => {
    expect(guide.fileSteps(ctx).length).toBeGreaterThan(0);
    expect(guide.pay.steps("$1.00", ctx).length).toBeGreaterThan(0);
    expect(guide.reference.label).not.toBe("");
    expect(guide.amountDueCents({})).toBeNull();
    // An empty worksheet must still render, not throw.
    expect(Array.isArray(guide.entryGroups({}, ctx))).toBe(true);
    if (guide.method === "mail") expect(guide.mail?.addressLines.length).toBeGreaterThan(0);
  });

  it("NC DOR beer excise: the finance controller never posts; the general manager does", () => {
    const guide = getFilingGuide("nc_dor_beer_excise")!;
    const controller = [...guide.fileSteps(ctx), ...guide.pay.steps("$1.00", ctx)].join(" ");
    expect(controller).not.toContain("postmarked");
    expect(guide.mail!.steps(ctx).join(" ")).toContain("postmarked by 12-15-2026");
  });
});

describe("formatting", () => {
  it("shows money for people and copies it for a portal", () => {
    expect(moneyEntry("x", 110887)).toEqual({ box: "x", value: "$1,108.87", copy: "1108.87" });
    expect(wholeDollarEntry("x", 89686)).toEqual({ box: "x", value: "$896", copy: "896" });
    expect(quantityEntry("x", 1483)).toEqual({ box: "x", value: "1,483", copy: "1483" });
    expect(quantityEntry("x", 316.82, 2).copy).toBe("316.82");
  });

  it("formats dates without drifting a day", () => {
    expect(usDate("2026-11-30")).toBe("11-30-2026");
    expect(monthYear("2026-11-30")).toBe("November 2026");
    expect(monthYear("2026-12-01")).toBe("December 2026");
  });
});

describe("NC DOR sales & use guide", () => {
  const guide = getFilingGuide("nc_dor_sales_use")!;
  // November 2026, as filed.
  const fields = {
    line1_gross_receipts: 1152406,
    line4_receipts: 1152406,
    line4_tax: 54739,
    line8_receipts: 1152406,
    line8_tax: 23048,
    line10_receipts: 1152406,
    line10_tax: 5762,
    line13_total: 83549,
    line15_total: 83549,
    line21_total_due: 83549,
    county_WAKE_2pct: 23048,
    county_WAKE_transit: 5762,
  };

  it("lists only the boxes that carry a figure, by line number", () => {
    const groups = guide.entryGroups(fields, ctx);
    const boxes = groups[0].entries.map((e) => e.box);
    expect(boxes[0]).toBe("Line 1 — Gross Receipts");
    expect(boxes.some((b) => b.startsWith("Line 5"))).toBe(false);
    expect(entry(groups, "Line 21")?.value).toBe("$835.49");
    expect(entry(groups, "Wake County — 2% Tax")?.copy).toBe("230.48");
  });

  it("pays line 21", () => {
    expect(guide.amountDueCents(fields)).toBe(83549);
  });

  it("says so when there were no sales", () => {
    const groups = guide.entryGroups({ line21_total_due: 0 }, ctx);
    expect(groups[0].entries).toEqual([]);
    expect(groups[0].emptyText).toMatch(/zero/);
  });
});

describe("NC DOR beer excise guide", () => {
  const guide = getFilingGuide("nc_dor_beer_excise")!;
  // November 2026, as filed.
  const fields = {
    gal_beginning_inventory: 0,
    gal_produced_for_sale: 1483,
    gal_total_available: 1483,
    gal_taxable: 1483,
    cents_excise_due: 91516,
    cents_discount: 1830,
    cents_net_tax_due: 89686,
    cents_total_payment_due: 89686,
    bc715_lines: "[]",
  };

  it("is posted, and paid online", () => {
    expect(guide.method).toBe("mail");
    expect(guide.mail?.addressLines).toEqual([
      "North Carolina Department of Revenue",
      "PO Box 25000",
      "Raleigh, NC 27640",
    ]);
    expect(guide.pay.portal?.url).toBe("https://eservices.dor.nc.gov/aces/");
  });

  it("pays the same whole-dollar figure the form's line 11 shows", () => {
    expect(guide.amountDueCents(fields)).toBe(89600);
    expect(entry(guide.entryGroups(fields, ctx), "Line 11")).toEqual({
      box: "Line 11 — Total Payment Due",
      value: "$896",
      copy: "896",
    });
  });

  it("asks for a zero shipping report when nothing went to wholesalers", () => {
    const shipping = guide.entryGroups(fields, ctx).find((g) => g.title?.includes("B-C-715"))!;
    expect(shipping.entries).toEqual([]);
    expect(shipping.emptyText).toMatch(/No Transactions/);
  });

  it("lists each wholesale invoice for the shipping report", () => {
    const withShipment = {
      ...fields,
      gal_wholesale: 62,
      bc715_lines: JSON.stringify([
        { invoiceDate: "2026-11-12", invoiceNumber: "INV-41", name: "Example Distributing", address: "1 Road, Raleigh NC", gallons: 62 },
      ]),
    };
    const shipping = guide.entryGroups(withShipment, ctx).find((g) => g.title?.includes("B-C-715"))!;
    expect(shipping.entries.map((e) => e.value)).toEqual([
      "11-12-2026",
      "INV-41",
      "Example Distributing, 1 Road, Raleigh NC",
      "62",
      "62",
    ]);
  });
});

describe("Wake County guides", () => {
  it("food & beverage: receipts in, tax owed out", () => {
    const guide = getFilingGuide("wake_county_food_beverage")!;
    const fields = { wake_gross_receipts_cents: 1152406, wake_applicable_receipts_cents: 655995, wake_tax_owed_cents: 6560 };
    expect(guide.entryGroups(fields, ctx)[0].entries.map((e) => e.value)).toEqual(["$11,524.06", "$6,559.95", "$65.60"]);
    expect(guide.amountDueCents(fields)).toBe(6560);
  });

  it("beer & wine: only the licences held", () => {
    const guide = getFilingGuide("wake_county_beer_wine")!;
    const fields = {
      wake_bw_fee_on_premise_malt_cents: 2500,
      wake_bw_fee_on_premise_wine_cents: 2500,
      wake_bw_total_fee_cents: 5000,
    };
    expect(guide.entryGroups(fields, ctx)[0].entries.map((e) => e.box)).toEqual([
      "Renew: On-premises malt beverage",
      "Renew: On-premises wine",
      "Total renewal fee",
    ]);
    expect(guide.amountDueCents(fields)).toBe(5000);
  });
});

describe("TTB guide", () => {
  const guide = getFilingGuide("ttb_beer_excise")!;
  const q3: GuideContext = { ...ctx, periodStart: "2026-07-01", periodEnd: "2026-09-30", dueDate: "2026-10-14", today: "2026-10-03" };
  // Q3 2026, as filed.
  const fields = {
    serial_number: "TR-2026-3",
    reporting_year: 2026,
    submission_version: "Original",
    payment_form: "ACH",
    bbl_produced: 316.82,
    bbl_total_available: 316.82,
    bbl_available_recon: 316.82,
    bbl_taxpaid_removals_total: 316.82,
    bbl_ending: 0,
    bbl_rate_reduced: 316.82,
    flag_contract_removals: 1,
    cents_total_tax: 110887,
    cents_amount_due: 110887,
    cents_amount_paid: 0,
    signer_date: "",
  };

  it("follows the online form's order and skips the zero lines", () => {
    const groups = guide.entryGroups(fields, q3);
    expect(groups.map((g) => g.title)[0]).toBe("Return header");
    expect(entry(groups, "3c. Excise Tax Period")?.value).toBe("July – September");
    expect(entry(groups, "1. Serial Number")?.copy).toBe("TR-2026-3");
    expect(entry(groups, "4. Brewer's Notice Number")?.value).toBe("BR-NC-00000");
    expect(entry(groups, "29.")?.copy).toBe("316.82");
    expect(entry(groups, "30.")).toBeUndefined();
    expect(entry(groups, "44.")?.value).toBe("0.00");
    expect(entry(groups, "46.")?.value).toBe("Yes");
  });

  it("fills the date signed and amount paid that the worksheet leaves blank", () => {
    const groups = guide.entryGroups(fields, q3);
    expect(entry(groups, "50. Date Signed")?.value).toBe("10-03-2026");
    expect(entry(groups, "2b.")?.value).toBe("$1,108.87");
    expect(entry(guide.entryGroups({ ...fields, cents_amount_paid: 50000 }, q3), "2b.")?.value).toBe("$500.00");
  });

  it("pays line 15", () => {
    expect(guide.amountDueCents(fields)).toBe(110887);
  });
});
