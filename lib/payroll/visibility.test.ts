import { describe, it, expect } from "vitest";
import { directReportIds } from "./visibility";

const staff = [
  { id: "boss", email: "Boss@Example.com", manager_id: null },
  { id: "mgr", email: "mgr@example.com", manager_id: "boss" },
  { id: "a", email: "a@example.com", manager_id: "mgr" },
  { id: "b", email: null, manager_id: "mgr" },
  { id: "loose", email: "loose@example.com", manager_id: null },
];

describe("directReportIds", () => {
  it("returns only direct reports — not the caller, not reports of reports", () => {
    expect([...directReportIds(staff, "mgr@example.com")].sort()).toEqual(["a", "b"]);
    expect([...directReportIds(staff, "boss@example.com")]).toEqual(["mgr"]);
  });

  it("matches the login email case-insensitively", () => {
    expect([...directReportIds(staff, " BOSS@example.com ")]).toEqual(["mgr"]);
  });

  it("is empty for a login with no reports, no employee row, or no email", () => {
    expect(directReportIds(staff, "a@example.com").size).toBe(0);
    expect(directReportIds(staff, "stranger@example.com").size).toBe(0);
    expect(directReportIds(staff, null).size).toBe(0);
  });
});
