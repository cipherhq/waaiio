-- Rollback of M567 (chats that started before a connect). NOT a migration: copy into a new, reviewed
-- migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/shared-conversation-after-connect-567-db.test.ts.
--
-- READ FIRST (r5 review B, BC2):
--   * Restores the M493 body exactly. No data changes; grants and owner stay.
--   * Chats still inside their 24 hours after a connect stop: the customer's next message on the shared
--     number starts over and gets the moved-shop reply from the app. Payments are not affected.
--   * The app release of slice S2b may stay: without the "moved" field it only stops answering old
--     buttons with that reply. Reverting that app release after any shop has connected brings back the
--     "Your business selection changed" loop, so then fix forward, or first move those shops to the
--     shared number with the support way out.
BEGIN;

CREATE OR REPLACE FUNCTION public.get_shared_conversation(p_phone text, p_channel_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_binding public.bot_conversation_bindings%ROWTYPE;
  v_session public.bot_sessions%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.whatsapp_channels WHERE id = p_channel_id
    AND channel_type = 'shared' AND is_active AND connection_status = 'active') THEN
    RETURN jsonb_build_object('version', 0);
  END IF;
  SELECT * INTO v_binding FROM public.bot_conversation_bindings
    WHERE whatsapp_number = p_phone AND channel_id = p_channel_id;
  -- A pending explicit choice takes precedence over an earlier merchant conversation.
  SELECT * INTO v_session FROM public.bot_sessions
    WHERE whatsapp_number = p_phone AND business_id IS NULL AND is_active
      AND expires_at > now() AND current_step IN ('select_business_suggestion', 'greeting', 'directory_search', 'directory_results')
      AND session_data->>'_inbound_channel_id' = p_channel_id::text
      AND session_data->>'_conversation_version' = coalesce(v_binding.version, 0)::text
      AND NOT (session_data ? '_pending_stop' OR session_data ? '_pending_stop_choice')
    LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('version', coalesce(v_binding.version, 0), 'business_id', v_binding.business_id, 'session', to_jsonb(v_session));
  END IF;
  SELECT s.* INTO v_session FROM public.bot_sessions s
    JOIN public.businesses b ON b.id = s.business_id
    WHERE s.id = v_binding.session_id AND s.business_id = v_binding.business_id AND s.whatsapp_number = p_phone
      AND s.is_active AND s.expires_at > now()
      AND s.session_data->>'_inbound_channel_id' = p_channel_id::text
      AND b.status = 'active' AND b.wa_method = 'shared' AND b.assigned_channel_id = p_channel_id;
  RETURN jsonb_build_object('version', coalesce(v_binding.version, 0), 'business_id', v_binding.business_id,
    'session', CASE WHEN FOUND THEN to_jsonb(v_session) ELSE NULL END);
END $$;

COMMIT;
