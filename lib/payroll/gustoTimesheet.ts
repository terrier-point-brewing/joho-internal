/**
 * Builds Gusto's "timesheet" CSV (Run payroll → upload hours) straight from
 * the app — no template download. The column set and order are Gusto's own,
 * taken from its template; Gusto keys each row on `worker_code`.
 *
 * Rules:
 *  - One row per active employee, by last name then first name (Gusto's order).
 *  - Salaried staff carry standing hours (standard weekly hours × weeks in the
 *    pay period). Those are written as-is; shift hours the app tracked for the
 *    same person are NOT added on top, and are reported so the reader knows.
 *  - Everyone else gets the app's hours for the period (0 with no shifts).
 *  - Bonus, paycheck tips and reported cash tips come from the app's entry.
 *    Money cells are left blank rather than "0.00", as Gusto's template does.
 *  - A row with no worker code can't be matched by Gusto, so the file is not
 *    complete until every row has one — `missingWorkerCode` lists them.
 */

export const TIMESHEET_HEADER = [
  "last_name",
  "first_name",
  "title",
  "worker_code",
  "regular_hours",
  "overtime_hours",
  "double_overtime_hours",
  "missed_break_hours",
  "bonus",
  "commission",
  "paycheck_tips",
  "cash_tips",
  "correction_payment",
  "reimbursement",
  "personal_note",
] as const;

export interface TimesheetEmployee {
  id: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
  workerCode: string | null;
  /** Standing hours per week (salaried staff); null = paid on tracked hours. */
  standardWeeklyHours: number | null;
}

/** The app's figures for one employee, already adjusted (effective_*). */
export interface TimesheetAppEntry {
  employeeId: string;
  hours: number;
  bonusCents: number;
  paycheckTipsCents: number;
  reportedCashTipsCents: number;
}

export interface TimesheetRow {
  employeeId: string;
  firstName: string;
  lastName: string;
  title: string;
  workerCode: string | null;
  regularHours: number;
  /** "standard" = standing hours; "app" = hours the app tracked. */
  hoursSource: "standard" | "app";
  /** Shift hours the app tracked for someone on standing hours (> 0 only). */
  appHoursNotWritten: number | null;
  bonusCents: number;
  paycheckTipsCents: number;
  reportedCashTipsCents: number;
}

export interface BuiltTimesheet {
  rows: TimesheetRow[];
  missingWorkerCode: TimesheetRow[];
  csv: string;
}

const WEEKS_PER_PERIOD = { weekly: 1, biweekly: 2 } as const;

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const money = (cents: number) => (cents > 0 ? (cents / 100).toFixed(2) : "");

export function buildTimesheet(
  employees: TimesheetEmployee[],
  entries: TimesheetAppEntry[],
  frequency: "weekly" | "biweekly",
): BuiltTimesheet {
  const entryById = new Map(entries.map((e) => [e.employeeId, e]));

  const rows: TimesheetRow[] = [...employees]
    .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName))
    .map((emp) => {
      const entry = entryById.get(emp.id);
      const standing = emp.standardWeeklyHours != null
        ? emp.standardWeeklyHours * WEEKS_PER_PERIOD[frequency]
        : null;
      return {
        employeeId: emp.id,
        firstName: emp.firstName,
        lastName: emp.lastName,
        // Gusto labels the job each row pays as "<title> (Primary)".
        title: `${emp.jobTitle} (Primary)`,
        workerCode: emp.workerCode,
        regularHours: standing ?? entry?.hours ?? 0,
        hoursSource: standing != null ? "standard" : "app",
        appHoursNotWritten: standing != null && entry && entry.hours > 0 ? entry.hours : null,
        bonusCents: entry?.bonusCents ?? 0,
        paycheckTipsCents: entry?.paycheckTipsCents ?? 0,
        reportedCashTipsCents: entry?.reportedCashTipsCents ?? 0,
      };
    });

  const line = (r: TimesheetRow): string[] => [
    r.lastName,
    r.firstName,
    r.title,
    r.workerCode ?? "",
    r.regularHours.toFixed(2),
    "0.0", // overtime_hours — the app doesn't split overtime out
    "0.0", // double_overtime_hours
    "0.0", // missed_break_hours
    money(r.bonusCents),
    "", // commission
    money(r.paycheckTipsCents),
    money(r.reportedCashTipsCents),
    "", // correction_payment
    "0.0", // reimbursement
    "", // personal_note
  ];

  const csv =
    [[...TIMESHEET_HEADER], ...rows.map(line)].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";

  return { rows, missingWorkerCode: rows.filter((r) => !r.workerCode), csv };
}
