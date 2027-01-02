/**
 * #1819 (approach A, CTO 2027-01-01): a step whose prompt finishes the transaction (the price
 * request, "📋 Price Request Submitted!") used to stop there: the what's-next menu only came after
 * the customer sent another message, because the executor shows it only when next() returns null.
 * A step flagged `completesFlow` now gets the same post-completion menu right after its prompt.
 *
 * Real FlowExecutor. The registry is replaced by a small flow so the executor path is exercised
 * exactly (advanceToStep → prompt → menu); the real price-request step's flag is checked below.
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
vi.mock('../shared/notify-owner', async importOriginal => ({
  ...await importOriginal<object>(), notifyOwnerNewQuoteRequest: vi.fn(async () => undefined),
}));

const h = vi.hoisted(() => ({
  flaggedNext: vi.fn(async () => null as string | null),
  plainNext: vi.fn(async () => null as string | null),
}));

vi.mock('../registry', () => {
  const steps: FlowStepConfig[] = [
    {
      id: 'ask',
      async prompt() { return []; },
      async validate() { return { valid: true }; },
      async next(ctx: FlowContext) { return ctx.session.session_data.route as string; },
    },
    {
      id: 'flagged',
      // Like the price request: the prompt does the work and says whether it succeeded.
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const ok = ctx.session.session_data.work_ok === true;
        if (ok) ctx.session.session_data._done_ref = 'ref-1';
        return [{ type: 'text', text: ok ? 'Submitted!' : 'Something went wrong' }];
      },
      completesFlow: (ctx: FlowContext) => !!ctx.session.session_data._done_ref,
      async validate() { return { valid: true }; },
      next: h.flaggedNext,
    },
    {
      id: 'plain',
      async prompt(): Promise<PromptMessage[]> { return [{ type: 'text', text: 'Plain step' }]; },
      async validate() { return { valid: true }; },
      next: h.plainNext,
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

type Sent = { kind: string; text?: string; body?: string };
let sent: Sent[] = [];
let casSteps: string[] = [];
let deactivated = 0;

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
    rpc: vi.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === 'update_session_cas') {
        if (typeof params?.p_current_step === 'string') casSteps.push(params.p_current_step);
        version += 1;
        return { data: { success: true, version }, error: null };
      }
      if (name === 'deactivate_session_atomic') { deactivated += 1; return { data: null, error: null }; }
      return { data: null, error: null };
    }),
  };
}

function sender() {
  return {
    sendText: vi.fn(async (o: { text: string }) => { sent.push({ kind: 'text', text: o.text }); return {}; }),
    sendButtons: vi.fn(async (o: { body: string }) => { sent.push({ kind: 'buttons', body: o.body }); return {}; }),
    sendList: vi.fn(async (o: { body: string }) => { sent.push({ kind: 'list', body: o.body }); return {}; }),
    sendDocument: vi.fn().mockResolvedValue({}),
    sendImage: vi.fn().mockResolvedValue({}),
    markAsRead: vi.fn().mockResolvedValue({}),
  };
}

const business = {
  id: 'biz-1', name: 'Shop', slug: 'shop', category: 'retail', flow_type: 'ordering',
  subscription_tier: 'growth', trial_ends_at: null, metadata: {}, country_code: 'NG',
};

async function run(data: Record<string, unknown>) {
  const { FlowExecutor } = await import('../executor');
  const executor = new FlowExecutor(supabase() as never, sender() as never, {} as never, {} as never);
  const session = {
    id: 'sess-1', user_id: 'user-1', business_id: 'biz-1', current_step: 'ask', version: 1,
    session_data: { active_capability: 'ordering', capabilities: ['ordering'], ...data },
  };
  await executor.execute('+2348000000001', 'go', session as never, business as never);
  return session;
}

const whatNext = async () => (await import('../flow-localization')).getFlowCopy('en', 'menu.what_next');

beforeAll(async () => { await import('../executor'); }, 60_000);
beforeEach(() => {
  sent = []; casSteps = []; deactivated = 0;
  h.flaggedNext.mockClear(); h.plainNext.mockClear();
});

describe('#1819 a step that finishes the transaction shows the menu right after its prompt', () => {
  it('flagged step: prompt, then the what-next menu; session kept on post_completion, not deactivated', async () => {
    await run({ route: 'flagged', work_ok: true });
    const texts = sent.map(s => s.text ?? s.body);
    expect(texts[0]).toBe('Submitted!');
    const menuBody = await whatNext();
    expect(sent.some(s => s.kind === 'buttons' && s.body?.includes(menuBody))).toBe(true);
    expect(texts.indexOf('Submitted!')).toBeLessThan(sent.findIndex(s => s.kind === 'buttons'));
    expect(casSteps[casSteps.length - 1]).toBe('post_completion');
    expect(deactivated).toBe(0);
    expect(h.flaggedNext).not.toHaveBeenCalled();
  });

  it('flagged step whose work failed: the error only, no menu, the step unchanged', async () => {
    await run({ route: 'flagged', work_ok: false });
    expect(sent.map(s => s.text)).toEqual(['Something went wrong']);
    expect(sent.some(s => s.kind !== 'text')).toBe(false);
    expect(casSteps).not.toContain('post_completion');
    expect(deactivated).toBe(0);
    expect(h.flaggedNext).not.toHaveBeenCalled();
  });

  it('unflagged step is unchanged: prompt only, no menu, session left on that step', async () => {
    await run({ route: 'plain' });
    expect(sent.map(s => s.text)).toEqual(['Plain step']);
    expect(casSteps).not.toContain('post_completion');
    expect(casSteps[casSteps.length - 1]).toBe('plain');
    expect(deactivated).toBe(0);
    expect(h.plainNext).not.toHaveBeenCalled();
  });
});

describe('#1819 the real price-request step sets the flag only when the request is saved', () => {
  function quoteCtx(insertResult: { data: unknown; error: unknown }, data: Record<string, unknown> = {}): FlowContext {
    const from = () => {
      const c: Record<string, unknown> = {};
      for (const m of ['select', 'insert', 'update', 'eq']) c[m] = () => c;
      c.single = async () => insertResult;
      return c;
    };
    return {
      session: { id: 'sess-1', user_id: 'user-1', version: 1, session_data: { cart: [{ product_id: 'p', name: 'Ring', price: 10, quantity: 1 }], first_name: 'Ada', ...data } },
      business: { id: 'biz-1', name: 'Shop', country_code: 'NG', metadata: {} },
      from: '2348000000001', copyLang: 'en',
      supabase: { from, rpc: vi.fn().mockResolvedValue({ data: null, error: null }) },
      sender: { sendText: vi.fn() }, t: async (text: string) => text,
    } as unknown as FlowContext;
  }
  async function quoteStep() {
    const { orderingFlow } = await import('../ordering.flow');
    return orderingFlow.steps.find(s => s.id === 'submit_quote_request')!;
  }

  it('saved: the submitted message, and completesFlow is true', async () => {
    const step = await quoteStep();
    const ctx = quoteCtx({ data: { id: 'quote-1' }, error: null });
    const out = await step.prompt(ctx);
    expect(JSON.stringify(out)).toContain('Price Request Submitted!');
    expect(step.completesFlow?.(ctx)).toBe(true);
  }, 60_000);

  it('insert failed: the error message, and completesFlow is false (no menu), even after an earlier request', async () => {
    const step = await quoteStep();
    const ctx = quoteCtx({ data: null, error: { message: 'boom' } }, { _quote_request_id: 'old-quote' });
    const out = await step.prompt(ctx);
    expect(JSON.stringify(out)).toContain('Something went wrong on our end');
    expect(step.completesFlow?.(ctx)).toBe(false);
  }, 60_000);
});
