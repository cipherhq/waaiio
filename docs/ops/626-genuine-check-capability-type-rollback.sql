-- Rollback of M626 (capability_type 'genuine_check'). NOT a migration. Tested by
-- lib/__tests__/genuine-check-capability-626.pg.test.ts.
--
-- READ FIRST:
--   * PostgreSQL cannot drop an enum label, so there is nothing to undo in the catalog: the label
--     'genuine_check' stays in capability_type, unused. That is harmless: no code path writes it until the
--     genuine-check app ships, and an unused label changes no query.
--   * If the genuine-check app has shipped, revert the app first, then remove every row that holds the value.
--     Two tables have a capability_type column: business_capabilities and capability_overrides (M027; the
--     admin grant function writes both, M301). The block below deletes the rows holding 'genuine_check' from
--     both, and nothing else.
--   * Rebuilding the enum without the label is NOT part of this rollback: it would rewrite every column of
--     the type and needs its own reviewed migration and Owner approval.
BEGIN;

DELETE FROM public.business_capabilities WHERE capability::text = 'genuine_check';
DELETE FROM public.capability_overrides WHERE capability::text = 'genuine_check';

COMMIT;
