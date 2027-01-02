// @vitest-environment jsdom
/**
 * #1815: on the waiver signing page the "I confirm that I am 18 years of age or older" box was
 * already ticked when the page opened. Owner decision (2027-01-02, option A): it starts unticked,
 * so the Parent / Guardian section shows until an adult ticks the box. Signing needs the box
 * ticked OR the guardian section filled in. No wording change. Renders the real page; only the
 * route params, fetch and the canvas drawing context are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useParams: () => ({ token: 'tok-1' }) }));

const posts: Array<Record<string, any>> = [];

beforeEach(() => {
  posts.length = 0;
  const ctx = { scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,sig');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/waivers/sign') {
      posts.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({
      id: 'w-1', title: 'Climbing Waiver', body: 'Terms', fields: [], pdf_url: null,
      business_name: 'Rock Gym', logo_url: null, subscription_tier: 'pro',
    }), { status: 200 });
  }));
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const { default: WaiverSignPage } = await import('@/app/waiver/[token]/page');

async function openPage() {
  render(<WaiverSignPage />);
  await screen.findByText('Climbing Waiver');
}
const ageBox = () => screen.getByLabelText(/I confirm that I am 18 years of age or older/) as HTMLInputElement;
const signButton = () => screen.getByRole('button', { name: 'Sign Waiver' }) as HTMLButtonElement;
function sign(canvas: Element) { fireEvent.mouseDown(canvas, { clientX: 5, clientY: 5 }); fireEvent.mouseUp(canvas); }
function fillSigner() {
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Ada' } });
  fireEvent.change(screen.getByPlaceholderText('Last name'), { target: { value: 'Lovelace' } });
  fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'ada@example.com' } });
  fireEvent.click(screen.getByLabelText(/I have read and agree/));
  const canvases = document.querySelectorAll('canvas');
  sign(canvases[canvases.length - 1]);
}

describe('#1815 the 18+ box starts unticked', () => {
  it('opens unticked, with the Parent / Guardian section showing', async () => {
    await openPage();
    expect(ageBox().checked).toBe(false);
    expect(screen.getByText('Parent / Guardian Required')).toBeTruthy();
  });

  it('cannot be signed with the box unticked and no guardian', async () => {
    await openPage();
    fillSigner();
    expect(signButton().disabled).toBe(true);
  });

  it('an adult ticks the box: the guardian section goes and the waiver signs as an adult', async () => {
    await openPage();
    fillSigner();
    fireEvent.click(ageBox());
    expect(screen.queryByText('Parent / Guardian Required')).toBeNull();
    expect(signButton().disabled).toBe(false);
    await act(async () => { fireEvent.click(signButton()); });
    expect(posts).toHaveLength(1);
    expect(posts[0].metadata?.is_minor).toBeUndefined();
    expect(posts[0].customer_name).toBe('Ada Lovelace');
  });

  it('a minor leaves it unticked and the guardian signs: sent with is_minor=true', async () => {
    await openPage();
    fillSigner();
    fireEvent.change(screen.getByPlaceholderText('Parent/Guardian name'), { target: { value: 'Grace Hopper' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Parent' } });
    expect(signButton().disabled).toBe(true);
    sign(document.querySelectorAll('canvas')[0]);
    expect(signButton().disabled).toBe(false);
    await act(async () => { fireEvent.click(signButton()); });
    expect(posts).toHaveLength(1);
    expect(posts[0].metadata).toMatchObject({
      is_minor: 'true', guardian_name: 'Grace Hopper', guardian_relationship: 'Parent',
      guardian_signature: 'data:image/png;base64,sig',
    });
  });
});
