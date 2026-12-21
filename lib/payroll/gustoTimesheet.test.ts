import { describe, it, expect } from "vitest";
import { buildTimesheet, type TimesheetEmployee, type TimesheetAppEntry } from "./gustoTimesheet";

const emp = (o: Partial<TimesheetEmployee>): TimesheetEmployee => ({
  id: "e", firstName: "Pat", lastName: "Pour", jobTitle: "Bartender", workerCode: "bbb222", standardWeeklyHours: null, ...o,
});
const entry = (o: Partial<TimesheetAppEntry>): TimesheetAppEntry => ({
  employeeId: "e", hours: 0, bonusCents: 0, paycheckTipsCents: 0, reportedCashTipsCents: 0, ...o,
});

const STAFF = [
  emp({ id: "tap", firstName: "Terry", lastName: "Tap", jobTitle: "Taproom Manager", workerCode: "ccc333", standardWeeklyHours: 20 }),
  emp({}),
  emp({ id: "brew", firstName: "Sam", lastName: "Brewer", jobTitle: "Brewer", workerCode: "aaa111", standardWeeklyHours: 40 }),
];

describe("buildTimesheet", () => {
  it("writes Gusto's exact template layout, in last-name order", () => {
    const { csv } = buildTimesheet(STAFF, [], "biweekly");
    expect(csv).toBe([
      "last_name,first_name,title,worker_code,regular_hours,overtime_hours,double_overtime_hours,missed_break_hours,bonus,commission,paycheck_tips,cash_tips,correction_payment,reimbursement,personal_note",
      "Brewer,Sam,Brewer (Primary),aaa111,80.00,0.0,0.0,0.0,,,,,,0.0,",
      "Pour,Pat,Bartender (Primary),bbb222,0.00,0.0,0.0,0.0,,,,,,0.0,",
      "Tap,Terry,Taproom Manager (Primary),ccc333,40.00,0.0,0.0,0.0,,,,,,0.0,",
      "",
    ].join("\n"));
  });

  it("writes tracked hours, bonus and tips for shift staff; zero money stays blank", () => {
    const { rows, csv } = buildTimesheet(STAFF, [
      entry({ hours: 24.3667, bonusCents: 1250, paycheckTipsCents: 30455, reportedCashTipsCents: 400 }),
    ], "biweekly");
    expect(rows[1]).toMatchObject({ regularHours: 24.3667, hoursSource: "app", appHoursNotWritten: null });
    expect(csv.split("\n")[2]).toBe("Pour,Pat,Bartender (Primary),bbb222,24.37,0.0,0.0,0.0,12.50,,304.55,4.00,,0.0,");
  });

  it("standing hours follow the pay frequency", () => {
    expect(buildTimesheet(STAFF, [], "weekly").rows.map((r) => r.regularHours)).toEqual([40, 0, 20]);
  });

  it("keeps standing hours when the person also worked shifts, still writes their tips, and reports the hours", () => {
    const { rows } = buildTimesheet(STAFF, [entry({ employeeId: "tap", hours: 6.5, paycheckTipsCents: 5000 })], "biweekly");
    expect(rows[2]).toMatchObject({
      regularHours: 40, hoursSource: "standard", appHoursNotWritten: 6.5, paycheckTipsCents: 5000,
    });
  });

  it("lists rows with no worker code", () => {
    const { missingWorkerCode } = buildTimesheet([emp({ workerCode: null }), emp({ id: "x", lastName: "Zed" })], [], "biweekly");
    expect(missingWorkerCode.map((r) => r.lastName)).toEqual(["Pour"]);
  });

  it("quotes a name containing a comma", () => {
    const { csv } = buildTimesheet([emp({ lastName: "O'Neil, Jr" })], [], "biweekly");
    expect(csv.split("\n")[1].startsWith('"O\'Neil, Jr",Pat,')).toBe(true);
  });
});
