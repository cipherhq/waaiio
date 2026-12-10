/**
 * #1336 S13: support's "Finish forms" tool, rendered. Only the admin API helpers are stubbed.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: (...a: unknown[]) => f.get(...a), adminApiFetch: (...a: unknown[]) => f.post(...a) }));
import OwnNumberForms from '@/components/OwnNumberForms';

const biz = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHECK = 'I checked Facebook: no form with this name exists on this account';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const forms = [
  { form_id: 'f1', title: 'Case one form', meta_name: 'Waaiio Case one form abc', case: 1, retry_used: true, in_progress: false, status: 'needs_review', meta_flow_id: '5551' },
  { form_id: 'f2', title: 'Case two form', meta_name: 'Waaiio Case two form def', case: 2, retry_used: false, in_progress: false, status: 'creating', meta_flow_id: null },
  { form_id: 'f3', title: 'Case three form', meta_name: 'Waaiio Case three form ghi', case: 3, retry_used: false, in_progress: false, status: null, meta_flow_id: null },
  { form_id: 'f4', title: 'Busy form', meta_name: 'Waaiio Busy form jkl', case: 1, retry_used: false, in_progress: true, status: 'draft', meta_flow_id: '6661' },
];
beforeEach(() => {
  f.get.mockReset(); f.post.mockReset();
  f.get.mockImplementation(async () => json({ account: '1002', forms, case_2_check: CHECK }));
  f.post.mockImplementation(async () => json({ published: true }));
});
afterEach(() => { cleanup(); });

async function show() {
  render(<OwnNumberForms />);
  await userEvent.type(screen.getByLabelText('Business ID for missing forms'), biz);
  await userEvent.click(screen.getByRole('button', { name: 'Show forms' }));
  await screen.findByRole('group', { name: 'Case one form' });
}
const card = (title: string) => screen.getByRole('group', { name: title });
const body = (call = 0) => f.post.mock.calls[call][1] as Record<string, unknown>;

describe('Finish WhatsApp forms tool', () => {
  it('lists forms from GET with the case text and the current account', async () => {
    await show();
    expect(f.get).toHaveBeenCalledWith(`/api/admin/own-number-forms?businessId=${biz}`);
    expect(screen.getByText('1002')).toBeInTheDocument();
    expect(within(card('Case one form')).getByText(/Meta form known: finish it · automatic retry used · needs_review/)).toBeInTheDocument();
    expect(within(card('Case two form')).getByText(/Outcome unknown: check Facebook first · automatic retry not used/)).toBeInTheDocument();
    expect(within(card('Case three form')).getByText(/Not attempted: publish it/)).toBeInTheDocument();
    expect(within(card('Case two form')).getByText('Waaiio Case two form def')).toBeInTheDocument();
    expect(within(card('Case two form')).getByText(CHECK)).toBeInTheDocument();
  });
  it('hides actions for an in-progress row', async () => {
    await show();
    const busy = card('Busy form');
    expect(within(busy).getByText('In progress; try again in a few minutes.')).toBeInTheDocument();
    expect(within(busy).queryAllByRole('button')).toHaveLength(0);
    expect(within(busy).queryByRole('checkbox')).toBeNull();
  });
  it("'Start again' is disabled until the check is ticked, then POSTs restart with checked: true", async () => {
    await show();
    const two = card('Case two form');
    const start = within(two).getByRole('button', { name: 'Start again' });
    expect(start).toBeDisabled();
    await userEvent.click(start);
    expect(f.post).not.toHaveBeenCalled();
    await userEvent.click(within(two).getByRole('checkbox'));
    expect(start).toBeEnabled();
    await userEvent.click(start);
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(f.post.mock.calls[0][0]).toBe('/api/admin/own-number-forms');
    expect(body()).toEqual({ businessId: biz, formId: 'f2', action: 'restart', checked: true });
    // The list is read again after the action.
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledTimes(2));
  });
  // The outcome of an action stays on screen after the list reloads.
  it('shows "<title>: published." after a successful action', async () => {
    await show();
    await userEvent.click(within(card('Case three form')).getByRole('button', { name: 'Publish' }));
    expect(await screen.findByRole('status', {}, { timeout: 1000 })).toHaveTextContent('Case three form: published.');
  });
  it("'Use this form' POSTs bind with the entered metaFlowId", async () => {
    await show();
    const two = card('Case two form');
    const use = within(two).getByRole('button', { name: 'Use this form' });
    expect(use).toBeDisabled();
    await userEvent.type(within(two).getByLabelText('Form id from Facebook'), '8888');
    await userEvent.click(use);
    expect(body()).toEqual({ businessId: biz, formId: 'f2', action: 'bind', metaFlowId: '8888' });
  });
  it('case 1 and case 3 buttons POST finish and publish', async () => {
    await show();
    await userEvent.click(within(card('Case one form')).getByRole('button', { name: 'Finish from the Meta form' }));
    expect(body(0)).toEqual({ businessId: biz, formId: 'f1', action: 'finish' });
    await screen.findByRole('group', { name: 'Case three form' });
    await userEvent.click(within(card('Case three form')).getByRole('button', { name: 'Publish' }));
    expect(body(1)).toEqual({ businessId: biz, formId: 'f3', action: 'publish' });
  });
  it('renders a refused action in role=alert', async () => {
    f.post.mockImplementation(async () => json({ error: 'in progress; try again in a few minutes' }, 409));
    await show();
    await userEvent.click(within(card('Case three form')).getByRole('button', { name: 'Publish' }));
    expect(await screen.findByRole('alert', {}, { timeout: 1000 })).toHaveTextContent('in progress; try again in a few minutes');
  });
  it('renders a failed listing in role=alert', async () => {
    f.get.mockImplementation(async () => json({ error: 'Admin access required' }, 403));
    render(<OwnNumberForms />);
    await userEvent.type(screen.getByLabelText('Business ID for missing forms'), biz);
    await userEvent.click(screen.getByRole('button', { name: 'Show forms' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Admin access required');
    expect(screen.queryByRole('group')).toBeNull();
  });
  it('shows an empty state when nothing is missing', async () => {
    f.get.mockImplementation(async () => json({ account: '1002', forms: [], case_2_check: CHECK }));
    render(<OwnNumberForms />);
    await userEvent.type(screen.getByLabelText('Business ID for missing forms'), biz);
    await userEvent.click(screen.getByRole('button', { name: 'Show forms' }));
    expect(await screen.findByText('No missing forms for this shop.')).toBeInTheDocument();
  });
});
