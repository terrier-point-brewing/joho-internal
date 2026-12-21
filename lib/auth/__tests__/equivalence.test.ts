import { describe, it, expect } from "vitest";
import { can } from "../resolve";
import { CAP } from "../capabilities";
import { ROLE_BUNDLES, type UserRole } from "../roleGrants";
import { LEGACY_MATRIX } from "../__fixtures__/legacy-matrix";

const ROLES: UserRole[] = ["viewer", "brewer", "manager", "admin"];

/** Exact semantics of the retired lib/auth requireRole helper. */
function legacyRequireRole(role: UserRole, list: UserRole[]): boolean {
  return role === "admin" || list.includes(role);
}

describe("legacy role <-> scoped permission equivalence", () => {
  // 53 = 29 inherited from the original legacy-role -> scoped-permission
  // migration, plus 23 from the 2026-07-28 scope restructure, plus the
  // phantom-alerts GET lowered to taproomPerformanceRead the same day (brewer
  // and viewer both gain a read they were wrongly 403'd out of). Of the 23: 19 tax routes manager no longer reaches (their tax grant
  // was unreachable and was removed), and the excise-rates row, which already carried a
  // change and gained `manager: false`. The tips-passthrough row added by #284
  // is NOT among them: raising POST payroll/gl-reports/backfill from
  // payrollOperate to payrollManage put it back on the legacy default, so its
  // intentionalChange was dropped rather than inverted. The two
  // tip-exclusions rows (PUT/DELETE, 2026-10-19) carry the same change as the
  // shift-overrides row they sit beside: manager gains a new payrollDayOverride
  // route. The 4 Square-mapping routes that moved to the shared `catalog`
  // scope were among the 23 until 2026-11-09, when manager was granted
  // catalog:operate and they went back to their legacy answer, so their
  // intentionalChange rows were dropped (59 -> 55). The five Gusto routes
  // (gusto-report GET/POST, recompute-splits, payroll-department-mappings
  // GET/PUT) were raised to payrollManage on 2026-12-20 — Gusto information is
  // Finance and Admin only — so manager loses all five (55 -> 60). POST
  // finance/sync-catalog ("Refresh from Square") was lowered to catalogOperate
  // on 2026-12-21 so brewer and manager can press it without an admin (60 -> 61).
  //
  // This count is the whole point of the fixture: a bundle edit that moves any
  // (route, role) answer WITHOUT a recorded reason fails here rather than
  // shipping as silent drift.
  it("fixture has exactly 216 rows, 61 with an intentional change, every reason non-empty", () => {
    expect(LEGACY_MATRIX).toHaveLength(216);

    const changed = LEGACY_MATRIX.filter((row) => row.intentionalChange);
    expect(changed).toHaveLength(61);

    for (const row of changed) {
      expect(row.intentionalChange!.reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("every (route, role) pair matches legacy behaviour, except the 59 documented changes", () => {
    let assertions = 0;

    for (const row of LEGACY_MATRIX) {
      for (const role of ROLES) {
        const cap = CAP[row.capability];
        const expected = row.intentionalChange?.[role] ?? legacyRequireRole(role, row.legacy);

        expect(
          can(ROLE_BUNDLES[role], cap.scope, cap.level),
          `${row.method} ${row.route} / ${role}`
        ).toBe(expected);

        assertions++;
      }
    }

    expect(assertions).toBe(864);
  });
});
