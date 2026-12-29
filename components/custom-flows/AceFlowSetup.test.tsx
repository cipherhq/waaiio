// @vitest-environment jsdom
/**
 * #1641 F13–F17: Ace's Custom Flow plan, previewed and created through
 * FlowSetup's existing steps (blank setup, create_table per list, save).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FlowSetup } from './FlowSetup';
import { createTemplate } from '@/lib/custom-flow-builder/templates';
import { validateDefinition } from '@/lib/bot/custom-flow/definition';
import type { AceFlowPlan } from '@/lib/custom-flow-builder/ace-plan';

const plan: AceFlowPlan = {
  name: 'Youth retreat',
  menu_text: 'Welcome to the retreat. What would you like?',
  sections: [
    { kind: 'list', label: 'Programme', prompt: 'Type a day', columns: [{ name: 'day', label: 'Day' }, { name: 'session', label: 'Session' }], reply: '{{day}}: {{session}}', search: ['day'] },
    { kind: 'message', label: 'Questions', text: '' },
    { kind: 'ask', label: 'Coming?', question: 'Will you attend?', answer_type: 'yes_no', options: [] },
    { kind: 'handoff', label: 'Give an offering', capability: 'giving' },
  ],
};

let posts: Array<{ url: string; body: Record<string, any> }>;
let saved: any;

beforeEach(() => {
  posts = [];
  saved = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    const ok = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(body) });
    const body = JSON.parse(String(options?.body ?? '{}'));
    posts.push({ url, body });
    if (url === '/api/custom-flows/setup') {
      const made = createTemplate({ id: body.id, businessId: 'business', template: body.template, name: body.name, keyword: body.keyword, language: 'en', timezone: 'Africa/Lagos', currency: 'NGN', bindings: body.bindings });
      return ok({ flow: { id: body.id, version: 1, definition: made.definition, published_definition: null, published_version: null } }, 201);
    }
    if (url === '/api/custom-flows/data') return ok({ data: { id: body.id } });
    if (body.action === 'save') { saved = body.definition; return ok({ flow: { id: body.id, version: 2, definition: body.definition, published_definition: null, published_version: null } }); }
    return ok({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Ace plan in the setup form', () => {
  it('previews the plan with the approved lines, in place of the ticks', () => {
    render(<FlowSetup businessId="business" template="blank" acePlan={plan} onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole('heading', { name: "Here's Ace's plan for your flow" })).toBeTruthy();
    expect(screen.getByText('Suggested by Ace — check before saving')).toBeTruthy();
    expect(screen.getByText('Main menu: “Welcome to the retreat. What would you like?”')).toBeTruthy();
    expect(screen.getByText('List people search: Programme. Columns: Day, Session. It starts empty; you fill it in.')).toBeTruthy();
    expect(screen.getByText('Message: Questions')).toBeTruthy();
    expect(screen.getByText('Question: Coming?')).toBeTruthy();
    expect(screen.getByText('Hands over to Giving: Give an offering')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'What should people be able to do?' })).toBeNull();
    expect((screen.getByLabelText('Flow name') as HTMLInputElement).value).toBe('Youth retreat');
    expect((screen.getByLabelText('Word people send to start') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: 'Create flow' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('Create flow uses only the existing requests, makes empty lists and a flow that passes the publish checks', async () => {
    const created = vi.fn();
    render(<FlowSetup businessId="business" template="blank" acePlan={plan} onCreated={created} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create flow' }));
    await waitFor(() => expect(created).toHaveBeenCalledOnce());
    expect(posts.map(p => [p.url, p.body.action ?? p.body.template])).toEqual([
      ['/api/custom-flows/setup', 'blank'], ['/api/custom-flows/data', 'create_table'], ['/api/custom-flows', 'save'],
    ]);
    expect(posts[0].body.keyword).toBe('');
    expect(posts[1].body).toMatchObject({ action: 'create_table', name: 'Programme', columns: [{ name: 'day', type: 'text' }, { name: 'session', type: 'text' }] });
    expect(posts.some(p => p.body.action === 'create_row')).toBe(false);
    const handoff = saved.nodes.find((n: any) => n.type === 'handoff');
    expect(handoff).not.toHaveProperty('record_id');
    // The only thing left for the merchant is the empty fixed message.
    expect(validateDefinition(saved)).toEqual(['Message node "info_ace_2" has no text.']);
  });
});
