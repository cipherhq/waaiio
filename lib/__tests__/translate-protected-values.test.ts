/**
 * Protected values are swapped for __Vn__ placeholders before translation. A value that also occurs inside a
 * placeholder ("V", "_", "1") used to loop forever (reviewer A, #1344): the swap is now one pass, and so is the
 * restore. The model is mocked to echo the template, so the test sees exactly what was protected and restored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const seen: string[] = [];
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async (req: { messages: Array<{ content: string }> }) => {
        const template = req.messages.at(-1)!.content;
        seen.push(template);
        return { content: [{ type: 'text', text: `[pcm] ${template}` }] };
      },
    };
  },
}));
vi.mock('@/lib/posthog/flags', () => ({ FLAGS: { BOT_TRANSLATION_ENABLED: 'x' }, isFeatureEnabledServer: async () => true }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ allowed: true, success: true, remaining: 10 }) }));

import { translateBotResponse } from '@/lib/bot/translate';

const ctx = { entitlement: { translationAllowed: true, allowedLanguages: ['pcm'] }, businessId: 'b1', supabase: null } as never;

describe('protected values that collide with the placeholder text', () => {
  beforeEach(() => { seen.length = 0; });

  it('"V", "_" and "1" are protected and put back without hanging', async () => {
    const text = 'Deliver to V at gate _ in block 1 please, then call V again.';
    const out = await Promise.race([
      translateBotResponse(text, 'pcm', ctx, { protectedValues: ['V', '_', '1'] }),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('hung')), 2000)),
    ]);
    expect(out).toBe(`[pcm] ${text}`);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toMatch(/ V | _ | 1 /);
    expect(seen[0]).toMatch(/^Deliver to __V\d+__ at gate __V\d+__ in block __V\d+__ please, then call __V\d+__ again\.$/);
  });

  it('a protected value that looks like a placeholder is put back as written', async () => {
    const text = 'Your note says __V2__ and Ada will call.';
    const out = await translateBotResponse(text, 'pcm', ctx, { protectedValues: ['__V2__', 'Ada'] });
    expect(out).toBe(`[pcm] ${text}`);
  });

  it('longer values win over shorter ones inside them', async () => {
    const text = 'Ada Grace will meet Ada at the shop today.';
    const out = await translateBotResponse(text, 'pcm', ctx, { protectedValues: ['Ada', 'Ada Grace'] });
    expect(out).toBe(`[pcm] ${text}`);
    expect(seen.at(-1)).toMatch(/^__V1__ will meet __V2__ at the shop __V3__\.$/);
  });
});
