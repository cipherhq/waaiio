// @vitest-environment jsdom
/**
 * Rider dispatch step 1, slice B, rendered, with the server's answers stood in by fetch (the routes run on real
 * PostgreSQL in rider-dispatch-slice-b-routes.pg.test.ts):
 * - every piece renders nothing while rider dispatch is switched off (enabled:false);
 * - hand-over box: digits only, wrong code with tries left, locked, success; the code is sent once and cleared;
 * - order panel: the S-W6 line per job state, buttons per state, a Give to refusal shows one message (F64),
 *   the delivery code after pickup, the F99 handed-by line;
 * - riders section: add (S-W3 with the link), duplicate (S-W4), chips (S-W5), Starter plan;
 * - Team switch (S-W78) and the /handover page (S-W79, S-W79b, no orders).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace }) }));
// The flag box (components/auth/PhoneInput) reads countries from the database; stand in Nigeria only.
vi.mock('@/lib/countries', () => {
  const NG = { code: 'NG', flag: '🇳🇬', dialing_code: '+234', phone_digits: 10, phone_placeholder: '8012345678' };
  return { loadCountries: async () => [NG], getCountry: (c: string) => (c === 'NG' ? NG : null) };
});

import { HandoverBox } from '@/components/dashboard/delivery/HandoverBox';
import { OrderDeliveryPanel } from '@/components/dashboard/delivery/OrderDeliveryPanel';
import { RidersSection } from '@/components/dashboard/delivery/RidersSection';
import { HandoverGrantSwitch, useHandoverGrants } from '@/components/dashboard/delivery/HandoverGrants';
import HandoverPage from '@/app/handover/page';
import { RIDER_COPY as C } from '@/lib/rider-dispatch/copy';

type Answer = { status?: number; body: unknown };
let answers: Record<string, (body?: Record<string, unknown>) => Answer>;
let calls: { method: string; path: string; body?: Record<string, unknown> }[];

beforeEach(() => {
  calls = [];
  answers = {};
  replace.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0];
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url, body });
    const a = answers[`${method} ${path}`]?.(body) ?? { status: 404, body: {} };
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body } as Response;
  }));
  vi.stubGlobal('confirm', () => true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const JOB = { jobId: 'j1', referenceCode: 'OR-1', riderStaffId: 's1', riderName: 'Ade', version: 2, pickupLocked: false, triesLeft: 5 };

describe('hand-over box', () => {
  it('keeps digits only, sends the code once, shows tries left and clears the box', async () => {
    answers['POST /api/handover'] = () => ({ status: 200, body: { ok: false, reason: 'wrong_code', tries_left: 3 } });
    render(<HandoverBox businessId="b1" job={JOB} isOwner onDone={vi.fn()} />);
    expect(screen.getByText('Rider: Ade. Check the name, then type the code the rider shows you.')).toBeTruthy();
    const box = screen.getByLabelText("Rider's pickup code") as HTMLInputElement;
    fireEvent.change(box, { target: { value: '12a3456' } });
    expect(box.value).toBe('1234');
    fireEvent.click(screen.getByRole('button', { name: 'Hand over' }));
    await screen.findByText("That pickup code isn't right. 3 tries left.");
    expect(calls).toEqual([{ method: 'POST', path: '/api/handover', body: { businessId: 'b1', jobId: 'j1', riderStaffId: 's1', version: 2, code: '1234' } }]);
    expect(box.value).toBe('');
  });

  it('success calls onDone; locked disables the box and tells a member to ask the owner', async () => {
    const onDone = vi.fn();
    answers['POST /api/handover'] = () => ({ body: { ok: true, reason: 'handed_over', rider_name: 'Ade' } });
    const { unmount } = render(<HandoverBox businessId="b1" job={JOB} isOwner onDone={onDone} />);
    fireEvent.change(screen.getByLabelText("Rider's pickup code"), { target: { value: '4321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hand over' }));
    await screen.findByText('✅ Handed to Ade.');
    expect(onDone).toHaveBeenCalledTimes(1);
    unmount();

    answers['POST /api/handover'] = () => ({ body: { ok: false, reason: 'locked', tries_left: 0 } });
    render(<HandoverBox businessId="b1" job={JOB} isOwner={false} onDone={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Rider's pickup code"), { target: { value: '4321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hand over' }));
    await screen.findByText(C.memberLocked);
    expect((screen.getByLabelText("Rider's pickup code") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Wrong person' })).toBeNull();
  });
});

const job = (over: Record<string, unknown>) => ({
  id: 'j1', status: 'accepted', rider_staff_id: 's1', rider_name: 'Ade', ready_at: null, release_at: null,
  accepted_at: '2026-12-08T10:05:00Z', delivered_at: null, wait_minutes: null, needs_attention: null, running_late: false,
  version: 2, pickupLocked: false, pickupTriesLeft: 5, deliveryCode: null, ...over,
});
const panel = (body: unknown) => { answers['GET /api/delivery/orders/o1'] = () => ({ body }); };

describe('order delivery panel', () => {
  it('renders nothing while rider dispatch is off, or when the order has no job (pickup, unpaid, not Ready)', async () => {
    panel({ enabled: false });
    const { container, unmount } = render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(container.innerHTML).toBe('');
    unmount();
    panel({ enabled: true, orderStatus: 'ready', job: null, events: [], riders: [{ id: 's1', name: 'Ade' }] });
    const r2 = render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
    await waitFor(() => expect(calls.length).toBe(2));
    expect(r2.container.innerHTML).toBe('');
  });

  it('accepted: S-W6 line, the hand-over box, Give to, Mark delivered, Stop; a Give to refusal reads one message', async () => {
    panel({ enabled: true, orderStatus: 'ready', referenceCode: 'OR-1', job: job({}), events: [], riders: [{ id: 's1', name: 'Ade' }, { id: 's2', name: 'Bola' }] });
    answers['POST /api/delivery/orders/o1'] = () => ({ status: 409, body: { ok: false, reason: 'give_refused' } }); // F25
    render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
    await screen.findByText('Ade accepted at ' + new Date('2026-12-08T10:05:00Z').toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }));
    expect(screen.getByLabelText("Rider's pickup code")).toBeTruthy();
    for (const name of ['Give to a rider', 'Stop dispatch', 'Wrong person', '+10 min']) expect(screen.getByRole('button', { name })).toBeTruthy();
    // Not on an open order: the database would close the rider's job instead (it marks delivered only a shipped order).
    expect(screen.queryByRole('button', { name: 'Mark delivered' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send to riders again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Give to a rider' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Give to a rider' }), { target: { value: 's2' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Give to a rider' })[1]);
    await screen.findByText("This rider can't take this order right now.");
    // The panel sends the job version it loaded, so a stale panel is refused ("This order changed").
    expect(calls.find(c => c.method === 'POST')?.body).toEqual({ businessId: 'b1', action: 'give_to', jobId: 'j1', version: 2, staffId: 's2' });
  });

  it('on load: S-W20d for a locked pickup and S-W20c when the rider was paused, removed or left (F91)', async () => {
    panel({ enabled: true, orderStatus: 'ready', referenceCode: 'OR-1', job: job({ pickupLocked: true, needs_attention: 'pickup_locked', pickupTriesLeft: 0 }), events: [], riders: [] });
    const r1 = render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
    await screen.findByText("⚠️ 5 wrong pickup codes for order OR-1. If this isn't your rider Ade, tap *Wrong person* to send the job again, or *Give to a rider*.");
    expect((screen.getByLabelText("Rider's pickup code") as HTMLInputElement).disabled).toBe(true);
    r1.unmount();

    for (const [attention, words] of [['rider_paused', 'was paused'], ['rider_removed', 'was removed'], ['rider_left', 'left your riders']] as const) {
      panel({ enabled: true, orderStatus: 'ready', referenceCode: 'OR-1', job: job({ status: 'manual', needs_attention: attention }), events: [], riders: [] });
      const r = render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
      await screen.findByText(`⚠️ Order OR-1 needs you: Ade ${words} while carrying it. Give it to another rider or deliver it yourself.`);
      expect(screen.getByText('Order needs you')).toBeTruthy();
      r.unmount();
    }
  });

  it('out for delivery: the delivery code, Make a new code, the handed-by line; no rider: Send to riders again', async () => {
    panel({ enabled: true, orderStatus: 'shipped', referenceCode: 'OR-1', job: job({ status: 'picked_up', deliveryCode: '4821' }),
      events: [{ kind: 'handover_ok', actor_role: 'staff', actor_label: 'sam@shop.test', created_at: '2026-12-08T10:20:00Z' }], riders: [{ id: 's1', name: 'Ade' }] });
    const { unmount } = render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
    await screen.findByText('Out for delivery with Ade');
    expect(screen.getByText('Delivery code: 4821')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Make a new code' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mark delivered' })).toBeTruthy();
    expect(screen.getByText(/^Handed over by sam@shop\.test \(staff\) at /)).toBeTruthy();
    expect(screen.queryByLabelText("Rider's pickup code")).toBeNull();
    unmount();

    panel({ enabled: true, orderStatus: 'ready', referenceCode: 'OR-1', job: job({ status: 'no_rider', rider_name: null }), events: [], riders: [{ id: 's1', name: 'Ade' }] });
    render(<OrderDeliveryPanel businessId="b1" orderId="o1" timeZone="UTC" />);
    await screen.findByText('No rider took this order. Deliver it yourself or send it again.');
    expect(screen.getByRole('button', { name: 'Send to riders again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Mark delivered' })).toBeNull();
  });
});

describe('riders section', () => {
  const list = (riders: unknown[], planOk = true) => ({
    enabled: true, planOk, settings: { dispatch_enabled: false, prep_minutes: null, lead_minutes: 10 }, riders,
  });

  it('renders nothing while off', async () => {
    answers['GET /api/riders'] = () => ({ body: { enabled: false } });
    const { container } = render(<RidersSection businessId="b1" timeZone="UTC" />);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(container.innerHTML).toBe('');
  });

  it('adds a rider (S-W3 with the link), refuses a duplicate (S-W4), shows the chips', async () => {
    answers['GET /api/riders'] = () => ({ body: list([
      { id: 's1', name: 'Ade', phone: '+2348011111111', status: 'invited', since: null, invitedAt: '2026-12-08T09:00:00Z', inviteExpired: true, inviteFailed: false, onDutySince: null, jobRef: null },
      { id: 's2', name: 'Bola', phone: '+2348022222222', status: 'active', since: null, invitedAt: null, inviteExpired: false, inviteFailed: false, onDutySince: null, jobRef: 'OR-9', jobRefs: ['OR-9'] },
      { id: 's5', name: 'Efe', phone: '+2348055555555', status: 'active', since: null, invitedAt: null, inviteExpired: false, inviteFailed: false, onDutySince: null, jobRef: 'OR-10', jobRefs: ['OR-10', 'OR-11'] },
      { id: 's3', name: 'Chidi', phone: '+2348033333333', status: 'paused', since: null, invitedAt: null, inviteExpired: false, inviteFailed: false, onDutySince: null, jobRef: null },
    ]) });
    let n = 0;
    answers['POST /api/riders'] = () => (n++ === 0
      ? { body: { ok: true, staffId: 's4', inviteLink: 'https://waaiio.com/m/b1/rider/abcdefghij' } }
      : { status: 409, body: { ok: false, reason: 'duplicate' } });
    render(<RidersSection businessId="b1" timeZone="UTC" />);
    expect(await screen.findByText('Invite expired')).toBeTruthy();
    expect(screen.getByText('On a job: OR-9')).toBeTruthy();
    expect(screen.getByText('On jobs: OR-10, OR-11')).toBeTruthy(); // F26
    expect(screen.getByText('Paused')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Re-invite' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Rider's name"), { target: { value: 'Dayo' } });
    fireEvent.change(screen.getByLabelText("Rider's WhatsApp number (with country code)"), { target: { value: '8012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add rider' }));
    await screen.findByText(/^Rider added\. We're sending Dayo an invite on WhatsApp now\. If it doesn't arrive, use Copy link or Share below\..*Waaiio doesn't check riders' ID/);
    expect(screen.getByText('https://waaiio.com/m/b1/rider/abcdefghij')).toBeTruthy();
    expect(calls.find(c => c.method === 'POST')?.body).toEqual({ businessId: 'b1', name: 'Dayo', phone: '+2348012345678' });

    fireEvent.change(screen.getByLabelText("Rider's name"), { target: { value: 'Dayo' } });
    fireEvent.change(screen.getByLabelText("Rider's WhatsApp number (with country code)"), { target: { value: '8012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add rider' }));
    await screen.findByText('This number is already one of your riders.');
  });

  it('a Starter shop sees the upgrade line instead of the form', async () => {
    answers['GET /api/riders'] = () => ({ body: list([], false) });
    render(<RidersSection businessId="b1" timeZone="UTC" />);
    await screen.findByText(C.planNeeded);
    expect(screen.queryByRole('button', { name: 'Add rider' })).toBeNull();
  });
});

function GrantHarness() {
  const { state, reload } = useHandoverGrants('b1');
  if (!state.enabled) return <p>off</p>;
  return <HandoverGrantSwitch businessId="b1" memberId="m1" name="Sam" email="sam@shop.test" state={state} onChanged={reload} />;
}

describe('Team switch and /handover page', () => {
  it('the switch is hidden while off, and turns the grant on', async () => {
    answers['GET /api/team/handover-grant'] = () => ({ body: { enabled: false, grants: [] } });
    const { unmount } = render(<GrantHarness />);
    await screen.findByText('off');
    unmount();

    let granted = false;
    answers['GET /api/team/handover-grant'] = () => ({ body: { enabled: true, grants: granted ? ['m1'] : [], notJoined: [] } });
    answers['POST /api/team/handover-grant'] = () => { granted = true; return { body: { ok: true, on: true } }; };
    render(<GrantHarness />);
    const sw = await screen.findByRole('switch', { name: 'Can hand over orders to riders' }) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    fireEvent.click(sw);
    await waitFor(() => expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(true));
    expect(calls.find(c => c.method === 'POST')?.body).toEqual({ businessId: 'b1', memberId: 'm1', on: true });
  });

  it('/handover: off sends to /dashboard; not allowed shows S-W79; one shop with no orders says so', async () => {
    answers['GET /api/handover'] = () => ({ body: { enabled: false, shops: [] } });
    const { unmount } = render(<HandoverPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
    unmount();

    answers['GET /api/handover'] = () => ({ body: { enabled: true, shops: [{ id: 'b1', name: 'Mama Put', role: 'staff' }], allowed: false, jobs: [] } });
    const r2 = render(<HandoverPage />);
    await screen.findByText("You don't have permission to hand over orders for Mama Put. Ask the owner to turn it on in Team.");
    r2.unmount();

    answers['GET /api/handover'] = () => ({ body: { enabled: true, shops: [{ id: 'b1', name: 'Mama Put', role: 'staff' }], allowed: true, jobs: [] } });
    const r3 = render(<HandoverPage />);
    await screen.findByText(C.noJobs);
    r3.unmount();

    // S-W79b: a grant exists but the signed-in email is not the invited one.
    answers['GET /api/handover'] = () => ({ body: { enabled: true, shops: [], wrongEmail: [{ shop: 'Mama Put', email: 'a***@example.com' }] } });
    const r4 = render(<HandoverPage />);
    await screen.findByText('Sign in with the email Mama Put invited (a***@example.com) to hand over orders.');
    expect(screen.queryByText(C.noJobs)).toBeNull();
    r4.unmount();

    // S-W79 from the shop list: a team member of a shop with no hand-over right sees it, not "No orders".
    answers['GET /api/handover'] = () => ({ body: { enabled: true, shops: [], noRight: [{ shop: 'Mama Put' }] } });
    render(<HandoverPage />);
    await screen.findByText("You don't have permission to hand over orders for Mama Put. Ask the owner to turn it on in Team.");
    expect(screen.queryByText(C.noJobs)).toBeNull();
  });

  it('/handover lists a job with the F98 fields and its code box', async () => {
    answers['GET /api/handover'] = () => ({ body: { enabled: true, shops: [{ id: 'b1', name: 'Mama Put', role: 'staff' }], allowed: true,
      jobs: [{ jobId: 'j1', ref: 'OR-7', riderStaffId: 's1', riderName: 'Ade', itemCount: 2, readyAt: null, version: 1, pickupLocked: false, triesLeft: 5 }] } });
    render(<HandoverPage />);
    await screen.findByText('OR-7 · 2 items');
    expect(screen.getByText('Rider: Ade. Check the name, then type the code the rider shows you.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Wrong person' })).toBeNull();
  });
});
