/**
 * #1713: certified Pidgin copy that is kept in English on purpose ("Our Services",
 * "More Options →") is sent as written, not re-translated by the AI on every send
 * (which produced "We don't provide serv…" and "Mọ Options →").
 *
 * English text whose certified Pidgin wording differs still goes to the AI, as do
 * merchant text, templates and uncertified languages.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

const aiCreate = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: class { messages = { create: (...args: unknown[]) => aiCreate(...args) }; },
}));
vi.mock('@/lib/posthog/flags', () => ({
  isFeatureEnabledServer: vi.fn().mockResolvedValue(true),
  FLAGS: { BOT_TRANSLATION_ENABLED: 'bot-translation-enabled', LLM_INTENT_ENABLED: 'llm-intent-enabled' },
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn(() => ({ allowed: true, remaining: 49 })) }));

type Mods = {
  translate: typeof import('../translate');
  loc: typeof import('../outbound-localizer');
  fl: typeof import('../flows/flow-localization');
  cap: typeof import('../flows/capability-selection.flow');
};
let m: Mods;
beforeAll(async () => {
  m = {
    translate: await import('../translate'),
    loc: await import('../outbound-localizer'),
    fl: await import('../flows/flow-localization'),
    cap: await import('../flows/capability-selection.flow'),
  };
}, 60_000);

const tCtx = (lang: string) => ({
  entitlement: { translationAllowed: true, allowedLanguages: [lang], llmAllowed: true } as any,
  businessId: 'biz-1',
  supabase: null,
});

const paras = (t: string) => t.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);

beforeEach(() => {
  aiCreate.mockReset();
  aiCreate.mockResolvedValue({ content: [{ type: 'text', text: "We don't provide services" }], usage: { input_tokens: 1, output_tokens: 1 } });
  m?.translate._clearTranslationCache();
});

describe('#1713 isPhraseBookText: certified copy kept in English', () => {
  it('the Pidgin menu labels from the issue are certified Pidgin copy', () => {
    const { isPhraseBookText, _FLOW_COPY_FOR_TESTS: COPY } = m.fl;
    expect(COPY.pcm['cap.scheduling']).toBe('Our Services');
    expect(COPY.pcm['nav.more_options']).toBe('More Options →');
    expect(isPhraseBookText('pcm', COPY.pcm['cap.scheduling'])).toBe(true);
    expect(isPhraseBookText('pcm', COPY.pcm['nav.more_options'])).toBe(true);
  });

  it('English copy that Pidgin words differently still needs the AI', () => {
    const { isPhraseBookText, _FLOW_COPY_FOR_TESTS: COPY } = m.fl;
    expect(COPY.pcm['cap.chat']).not.toBe(COPY.en['cap.chat']);
    expect(isPhraseBookText('pcm', COPY.en['cap.chat'])).toBe(false);
    expect(COPY.pcm['nav.footer']).not.toBe(COPY.en['nav.footer']);
    expect(isPhraseBookText('pcm', COPY.en['nav.footer'])).toBe(false);
  });

  it('every English paragraph it accepts is kept word for word by every key that uses it', () => {
    const { isPhraseBookText, _FLOW_COPY_FOR_TESTS: COPY } = m.fl;
    let accepted = 0;
    for (const [key, enText] of Object.entries(COPY.en)) {
      for (const p of paras(enText)) {
        if (!isPhraseBookText('pcm', p)) continue;
        accepted++;
        for (const [k2, en2] of Object.entries(COPY.en)) {
          if (paras(en2).includes(p)) expect(paras(COPY.pcm[k2] ?? ''), `${key} / ${k2}`).toContain(p);
        }
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });

  it('merchant text, templates, English and uncertified languages are unchanged', () => {
    const { isPhraseBookText, fillFlowCopy, _FLOW_COPY_FOR_TESTS: COPY } = m.fl;
    expect(isPhraseBookText('pcm', 'Welcome to our lovely salon, we open at nine.')).toBe(false);
    expect(isPhraseBookText('pcm', fillFlowCopy('pcm', 'ordering.welcome', { businessName: 'Mama Put', emoji: '🍲' }))).toBe(false);
    expect(isPhraseBookText('en', COPY.en['cap.scheduling'])).toBe(false);
    expect(isPhraseBookText('tw', COPY.en['cap.scheduling'])).toBe(false);
  });
});

describe('#1713 send path', () => {
  it('"Our Services" in Pidgin is sent as written, with no AI call', async () => {
    const out = await m.translate.translateBotResponse('Our Services', 'pcm', tCtx('pcm'));
    expect(out).toBe('Our Services');
    expect(aiCreate).not.toHaveBeenCalled();
  });

  it('the Pidgin capability menu shows the certified Services and More Options labels', async () => {
    const db = () => {
      const from = vi.fn(() => {
        const c: Record<string, any> = {};
        for (const k of ['eq', 'neq', 'or', 'is', 'not', 'in', 'gte', 'lte', 'order', 'limit']) c[k] = vi.fn(() => c);
        c.single = vi.fn().mockResolvedValue({ data: null, error: null });
        c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
        c.then = (f: any) => f({ data: [], error: null });
        c.select = vi.fn((...a: any[]) => {
          if (a[1]?.count === 'exact') {
            const cc: Record<string, any> = {};
            for (const k of ['eq', 'neq', 'or', 'is', 'not', 'limit', 'in', 'gte']) cc[k] = vi.fn(() => cc);
            cc.then = (f: any) => f({ count: 3, data: [], error: null });
            return cc;
          }
          return c;
        });
        return c;
      });
      return { from, rpc: vi.fn().mockResolvedValue({ data: null, error: null }) } as any;
    };
    const step = m.cap.capabilitySelectionFlow.steps.find(s => s.id === 'select_capability')!;
    const ctx: any = {
      supabase: db(), sender: {}, standalone: {}, intelligence: {}, t: async (x: string) => x,
      from: '+2348000000000', copyLang: 'pcm',
      session: { id: 's', user_id: null, business_id: 'b', current_step: 'select_capability', session_data: { capabilities: ['scheduling', 'ordering', 'ticketing', 'chat'], _detected_language: 'pcm' }, version: 0 },
      business: { id: 'b', name: 'Test Biz', slug: 't', category: 'salon', flow_type: 'scheduling', subscription_tier: 'growth', metadata: {} },
    };
    const [menu] = await step.prompt!(ctx);
    const sent: any = await m.loc.localizeMessage(menu, 'pcm', tCtx('pcm'));
    const titles = [...(sent.items ?? []), ...((sent.sections ?? []).flatMap((s: any) => s.items))].map((i: any) => i.title);
    expect(titles).toContain('Our Services');
    expect(titles.join('|')).not.toContain("don't provide");
    const asked = aiCreate.mock.calls.map((c: any) => c[0].messages[0].content as string);
    expect(asked).not.toContain('Our Services');
    expect(asked).not.toContain('More Options →');
  });
});

describe('#1713 negative: a paragraph one key keeps but another rewrites still goes to the AI', () => {
  // No real entry is like this today, so two test-only keys are added to a fresh copy
  // of the module before its phrase-book set is built.
  it('is not phrase-book text and is sent to the AI; a paragraph every key keeps is not', async () => {
    vi.resetModules();
    const fl = await import('../flows/flow-localization');
    const tr = await import('../translate');
    const COPY = fl._FLOW_COPY_FOR_TESTS as Record<string, Record<string, string>>;
    const shared = 'Zz test line kept by one key only';
    const allKept = 'Zz test line kept by every key';
    COPY.en['zz.test.kept'] = shared;
    COPY.pcm['zz.test.kept'] = shared;
    COPY.en['zz.test.rewritten'] = shared;
    COPY.pcm['zz.test.rewritten'] = 'Zz test line for Pidgin';
    COPY.en['zz.test.all_kept'] = allKept;
    COPY.pcm['zz.test.all_kept'] = allKept;
    try {
      expect(fl.isPhraseBookText('pcm', shared)).toBe(false);
      expect(fl.isPhraseBookText('pcm', allKept)).toBe(true);
      await tr.translateBotResponse(shared, 'pcm', tCtx('pcm'));
      expect(aiCreate).toHaveBeenCalledTimes(1);
      expect(aiCreate.mock.calls[0][0].messages[0].content).toBe(shared);
    } finally {
      for (const k of ['zz.test.kept', 'zz.test.rewritten', 'zz.test.all_kept']) { delete COPY.en[k]; delete COPY.pcm[k]; }
    }
  }, 60_000);
});
