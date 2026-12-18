import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

describe('Privacy and logging', () => {
  const metaWebhook = readFileSync('app/api/webhook/meta-cloud/route.ts', 'utf-8');
  const botService = readFileSync('lib/bot/bot.service.ts', 'utf-8');

  describe('Log redaction', () => {
    it('webhooks do not log full phone numbers', () => {
      // Should use slice(-4) for phone logging
      expect(metaWebhook).toContain('slice(-4)');
    });

    it('bot service does not log message text', () => {
      expect(botService).toContain('textLen');
    });
  });

  describe('Media privacy', () => {
    it('Meta webhook voice notes enter authorized chat storage in the private bucket (M634), never a public URL', () => {
      const voiceAdapter = readFileSync('lib/bot/dedicated-voice.ts', 'utf-8');
      const uploads = readFileSync('lib/storage/private-uploads.ts', 'utf-8');
      const playback = readFileSync('app/api/chat/audio/route.ts', 'utf-8');

      // Both lazy loaders use the signed webhook's channel/claim; the webhook
      // itself does not create an unselected shared audio object any more.
      expect(metaWebhook).toContain('bot.setDedicatedVoiceLoader(() => prepareDedicatedVoice(');
      expect(metaWebhook).toContain('bot.setSharedVoiceLoader(selection => prepareSharedVoice(');
      expect(voiceAdapter).toContain('reserve_shared_voice_transcription');
      expect(voiceAdapter).toContain('checkSharedVoiceDispatch');
      expect(metaWebhook).not.toContain('.from(PRIVATE_UPLOADS_BUCKET)');

      // BotService verifies the selected business, channel and chat capability
      // and then invokes the same tenant-scoped storage adapter on either route.
      const chat = botService.slice(botService.indexOf('private async handleDedicatedVoiceChat'), botService.indexOf('private async forwardToBusinessOwner'));
      const guard = 'if (!(await this.guardSharedVoice(session))) return;';
      const store = 'await storeDedicatedVoiceAudio(this.supabase, voice)';
      expect(chat).toContain('session.business_id !== voice.businessId');
      expect(chat).toContain('session.session_data._inbound_channel_id !== voice.channelId');
      expect(chat).toContain("voiceChatCapabilities(this.supabase, voice.businessId))?.includes('chat')");
      expect(chat).toContain(guard);
      expect(chat).toContain(store);
      expect(chat.indexOf(guard)).toBeLessThan(chat.indexOf(store));
      const upload = voiceAdapter.slice(voiceAdapter.indexOf('export async function storeDedicatedVoiceAudio'));
      expect(upload).toContain('${delivery.businessId}/chat-audio/voice-inbound-');
      expect(upload).toContain('.from(PRIVATE_UPLOADS_BUCKET).upload(path, delivery.media.buffer');
      expect(upload).toContain('upsert: false');
      expect(upload).toContain('return error ? undefined : path;');

      for (const source of [metaWebhook, voiceAdapter, chat, uploads, playback]) {
        expect(source).not.toMatch(/business-documents[\s\S]{0,200}chat-audio|chat-audio[\s\S]{0,200}business-documents/);
        expect(source).not.toMatch(/getPublicUrl.*audio/);
      }
      expect(upload).not.toContain('getPublicUrl');

      // The dashboard authenticates the requester, checks the business and the
      // exact private audio path, then signs on read without caching the link.
      expect(playback).toContain('authenticateRequest(request)');
      expect(playback).toContain('resolveBusinessRole(service, businessId, user.id)');
      expect(playback).toContain(".eq('business_id', businessId)");
      expect(playback).toContain("isPrivateUploadPathFor(message.media_url, businessId, 'chat-audio')");
      expect(playback).toContain('signPrivateUpload(service, message.media_url as string, SIGNED_SECONDS)');
      expect(uploads).toContain('.from(PRIVATE_UPLOADS_BUCKET).createSignedUrl(path, expiresInSeconds)');
      expect(playback).toContain("res.headers.set('Cache-Control', 'no-store')");
    });
  });

  describe('Timezone', () => {
    const smartIntent = readFileSync('lib/bot/smart-intent.ts', 'utf-8');

    it('date parser accepts timezone parameter', () => {
      expect(smartIntent).toContain('timezone');
      expect(smartIntent).toContain('getBusinessLocalDate');
    });

    it('uses Intl.DateTimeFormat for timezone conversion', () => {
      expect(smartIntent).toContain('Intl.DateTimeFormat');
      expect(smartIntent).toContain('timeZone');
    });
  });
});
