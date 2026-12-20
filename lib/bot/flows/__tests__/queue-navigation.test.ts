import { describe, expect, it, vi } from 'vitest';
import { handleEscapeHatch } from '../../handlers/escape-hatches';
import type { BotContext, BotSession } from '../../bot-types';

const PHONE = '2348012345678';
const BUSINESS = { id: 'queue-business', name: 'Queue Business' };

function setup(step: string, history: string[] = []) {
  const session = {
    id: 'queue-session', whatsapp_number: PHONE, user_id: 'customer',
    business_id: BUSINESS.id, current_step: step, version: 3,
    is_active: true, expires_at: '2099-01-01T00:00:00Z',
    session_data: { active_capability: 'queue', queue_action: 'checkin', _step_history: history },
  } as BotSession;
  const rpc = vi.fn().mockResolvedValue({ data: { success: true, version: 4 }, error: null });
  const from = vi.fn(() => ({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: BUSINESS, error: null }) }) }) }));
  const execute = vi.fn();
  const sendButtons = vi.fn();
  const ctx = { supabase: { rpc, from }, flowExecutor: { execute }, messageSender: { sendButtons }, intelligence: { resetAbuse: vi.fn() } } as unknown as BotContext;
  const deactivate = vi.fn();
  const reentry = vi.fn();
  const handle = (text: string, type = 'text') => handleEscapeHatch(ctx, PHONE, session, text, type, undefined, step, vi.fn(), deactivate, reentry);
  return { session, rpc, from, execute, sendButtons, deactivate, reentry, handle };
}

describe('Queue navigation uses existing scoped routing', () => {
  it('typed Back at queue name rewinds through the CAS and never becomes a name', async () => {
    const { session, rpc, from, execute, deactivate, handle } = setup('queue_collect_name', ['queue_start', 'queue_collect_name']);
    expect(await handle('Back')).toEqual({ handled: true });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('update_session_cas', {
      p_session_id: session.id, p_expected_version: 3, p_current_step: 'queue_start',
      p_session_data: { active_capability: 'queue', queue_action: 'checkin', _step_history: ['queue_start'] },
    });
    expect(session.current_step).toBe('queue_start');
    expect(session.session_data.queue_customer_name).toBeUndefined();
    expect(execute).toHaveBeenCalledExactlyOnceWith(PHONE, '', session, BUSINESS);
    expect(from).not.toHaveBeenCalledWith('queue_entries');
    expect(deactivate).not.toHaveBeenCalled();
  });

  it('Back without step history returns to the business menu', async () => {
    const { session, rpc, deactivate, reentry, execute, handle } = setup('queue_collect_name');
    expect(await handle('back')).toEqual({ handled: true });
    expect(deactivate).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(reentry).toHaveBeenCalledExactlyOnceWith(PHONE, 'Hi', 'text', undefined, BUSINESS.id, undefined, undefined, undefined, undefined, true);
    expect(execute).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(['exit', 'leave'])('generic %s exits the conversation without changing a queue entry', async text => {
    const { session, rpc, from, deactivate, sendButtons, execute, handle } = setup('queue_check_status');
    expect(await handle(text)).toEqual({ handled: true });
    expect(deactivate).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(from).not.toHaveBeenCalledWith('queue_entries');
    expect(rpc).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(sendButtons).toHaveBeenCalledWith(expect.objectContaining({ to: PHONE }));
  });

  it.each(['leave queue', 'leave_queue'])('explicit %s falls through to the queue step owner', async text => {
    const { rpc, from, deactivate, handle } = setup('queue_check_status');
    expect(await handle(text, text === 'leave_queue' ? 'button' : 'text')).toEqual({ handled: false });
    expect(rpc).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
    expect(deactivate).not.toHaveBeenCalled();
  });
});
