import type { ScopeGrants } from "./resolve";
import { ROOT } from "./scopes";

export type UserRole = "viewer" | "brewer" | "manager" | "finance" | "admin" | "custom" | "partner";

/**
 * The entire permission matrix, in one file.
 *
 * Reading these: a bare section key rolls down into every leaf under it by
 * dot-prefix, so `taproom: "operate"` also covers `taproom.access` and
 * `taproom.performance`; the explicit `taproom.targets: "read"` row clamps
 * that one leaf back down. Leaf-only holders (brewer in taproom) need an
 * explicit `.access` row, because a sibling leaf grant confers nothing on its
 * section.
 *
 * Every movement from the pre-scope-restructure bundles is recorded as an
 * `intentionalChange` row in lib/auth/__fixtures__/legacy-matrix.ts.
 */
export const ROLE_BUNDLES: Record<UserRole, ScopeGrants> = {
  admin: { [ROOT]: "admin" },

  manager: {
    taproom: "operate", "taproom.targets": "read",
    payroll: "operate",
    "production.access": "read",
    "production.export": "read", "production.partners": "read",
    "production.settings": "operate",
    // Square Item Mappings. When a new beer is brewed, keeping Square and the
    // app catalog in step is the taproom manager's job, not the brewer's —
    // so manager can read and edit mappings, and press "Refresh from Square"
    // (POST finance/sync-catalog opens for catalog:operate).
    catalog: "operate",
    // No finance key of any kind. The tax grant that used to sit here was
    // unreachable — every tax screen lives under /finance, which manager
    // cannot enter — so it was removed rather than made real. Manager holds
    // no `manage` anywhere; restoring any of this is a grant edit, not a code
    // change.
  },

  // The finance controller: runs the books, tax and payroll, and can read the
  // operations those numbers come from. Seeded by 20270104100000_finance_role.sql.
  finance: {
    // Bare `finance` rolls down into statements, transactions and all of tax.
    // `manage`, not `admin`: closing periods, coding transactions and filing
    // are in; revealing tax PII (finance.tax.pii at admin) stays with Admin.
    finance: "manage",
    // Full payroll — the only level that sees Gusto data and pay rates.
    payroll: "manage",
    // Read-only into what the books are built from: taproom sales, export
    // invoices, inventory on hand, partner accounts and Square item mappings.
    // No operate anywhere outside finance and payroll, and no `org` key, so
    // users, business settings and cron jobs stay with Admin.
    "taproom.access": "read",
    "taproom.performance": "read", "taproom.targets": "read",
    "production.access": "read",
    "production.export": "read", "production.inventory": "read",
    "production.partners": "read",
    catalog: "read",
  },

  brewer: {
    "taproom.access": "read",
    "taproom.performance": "read", "taproom.targets": "read",
    "production.access": "read",
    "production.brewing": "operate", "production.inventory": "operate",
    "production.export": "operate", "production.recipes": "operate",
    "production.partners": "operate", "production.settings": "manage",
    "production.equipment": "read",
    // Square Item Mappings — re-keyed from the production.settings grant that
    // used to carry it.
    catalog: "manage",
    // Excise rates are tax reference data rendered inside Export Settings.
    // A leaf-only grant: it confers nothing else in finance.
    "finance.tax.filing": "read",
    // The general manager holds this preset. Reports on finished tax returns
    // and the sign-off, nothing else in finance. Seeded by
    // 20270112090000_tax_gm_review.sql.
    "org.tax_signoff": "operate",
  },

  viewer: {
    "taproom.access": "read",
    "taproom.performance": "read", "taproom.targets": "read",
  },

  custom: {}, // grants come from user_permission_grants

  // An EXTERNAL login — a contract-brewing or wholesale partner. One leaf and
  // nothing else, ever: adding a second key here is how a partner starts
  // seeing the inside of the brewery. proxy.ts and the restrictive RLS policy
  // (20261118100000_partner_portal.sql) back this up independently.
  partner: { "partner.portal": "read" },
};
