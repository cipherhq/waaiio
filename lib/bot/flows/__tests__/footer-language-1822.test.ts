/**
 * #1822 (staging retest 2027-01-01): in Pidgin the first menu page said "exit (comot)" but page 2
 * said the English "exit (leave)". Prompts sent after a step change, or re-sent after a failed
 * answer, go out without the session so they are not translated a second time; the footer then
 * fell back to English. The footer now takes the session's copy language on those sends, and
 * prompt translation stays off (coordinator condition 2027-01-02).
 *
 * Real FlowExecutor; the registry is a small flow with a paged list step.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import type { FlowContext, FlowStepConfig, PromptMessage } from '../types';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), not: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    })),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  }),
}));
vi.mock('../shared/capability-guard', () => ({ requireCurrentCapability: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/bot/translate', () => ({ translateBotResponse: vi.fn(async (t: string) => `[translated] ${t}`) }));

const list = (page: number): PromptMessage => ({
  type: 'list', title: 'Shop', body: `Page ${page + 1}`, buttonLabel: 'Options',
  items: [{ title: 'Item', postbackText: 'item' }, { title: 'More', postbackText: 'more' }],
});

vi.mock('../registry', () => {
  const steps: FlowStepConfig[] = [
    {
      id: 'ask',
      async prompt() { return []; },
      async validate() { return { valid: true }; },
      async next() { return 'paged'; },
    },
    {
      id: 'paged',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> { return [list(Number(ctx.session.session_data.page ?? 0))]; },
      async validate(input: string, ctx: FlowContext) {
        if (input === 'more') return { valid: true, data: { page: Number(ctx.session.session_data.page ?? 0) + 1 } };
        if (input === 'which') return { valid: false, choicePrompt: { ...list(9), body: 'Which one?' } as never };
        return { valid: false, errorMessage: 'That option is not available. Tap one of the choices above.' };
      },
      async next() { return 'paged'; },
    },
  ];
  const flow = { type: 'ordering', steps, initialStep: 'ask' };
  return {
    getFlowDefinition: () => flow,
    getFlowStep: (_t: string, id: string) => steps.find(s => s.id === id) || null,
    getFlowStepAcrossFlows: (id: string) => {
      const step = steps.find(s => s.id === id);
      return step ? { step, flowType: 'ordering' } : null;
    },
    getExtendedFlowDefinition: () => flow,
  };
});

type Sent = { kind: string; text?: string; body?: string; footer?: string };
let sent: Sent[] = [];

function supabase() {
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'is', 'not', 'in', 'ilike', 'like',
      'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range']) c[m] = vi.fn(() => c);
    c.single = vi.fn().mockResolvedValue({ data: null, error: null });
    c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
    return c;
  };
  let version = 1;
  return {
    from: vi.fn(() => chain()),
    rpc: vi.fn(async (name: string) => {
      if (name === 'update_session_cas') { version += 1; return { data: { success: true, version }, error: null }; }
      return { data: null, error: null };
    }),
  };
}

function sender() {
  return {
    sendText: vi.fn(async (o: { text: string }) => { sent.push({ kind: 'text', text: o.text }); return {}; }),
    sendButtons: vi.fn(async (o: { body: string; footer?: string }) => { sent.push({ kind: 'buttons', body: o.body, footer: o.footer }); return {}; }),
    sendList: vi.fn(async (o: { body: string; footer?: string }) => { sent.push({ kind: 'list', body: o.body, footer: o.footer }); return {}; }),
    sendDocument: vi.fn().mockResolvedValue({}),
    sendImage: vi.fn().mockResolvedValue({}),
    markAsRead: vi.fn().mockResolvedValue({}),
  };
}

const business = {
  id: 'biz-1', name: 'Shop', slug: 'shop', category: 'retail', flow_type: 'ordering',
  subscription_tier: 'growth', trial_ends_at: null, metadata: {}, country_code: 'NG',
};
// The business offers Pidgin, so a Pidgin session's copy language is Pidgin.
const aiConfig = { languages: async () => ['en', 'pcm'], conversationConfig: async () => null };

async function run(step: string, input: string, data: Record<string, unknown>) {
  const { FlowExecutor } = await import('../executor');
  const executor = new FlowExecutor(supabase() as never, sender() as never, {} as never, {} as never, aiConfig as never);
  const session = {
    id: 'sess-1', user_id: 'user-1', business_id: 'biz-1', current_step: step, version: 1,
    session_data: { active_capability: 'ordering', capabilities: ['ordering'], ...data },
  };
  await executor.execute('+2348000000001', input, session as never, business as never);
}

let PCM_FOOTER = '';
let EN_FOOTER = '';
const lists = () => sent.filter(s => s.kind === 'list');

beforeAll(async () => {
  await import('../executor');
  const { getFlowCopy } = await import('../flow-localization');
  PCM_FOOTER = getFlowCopy('pcm', 'nav.footer');
  EN_FOOTER = getFlowCopy('en', 'nav.footer');
}, 60_000);
beforeEach(async () => {
  sent = [];
  const { translateBotResponse } = await import('@/lib/bot/translate');
  vi.mocked(translateBotResponse).mockClear();
});

describe('#1822 the menu footer stays in the customer\'s language on every page', () => {
  it('the Pidgin and English footers differ (guards the test itself)', () => {
    expect(PCM_FOOTER).toContain('comot');
    expect(EN_FOOTER).toContain('leave');
  });

  it('step change (advanceToStep): the first list is sent with the Pidgin footer', async () => {
    await run('ask', 'go', { _detected_language: 'pcm' });
    expect(lists()).toHaveLength(1);
    expect(lists()[0].footer).toBe(PCM_FOOTER);
  });

  it('page 2 and page 3 ("More"): the Pidgin footer, never "exit (leave)"', async () => {
    await run('paged', 'more', { _detected_language: 'pcm', page: 0 });
    await run('paged', 'more', { _detected_language: 'pcm', page: 1 });
    expect(lists().map(l => l.body)).toEqual(['Page 2', 'Page 3']);
    expect(lists().map(l => l.footer)).toEqual([PCM_FOOTER, PCM_FOOTER]);
  });

  it('a wrong answer: the re-sent list has the Pidgin footer', async () => {
    await run('paged', 'nonsense', { _detected_language: 'pcm', page: 1 });
    expect(lists()).toHaveLength(1);
    expect(lists()[0].footer).toBe(PCM_FOOTER);
  });

  it('a choice prompt from validate(): the Pidgin footer', async () => {
    await run('paged', 'which', { _detected_language: 'pcm', page: 0 });
    expect(lists()).toHaveLength(1);
    expect(lists()[0].body).toBe('Which one?');
    expect(lists()[0].footer).toBe(PCM_FOOTER);
  });

  it('prompt translation stays off on these sends: no LLM translate call, bodies unchanged', async () => {
    const { translateBotResponse } = await import('@/lib/bot/translate');
    await run('ask', 'go', { _detected_language: 'pcm' });
    await run('paged', 'more', { _detected_language: 'pcm', page: 0 });
    await run('paged', 'nonsense', { _detected_language: 'pcm', page: 0 });
    await run('paged', 'which', { _detected_language: 'pcm', page: 0 });
    expect(translateBotResponse).not.toHaveBeenCalled();
    expect(lists().map(l => l.body)).toEqual(['Page 1', 'Page 2', 'Page 1', 'Which one?']);
  });

  it('unchanged: an English customer gets the English footer on page 2', async () => {
    await run('paged', 'more', { page: 0 });
    expect(lists()[0].footer).toBe(EN_FOOTER);
  });
});
