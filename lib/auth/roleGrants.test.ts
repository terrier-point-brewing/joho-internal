import { describe, it, expect } from "vitest";
import { ROLE_BUNDLES } from "./roleGrants";
import { CAP } from "./capabilities";
import { can, effectiveLevel } from "./resolve";
import { SCOPES, ROOT, type ScopeKey, type Section } from "./scopes";

const SECTIONS: Section[] = ["taproom", "production", "finance", "payroll", "catalog", "brand", "marketing", "org", "partner"];

function isValidKey(key: string): boolean {
  return key === ROOT || key in SCOPES || (SECTIONS as string[]).includes(key);
}

describe("ROLE_BUNDLES", () => {
  it("only uses keys that are valid scopes, sections, or ROOT", () => {
    for (const bundle of Object.values(ROLE_BUNDLES)) {
      for (const key of Object.keys(bundle)) {
        expect(isValidKey(key)).toBe(true);
      }
    }
  });

  it("grants admin on all 35 scopes for the admin role", () => {
    const scopeKeys = Object.keys(SCOPES) as ScopeKey[];
    expect(scopeKeys.length).toBe(35);
    for (const scope of scopeKeys) {
      expect(effectiveLevel(ROLE_BUNDLES.admin, scope)).toBe("admin");
    }
  });

  it("gives every non-admin bundle admission to exactly the sections it can use", () => {
    // A section is reachable iff its `.access` leaf resolves at read or better.
    // Leaf-only holders need an explicit row; bare-section holders get it free
    // by prefix. Both paths are exercised here.
    expect(effectiveLevel(ROLE_BUNDLES.viewer, "taproom.access")).toBe("read");
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "taproom.access")).toBe("read");
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "production.access")).toBe("read");
    expect(effectiveLevel(ROLE_BUNDLES.manager, "production.access")).toBe("read");
    // manager holds bare `taproom`, so admission comes by prefix, not a row.
    expect(effectiveLevel(ROLE_BUNDLES.manager, "taproom.access")).toBe("operate");

    for (const role of ["viewer", "brewer", "manager"] as const) {
      expect(effectiveLevel(ROLE_BUNDLES[role], "finance.access")).toBeNull();
      expect(effectiveLevel(ROLE_BUNDLES[role], "brand.access")).toBeNull();
      // Marketing shipped with no bundle row at all. Admin reaches it through
      // its ROOT grant; opening it to anyone else is a grant edit in
      // Settings → Environment → Users, not a deploy. If this starts failing,
      // ROLE_BUNDLES was edited — and it must not be, because the live matrix
      // is role_permission_grants and the constant is only its seed.
      expect(effectiveLevel(ROLE_BUNDLES[role], "marketing.access")).toBeNull();
      expect(effectiveLevel(ROLE_BUNDLES[role], "marketing.accounts")).toBeNull();
    }
    expect(effectiveLevel(ROLE_BUNDLES.admin, "marketing.access")).toBe("admin");
    expect(effectiveLevel(ROLE_BUNDLES.viewer, "production.access")).toBeNull();
  });

  it("confines the external partner role to the portal — one leaf, and nothing resolves outside it", () => {
    expect(ROLE_BUNDLES.partner).toEqual({ "partner.portal": "read" });
    for (const scope of Object.keys(SCOPES) as ScopeKey[]) {
      if (scope === "partner.portal") continue;
      expect(effectiveLevel(ROLE_BUNDLES.partner, scope), scope).toBeNull();
    }
  });

  it("keeps every staff bundle out of the partner portal", () => {
    for (const role of ["viewer", "brewer", "manager", "finance", "custom"] as const) {
      expect(effectiveLevel(ROLE_BUNDLES[role], "partner.portal")).toBeNull();
    }
  });

  it("gives finance the books and payroll at manage, and read-only everywhere else it reaches", () => {
    const f = ROLE_BUNDLES.finance;
    for (const scope of ["finance.access", "finance.statements", "finance.transactions", "finance.tax", "finance.tax.filing", "payroll"] as const) {
      expect(effectiveLevel(f, scope), scope).toBe("manage");
    }
    // Revealing tax PII needs admin on the leaf; finance stops one short.
    expect(can(f, "finance.tax.pii", "admin")).toBe(false);
    for (const scope of Object.keys(SCOPES) as ScopeKey[]) {
      if (scope.startsWith("finance.") || scope === "payroll") continue;
      const level = effectiveLevel(f, scope);
      expect(level === null || level === "read", scope).toBe(true);
    }
    for (const scope of ["org.users", "org.business", "org.jobs", "brand.access", "marketing.access", "production.brewing", "partner.portal"] as const) {
      expect(effectiveLevel(f, scope), scope).toBeNull();
    }
  });

  it("has an empty custom bundle", () => {
    expect(ROLE_BUNDLES.custom).toEqual({});
  });

  it("grants manager no access to finance scopes, tax included", () => {
    expect(effectiveLevel(ROLE_BUNDLES.manager, "finance.access")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.manager, "finance.transactions")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.manager, "finance.statements")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.manager, "finance.tax")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.manager, "finance.tax.pii")).toBeNull();
  });

  it("grants manager no manage anywhere, and catalog at operate", () => {
    // Manager holds no `manage`: the only settings group they reach is
    // Catalog, which gates on catalog:read. Square Item Mappings is theirs
    // because keeping Square and the app catalog in step for a new beer is
    // the taproom manager's job — but "Refresh from Square" stays behind
    // finance.transactions:manage, so `operate` is the ceiling here.
    for (const level of Object.values(ROLE_BUNDLES.manager)) {
      expect(["read", "operate"]).toContain(level);
    }
    expect(effectiveLevel(ROLE_BUNDLES.manager, "catalog")).toBe("operate");
  });

  it("brewer's finance.tax.filing leaf confers nothing else in finance", () => {
    // The sibling-leaf rule is what lets a leaf be granted across a section
    // boundary without widening anyone into that section. Excise rates are the
    // live case: brewer reads them inside Export Settings and gains no finance.
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "finance.tax.filing")).toBe("read");
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "finance.access")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "finance.tax")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "finance.tax.pii")).toBeNull();
    expect(effectiveLevel(ROLE_BUNDLES.brewer, "finance.statements")).toBeNull();
  });

  it("applies the Targets rule for manager", () => {
    expect(effectiveLevel(ROLE_BUNDLES.manager, "taproom.targets")).toBe("read");
    expect(effectiveLevel(ROLE_BUNDLES.manager, "taproom.performance")).toBe("operate");
  });

  it("never grants the 'none' rung — that's a per-user revoke, not a static bundle concept", () => {
    for (const bundle of Object.values(ROLE_BUNDLES)) {
      for (const level of Object.values(bundle)) {
        expect(level).not.toBe("none");
      }
    }
  });
});

describe("CAP", () => {
  it("every entry's scope exists in SCOPES", () => {
    for (const cap of Object.values(CAP)) {
      expect(cap.scope in SCOPES).toBe(true);
    }
  });
});
