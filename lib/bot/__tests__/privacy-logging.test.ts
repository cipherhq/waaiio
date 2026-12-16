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
    it('Meta webhook stores customer voice notes in the private bucket (M634), never a public URL', () => {
      // The object path is stored; the dashboard signs on read (/api/chat/audio).
      expect(metaWebhook).toContain('.from(PRIVATE_UPLOADS_BUCKET)');
      expect(metaWebhook).not.toMatch(/business-documents[\s\S]{0,200}chat-audio|chat-audio[\s\S]{0,200}business-documents/);
      expect(metaWebhook).not.toMatch(/getPublicUrl.*audio/);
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
