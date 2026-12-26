import { describe, expect, it, vi } from "vitest";
import { getFilingGuide } from "./guides";
import type { GuideContext } from "./filingGuide";
import { filesNeeded } from "./completeForm";
import { approvalRequestProblems, formsNeeded, isLocked, managerSteps, reviewState, signOffProblems } from "./managerReview";
import { renderApprovedEmail, renderReviewEmail } from "./reviewEmail";
import { approveTask, signOffTask, withdrawApproval, type TaxReport } from "./reviews";
import { completeTask } from "./tasks";
import type { TaxTask } from "./types";

const ctx: GuideContext = {
  periodStart: "2026-11-01", periodEnd: "2026-11-30", dueDate: "2026-12-15", today: "2026-12-01", identity: {},
};
const mail = getFilingGuide("nc_dor_beer_excise");
const online = getFilingGuide("nc_dor_sales_use");

const blank = {
  status: "open" as TaxTask["status"],
  gm_approval_requested_at: null, gm_approved_at: null, gm_handed_off_at: null, gm_reviewed_at: null,
};
const sent = { ...blank, gm_approval_requested_at: "a" };
const approved = { ...sent, gm_approved_at: "b" };
const completed = { ...blank, status: "completed" as const };

describe("reviewState", () => {
  it("walks from preparing to signed off", () => {
    expect(reviewState(blank)).toBe("none");
    expect(reviewState(sent)).toBe("approval");
    expect(reviewState(approved)).toBe("approved");
    expect(reviewState({ ...approved, status: "completed", gm_handed_off_at: "c" })).toBe("report");
    expect(reviewState({ ...approved, status: "completed", gm_handed_off_at: "c", gm_reviewed_at: "d" })).toBe("done");
  });

  it("leaves returns completed before reviews existed alone", () => {
    expect(reviewState(completed)).toBe("none");
  });

  it("locks the figures from the moment they are sent", () => {
    expect([blank, sent, approved, completed].map(isLocked)).toEqual([false, true, true, true]);
  });
});

describe("asking for approval", () => {
  const ok = { computed: true, warningCount: 0, warningsAcknowledged: false, filesAttached: 2, formsNeeded: 2 };

  it("needs figures, answered warnings and, for paper, every form", () => {
    expect(formsNeeded(mail)).toBe(2);
    expect(formsNeeded(online)).toBe(0);
    expect(approvalRequestProblems(ok)).toEqual([]);
    expect(approvalRequestProblems({ ...ok, computed: false, warningCount: 1, filesAttached: 1 })).toHaveLength(3);
  });

  it("counts the payment proof on top of the forms when recording it", () => {
    expect(filesNeeded(mail, 89600)).toBe(3);
    expect(filesNeeded(mail, 0)).toBe(2);
    expect(filesNeeded(online, 100)).toBe(1);
  });
});

describe("the general manager's part", () => {
  it("includes posting only for a return that goes by mail", () => {
    expect(managerSteps(mail, ctx).join(" ")).toContain("postmarked by 12-15-2026");
    expect(managerSteps(online, ctx).join(" ")).toContain("nothing to post");
  });

  it("needs a real, past posting date for mail and nothing for online", () => {
    const by = { byMail: true, today: "2026-12-10" };
    expect(signOffProblems({ mailed_on: null }, by)).toHaveLength(1);
    expect(signOffProblems({ mailed_on: "2026-12-11" }, by)).toHaveLength(1);
    expect(signOffProblems({ mailed_on: "2026-12-10" }, by)).toEqual([]);
    expect(signOffProblems({ mailed_on: null }, { ...by, byMail: false })).toEqual([]);
  });

  const report = {
      label: "NC DOR — Beer Excise",
      identity: {},
      requestedBy: "fc@example.com",
      approvedBy: "gm@example.com",
      completedBy: "fc@example.com",
      reviewedBy: null,
      task: {
        ...approved, status: "completed", gm_handed_off_at: "c",
        id: "T1", period_start: "2026-11-01", period_end: "2026-11-30", due_date: "2026-12-15",
        amount_paid_cents: 89600, confirmation_number: "ABC-1", submitted_on: "2026-12-01", notes: "<b>late</b>",
      } as TaxTask,
    } satisfies TaxReport;

  it("emails for approval first, then tells the finance controller to go ahead", () => {
    const waiting = { ...report, task: { ...report.task, ...sent } };
    const ask = renderReviewEmail(waiting, mail);
    expect(ask.subject).toContain("needs your approval");
    expect(ask.html).toContain("nothing is submitted or paid until you do");
    expect(renderApprovedEmail(waiting, mail).subject).toContain("approved, ready to pay");
  });

  it("emails what was submitted, escaped, with the steps", () => {
    const { subject, html } = renderReviewEmail(report, mail);
    expect(subject).toContain("November 2026 — ready for you to review and post");
    expect(html).toContain("$896.00");
    expect(html).toContain("ABC-1");
    expect(html).toContain("&lt;b&gt;late&lt;/b&gt;");
    expect(html).toContain("postmarked by");
  });
});

/** Records the update payload and filters, and answers with `row`. */
function stub(row: unknown) {
  const calls: { update?: Record<string, unknown>; filters: unknown[][] } = { filters: [] };
  const q: Record<string, unknown> = {
    update: vi.fn((v) => { calls.update = v; return q; }),
    eq: vi.fn((...a) => { calls.filters.push(a); return q; }),
    is: vi.fn((...a) => { calls.filters.push(a); return q; }),
    select: vi.fn(() => q),
    single: async () => ({ data: row, error: null }),
    maybeSingle: async () => ({ data: row, error: null }),
  };
  return { sb: { from: () => q } as never, calls };
}

describe("handing over and signing off", () => {
  const base = { confirmation_number: "1", amount_paid_cents: 1, submitted_on: "2026-12-01", notes: null, userId: "U" };

  it("a hand-over clears an earlier sign-off; an old filing's correction starts none", async () => {
    const a = stub({});
    await completeTask(a.sb, "T1", { ...base, handOff: true });
    expect(a.calls.update).toMatchObject({ gm_reviewed_at: null, gm_reviewed_by: null });
    expect(a.calls.update!.gm_handed_off_at).toEqual(expect.any(String));
    const b = stub({});
    await completeTask(b.sb, "T1", { ...base, handOff: false });
    expect(b.calls.update).not.toHaveProperty("gm_handed_off_at");
  });

  it("signs off only the version that was read", async () => {
    const { sb, calls } = stub(null);
    expect(await signOffTask(sb, "T1", { handedOffAt: "V1", mailedOn: null, userId: "GM" })).toBeNull();
    expect(calls.filters).toContainEqual(["gm_handed_off_at", "V1"]);
    expect(calls.filters).toContainEqual(["gm_reviewed_at", null]);
  });

  it("approves only the version that was read; taking it back discards the approval", async () => {
    const a = stub(null);
    expect(await approveTask(a.sb, "T1", { requestedAt: "V1", userId: "GM" })).toBeNull();
    expect(a.calls.filters).toContainEqual(["gm_approval_requested_at", "V1"]);
    expect(a.calls.filters).toContainEqual(["status", "open"]);
    const b = stub({});
    await withdrawApproval(b.sb, "T1");
    expect(b.calls.update).toMatchObject({ gm_approval_requested_at: null, gm_approved_at: null, gm_approved_by: null });
  });
});
