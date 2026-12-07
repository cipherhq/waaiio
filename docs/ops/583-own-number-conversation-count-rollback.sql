-- Rollback of M583 (own-number conversation count). NOT a migration: copy into a new, reviewed migration
-- with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/own-number-conversation-count-583.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app part first (checkConversationLimit calls svc_own_number_in_use; it and the billing
--     and usage pages read the new column).
--     The app from before part C works with or without the column.
--   * Dropping the column loses this month's own-number counts, so a shop that was on its own number
--     this month can hit the limit at once.
--   * M081 body, with M193's search_path = public and M351's service_role-only ACL restated.
BEGIN;

CREATE OR REPLACE FUNCTION public.increment_message_usage(
  p_business_id uuid,
  p_direction text,       -- 'inbound', 'outbound', or 'template'
  p_is_new_conversation boolean DEFAULT false
) RETURNS void AS $$
DECLARE
  v_month text := to_char(now(), 'YYYY-MM');
BEGIN
  INSERT INTO conversation_usage (
    business_id, month_key,
    conversation_count,
    inbound_count,
    outbound_count,
    template_count,
    last_message_at
  ) VALUES (
    p_business_id, v_month,
    CASE WHEN p_is_new_conversation THEN 1 ELSE 0 END,
    CASE WHEN p_direction = 'inbound' THEN 1 ELSE 0 END,
    CASE WHEN p_direction = 'outbound' THEN 1 ELSE 0 END,
    CASE WHEN p_direction = 'template' THEN 1 ELSE 0 END,
    now()
  )
  ON CONFLICT (business_id, month_key)
  DO UPDATE SET
    conversation_count = conversation_usage.conversation_count +
      CASE WHEN p_is_new_conversation THEN 1 ELSE 0 END,
    inbound_count = conversation_usage.inbound_count +
      CASE WHEN p_direction = 'inbound' THEN 1 ELSE 0 END,
    outbound_count = conversation_usage.outbound_count +
      CASE WHEN p_direction = 'outbound' THEN 1 ELSE 0 END,
    template_count = conversation_usage.template_count +
      CASE WHEN p_direction = 'template' THEN 1 ELSE 0 END,
    last_message_at = now(),
    updated_at = now();
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.increment_message_usage(uuid, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.increment_message_usage(uuid, text, boolean) FROM anon;
REVOKE ALL ON FUNCTION public.increment_message_usage(uuid, text, boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.increment_message_usage(uuid, text, boolean) TO service_role;

-- increment_message_usage no longer calls the rule, so its two functions can go.
DROP FUNCTION IF EXISTS public.svc_own_number_in_use(uuid);
DROP FUNCTION IF EXISTS private.own_number_in_use(uuid);

ALTER TABLE public.conversation_usage DROP COLUMN IF EXISTS own_number_conversation_count;

COMMIT;
