-- Seeds the `finance` preset: the finance controller. Mirrors
-- ROLE_BUNDLES.finance in lib/auth/roleGrants.ts (roleBundleSeedParity.test.ts
-- holds the two together).
--
-- Finance and payroll at `manage` — books, tax, period close, and the Gusto
-- side of payroll. Read-only into the operations those numbers come from.
-- Nothing under `org`, and finance.tax.pii stops below the `admin` a reveal
-- needs. Like the other presets it is editable afterwards in
-- Settings > Environment > Users, so this is a starting point, not a ceiling.
insert into role_permission_grants (role, scope, level) values
  ('finance', 'finance',              'manage'),
  ('finance', 'payroll',              'manage'),
  ('finance', 'taproom.access',       'read'),
  ('finance', 'taproom.performance',  'read'),
  ('finance', 'taproom.targets',      'read'),
  ('finance', 'production.access',    'read'),
  ('finance', 'production.export',    'read'),
  ('finance', 'production.inventory', 'read'),
  ('finance', 'production.partners',  'read'),
  ('finance', 'catalog',              'read')
on conflict (role, scope) do nothing;
