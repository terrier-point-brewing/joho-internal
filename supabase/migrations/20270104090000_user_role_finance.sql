-- The finance controller role. ALTER TYPE ... ADD VALUE cannot be used in the
-- transaction that adds it, so the value lands alone here and its grants are
-- seeded in 20270104100000_finance_role.sql.
alter type user_role add value if not exists 'finance';
