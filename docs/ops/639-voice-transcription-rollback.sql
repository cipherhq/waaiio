-- M639 schema rollback for an unused migration in an isolated approved environment.
-- A live ledger contains dedup/budget/usage evidence and pending Storage cleanup.
-- Preserve it and disable the application feature; any live data rollback needs
-- a separately approved recovery plan. It cannot be inferred from this file.
BEGIN;
DO $$ BEGIN
  IF to_regclass('private.voice_shared_643_used') IS NOT NULL THEN
    RAISE EXCEPTION 'Roll back unused M643 before M639';
  END IF;
  IF EXISTS (SELECT 1 FROM public.voice_transcription_attempts)
     OR EXISTS (SELECT 1 FROM public.voice_audio_cleanup) THEN
    RAISE EXCEPTION 'M639 rollback requires an unused voice ledger and cleanup queue';
  END IF;
END $$;
DROP FUNCTION IF EXISTS public.complete_voice_audio_cleanup(text[]);
DROP FUNCTION IF EXISTS public.claim_voice_audio_cleanup(integer);
DROP FUNCTION IF EXISTS public.settle_voice_transcription(text,uuid,boolean);
DROP FUNCTION IF EXISTS public.begin_voice_transcription(text,uuid);
DROP FUNCTION IF EXISTS public.reserve_voice_transcription(text,uuid,uuid,uuid,text,boolean);
DROP FUNCTION IF EXISTS public.voice_dedicated_authority(text,uuid,uuid,uuid);
DROP INDEX IF EXISTS public.chat_messages_voice_media_idx;
DROP TABLE IF EXISTS public.voice_audio_cleanup;
DROP TABLE IF EXISTS public.voice_transcription_attempts;
COMMIT;
