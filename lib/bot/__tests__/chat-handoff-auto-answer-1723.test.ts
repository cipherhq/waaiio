/**
 * #1723 F10, F11: live chat through the real handler and the real (unmocked) responder.
 * An FAQ-style message with no kept word gets no automatic reply, is stored and reaches the
 * new-chat email step; a kept hours or phone word still gets its answer and skips that step.
 */
import { describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from '@/lib/__tests__/helpers/memory-db';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';

const sendEmail = vi.hoisted(() => vi.fn(async () => ({ sent: true })));
vi.mock('@/lib/email/client', () => ({ sendEmail }));

import { handleChatStart } from '../handlers/chat-handoff';
import { VOICE_CHAT_PLACEHOLDER } from '../dedicated-voice';

const BIZ = '00000000-0000-4000-a000-000000000001';
const PHONE = '2348012345678';

function fixture() {
  const db = createMemoryDb({
    businesses: [{
      id: BIZ, owner_id: 'owner', name: 'Fixit Lab', address: '4 Broad St', phone: '+2348000000000',
      operating_hours: { monday: { open: '09:00', close: '17:00' } }, metadata: {},
      subscription_tier: 'business', is_whitelabel: null, profiles: { email: 'owner@example.test' },
    }],
    business_faq: [{
      id: 'faq-1', business_id: BIZ, question: 'Do you offer a warranty on repairs?', answer: 'Yes, 90 days.',
      keywords: ['warranty'], is_active: true, hit_count: 0, sort_order: 0,
    }],
    profiles: [], bot_sessions: [{ id: 'session' }], chat_messages: [], chat_conversations: [],
  });
  const supabase = { ...db, rpc: vi.fn(async () => ({ data: null, error: null })), storage: { from: () => ({ upload: vi.fn() }) } } as unknown as SupabaseClient;
  const sender = { sendText: vi.fn(async () => ({ success: true })) } as unknown as MessageSender;
  const send = vi.fn(async (_to: string, _text: string) => {});
  const deactivate = vi.fn(async () => {}), reenter = vi.fn(async () => {}), forward = vi.fn(async () => {});
  // chat_ack_sent: no acknowledgement, so the only possible send is an auto-answer.
  const session = { id: 'session', business_id: BIZ, session_data: { capabilities: ['chat'], _last_chat_email_at: 0, chat_ack_sent: true } };
  return { db, supabase, sender, send, deactivate, reenter, forward, session };
}

async function start(f: ReturnType<typeof fixture>, text: string, type = 'text') {
  sendEmail.mockClear();
  await handleChatStart(f.supabase, f.sender, f.send, PHONE, f.session as never, text, type, undefined, f.deactivate, f.reenter, f.forward);
}

describe('#1723 live chat without FAQ replies', () => {
  it('an FAQ-matching message with no kept word sends nothing, is stored and reaches the email step', async () => {
    const f = fixture();
    await start(f, 'Do you offer a warranty on repairs?');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.db.tables.chat_messages).toHaveLength(1);
    expect(f.db.tables.chat_messages[0]).toMatchObject({ business_id: BIZ, direction: 'inbound', message_text: 'Do you offer a warranty on repairs?' });
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(f.forward).toHaveBeenCalledWith(BIZ, PHONE, null, 'Do you offer a warranty on repairs?');
    // The FAQ row is neither read for an answer nor written.
    expect(f.db.writes.filter(w => w.table === 'business_faq')).toEqual([]);
  });

  it('a "fix my phone" FAQ-like message gets the Contact answer and skips the email step', async () => {
    const f = fixture();
    await start(f, 'Is there any warranty if I fix my phone with you?');
    expect(f.send).toHaveBeenCalledWith(PHONE, '*Contact us:*\n📞 +2348000000000');
    expect(f.db.tables.chat_messages).toHaveLength(1);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(f.forward).not.toHaveBeenCalled();
  });

  it('an hours message still sends the hours answer', async () => {
    const f = fixture();
    await start(f, 'What time do you open?');
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0][1]).toMatch(/^\*Fixit Lab Hours:\*\n\nSunday: Closed\nMonday: 09:00 - 17:00\n/);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a voice note is stored and never auto-answered (unchanged)', async () => {
    const f = fixture();
    await start(f, VOICE_CHAT_PLACEHOLDER, 'audio');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.db.tables.chat_messages[0]).toMatchObject({ message_text: VOICE_CHAT_PLACEHOLDER });
    expect(f.forward).toHaveBeenCalledOnce();
  });
});
