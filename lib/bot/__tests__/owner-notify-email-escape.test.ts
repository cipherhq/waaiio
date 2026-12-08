// @vitest-environment jsdom
/**
 * Shop-owner notification emails (notifyOwnerGeneric) show what a customer typed as plain
 * text: names, review comments and keywords are escaped before they go into the email HTML.
 * Normal text, emoji and accents come out unchanged.
 *
 * Each case runs the real flow step / handler and the real notifyOwnerGeneric; only the email
 * client and the merchant alert queue are mocked, plus an in-memory database stub.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => 0) }));

import { feedbackFlow } from '@/lib/bot/flows/feedback.flow';
import { pollFlow } from '@/lib/bot/flows/poll.flow';
import { surveyFlow } from '@/lib/bot/flows/survey.flow';
import { executeKeywordAction } from '@/lib/bot/handlers/keyword-actions';

const TYPED_NAME = '<b>Ann</b> <img src="https://example.test/x.png">';
const TYPED_TEXT = 'Late <a href="https://example.test/pay">Pay here</a> & "quoted" <script>x()</script>';
const PLAIN_NAME = 'Adébáyọ̀ Ọlá 🎉';
const PLAIN_TEXT = 'Très bien, merci! 👍 Ẹ ṣé';

const OWNER_BUSINESS = {
  phone: null, owner_id: 'owner-1', wa_method: 'shared', whatsapp_channel_id: null,
  subscription_tier: 'starter', metadata: null, profiles: { email: 'owner@example.test', phone: null },
};

/** In-memory database stub: every query on a table answers with that table's row. */
function db(rows: Record<string, unknown>) {
  const chain = (table: string) => {
    const result = { data: rows[table] ?? null, error: null, count: 1 };
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'in', 'is', 'or', 'order', 'limit', 'insert', 'update', 'upsert']) q[m] = vi.fn(() => q);
    q.single = vi.fn(async () => result);
    q.maybeSingle = vi.fn(async () => result);
    q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return q;
  };
  return {
    from: vi.fn((t: string) => chain(t)),
    rpc: vi.fn(async () => ({ data: null, error: null })),
  };
}

function flowCtx(sessionData: Record<string, unknown>, profileFirstName: string | null) {
  return {
    supabase: db({ businesses: OWNER_BUSINESS, profiles: profileFirstName ? { first_name: profileFirstName, last_name: null } : null }),
    sender: { sendText: vi.fn(), sendButtons: vi.fn(), sendList: vi.fn() },
    from: '+2348001234567',
    session: { id: 's1', user_id: 'u1', business_id: 'biz-1', current_step: 'x', session_data: { ...sessionData }, version: 1 },
    business: { id: 'biz-1', name: 'Shop', slug: 'shop', subscription_tier: 'starter', country_code: 'NG', category: 'barber', flow_type: 'scheduling', trial_ends_at: '', metadata: {} },
    t: vi.fn(async (text: string) => text),
    copyLang: 'en',
  } as never;
}

async function sentEmail(): Promise<{ to: string; html: string; text: string; doc: Document }> {
  await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
  const { to, html } = (h.sendEmail.mock.calls[0] as unknown as [{ to: string; html: string }])[0];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return { to, html, text: doc.body.textContent ?? '', doc };
}

/** Nothing the customer typed became an element in the email. */
function expectNoInjectedMarkup(doc: Document) {
  expect(doc.querySelector('a[href="https://example.test/pay"]')).toBeNull();
  expect(doc.querySelector('img[src="https://example.test/x.png"]')).toBeNull();
  expect(doc.querySelector('script')).toBeNull();
  expect(doc.querySelector('b')).toBeNull();
}

const step = (flow: { steps: { id: string }[] }, id: string) => flow.steps.find(s => s.id === id) as never as {
  prompt: (ctx: never) => Promise<unknown>; validate: (input: string, ctx: never) => Promise<unknown>;
};

beforeEach(() => { h.sendEmail.mockClear(); });

