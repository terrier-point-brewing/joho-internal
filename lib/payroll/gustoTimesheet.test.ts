import { describe, it, expect } from "vitest";
import { parseTimesheetTemplate, fillTimesheet, type TimesheetAppEntry } from "./gustoTimesheet";

const TEMPLATE = [
  "last_name,first_name,title,worker_code,regular_hours,overtime_hours,double_overtime_hours,missed_break_hours,bonus,commission,paycheck_tips,cash_tips,correction_payment,reimbursement,personal_note",
  "Brewer,Sam,Brewer (Primary),aaa111,80.0,0.0,0.0,0.0,,,,,,0.0,",
  "Pour,Pat,Bartender (Primary),bbb222,0.0,0.0,0.0,0.0,,,,,,0.0,",
  "Tap,Terry,Taproom Manager (Primary),ccc333,40.0,0.0,0.0,0.0,,,,,,0.0,",
  "",
].join("\n");

const entry = (o: Partial<TimesheetAppEntry>): TimesheetAppEntry => ({
  firstName: "Pat", lastName: "Pour", hours: 0, bonusCents: 0, paycheckTipsCents: 0, reportedCashTipsCents: 0, ...o,
});

describe("parseTimesheetTemplate", () => {
  it("reads header and rows, dropping the trailing blank line", () => {
    const t = parseTimesheetTemplate(TEMPLATE);
    expect(t.header).toHaveLength(15);
    expect(t.rows).toHaveLength(3);
  });

  it("rejects a file that isn't the template", () => {
    expect(() => parseTimesheetTemplate("Last Name,First Name,Amount\nA,B,1\n")).toThrow(/missing columns/);
    expect(() => parseTimesheetTemplate("")).toThrow(/empty/);
  });

  it("handles a BOM, CRLF and quoted commas", () => {
    const t = parseTimesheetTemplate(
      "\uFEFFlast_name,first_name,regular_hours,bonus,paycheck_tips,cash_tips,personal_note\r\n\"O'Neil, Jr\",Al,0.0,,,,\"said \"\"hi\"\"\"\r\n",
    );
    expect(t.rows[0][0]).toBe("O'Neil, Jr");
    expect(t.rows[0][6]).toBe('said "hi"');
  });
});

describe("fillTimesheet", () => {
  const template = parseTimesheetTemplate(TEMPLATE);

  it("writes hours, bonus and tips onto a matched hourly row and leaves the rest alone", () => {
    const out = fillTimesheet(template, [
      entry({ hours: 24.3667, bonusCents: 1250, paycheckTipsCents: 30455, reportedCashTipsCents: 400 }),
    ]);
    expect(out.rows[1].source).toBe("app");
    expect(out.rows[1].cells.join(",")).toBe(
      "Pour,Pat,Bartender (Primary),bbb222,24.37,0.0,0.0,0.0,12.50,,304.55,4.00,,0.0,",
    );
    expect(out.rows[0]).toMatchObject({ source: "untouched", cells: template.rows[0] });
    expect(out.missingFromTemplate).toEqual([]);
  });

  it("leaves zero money blank, as the template does", () => {
    const out = fillTimesheet(template, [entry({ hours: 5 })]);
    expect(out.rows[1].cells.slice(8, 12)).toEqual(["", "", "", ""]);
  });

  it("keeps Gusto's standing hours on a salaried row but still writes tips, and reports the shift hours", () => {
    const out = fillTimesheet(template, [
      entry({ firstName: "terry", lastName: " TAP ", hours: 6.5, paycheckTipsCents: 5000 }),
    ]);
    expect(out.rows[2].source).toBe("gusto_default");
    expect(out.rows[2].cells[4]).toBe("40.0");
    expect(out.rows[2].cells[10]).toBe("50.00");
    expect(out.rows[2].appHoursNotWritten).toBe(6.5);
  });

  it("reports an app entry with pay that has no template row, and ignores an empty one", () => {
    const ghost = entry({ firstName: "New", lastName: "Hire", hours: 8 });
    const out = fillTimesheet(template, [ghost, entry({ firstName: "Gone", lastName: "Away" })]);
    expect(out.missingFromTemplate).toEqual([ghost]);
  });

  it("round-trips: an unfilled template comes back byte-identical", () => {
    expect(fillTimesheet(template, []).csv).toBe(TEMPLATE);
  });
});