describe('Review email (feedback flow)', () => {
  it('escapes the typed name and comment', async () => {
    await step(feedbackFlow, 'feedback_thanks').prompt(flowCtx({ feedback_rating: 2, feedback_comment: TYPED_TEXT, customer_name: TYPED_NAME }, null));
    const { to, html, text, doc } = await sentEmail();
    expect(to).toBe('owner@example.test');
    expectNoInjectedMarkup(doc);
    expect(text).toContain(`${TYPED_NAME} left a 2-star review. "${TYPED_TEXT}"`);
    expect(html).toContain('&lt;a href=&quot;https://example.test/pay&quot;&gt;Pay here&lt;/a&gt; &amp; &quot;quoted&quot; &lt;script&gt;');
  });

  it('normal text, emoji and accents are unchanged', async () => {
    await step(feedbackFlow, 'feedback_thanks').prompt(flowCtx({ feedback_rating: 3, feedback_comment: PLAIN_TEXT, customer_name: PLAIN_NAME }, null));
    const { html, text } = await sentEmail();
    expect(text).toContain(`${PLAIN_NAME} left a 3-star review. "${PLAIN_TEXT}"`);
    expect(html).toContain(`<p>${PLAIN_NAME} left a 3-star review. "${PLAIN_TEXT}"</p>`);
  });
});

describe('Poll vote email (poll flow)', () => {
  const pollData = { poll_id: 'poll-1', poll_options: ['Yes', 'No'], poll_question: 'Open on Sunday?' };

  it('escapes the voter name', async () => {
    await step(pollFlow, 'poll_question').validate('poll_vote_0', flowCtx(pollData, TYPED_NAME));
    const { text, doc, html } = await sentEmail();
    expectNoInjectedMarkup(doc);
    expect(text).toContain(`${TYPED_NAME} voted in "Open on Sunday?"`);
    expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
  });

  it('normal text, emoji and accents are unchanged', async () => {
    await step(pollFlow, 'poll_question').validate('poll_vote_1', flowCtx({ ...pollData, poll_question: 'Café ☕ hours?' }, PLAIN_NAME));
    const { html } = await sentEmail();
    expect(html).toContain(`<p>${PLAIN_NAME} voted in "Café ☕ hours?".`);
  });
});

describe('Survey completed email (survey flow)', () => {
  const surveyData = { survey_accepted: true, survey_id: 'survey-1', survey_title: 'Quick check', survey_answers: {} };

  it('escapes the customer name', async () => {
    await step(surveyFlow, 'survey_complete').prompt(flowCtx(surveyData, TYPED_NAME));
    const { text, doc, html } = await sentEmail();
    expectNoInjectedMarkup(doc);
    expect(text).toContain(`${TYPED_NAME} completed your survey "Quick check"`);
    expect(html).toContain('&lt;img src=&quot;https://example.test/x.png&quot;&gt;');
  });

  it('normal text, emoji and accents are unchanged', async () => {
    await step(surveyFlow, 'survey_complete').prompt(flowCtx({ ...surveyData, survey_title: 'Ọjà survey 🛍️' }, PLAIN_NAME));
    const { html } = await sentEmail();
    expect(html).toContain(`<p>${PLAIN_NAME} completed your survey "Ọjà survey 🛍️".`);
  });
});

describe('Keyword hit email (keyword campaign)', () => {
  function run(keyword: string) {
    const supabase = db({
      businesses: OWNER_BUSINESS,
      keyword_campaigns: { id: 'camp-1', is_active: true, business_id: 'biz-1', response_type: 'text', response_text: 'Thanks!', opt_in_message: null },
    });
    const ctx = { supabase, messageSender: { sendText: vi.fn(async () => ({ success: true })) } } as never;
    const kw = { id: 'kw-1', keyword, match_type: 'exact', action_type: 'campaign_reply', payload: '', priority: 0, scope: 'business', category: null, business_id: 'biz-1', campaign_id: 'camp-1', description: null } as never;
    const session = { id: 's1', user_id: null, business_id: 'biz-1', current_step: null, session_data: {}, version: 1 } as never;
    return executeKeywordAction(ctx, '+2348001234567', session, kw, async () => {});
  }

  it('escapes the keyword', async () => {
    await expect(run(TYPED_TEXT)).resolves.toBe(true);
    const { text, doc } = await sentEmail();
    expectNoInjectedMarkup(doc);
    expect(text).toContain(`+2348001234567 texted "${TYPED_TEXT}".`);
  });

  it('normal text, emoji and accents are unchanged', async () => {
    await expect(run('PROMO Ọdún 🎄')).resolves.toBe(true);
    const { html } = await sentEmail();
    expect(html).toContain('<p>+2348001234567 texted "PROMO Ọdún 🎄".');
  });
});
