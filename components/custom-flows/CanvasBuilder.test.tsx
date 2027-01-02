// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NodeChangeset, type NodeChange } from '@xyflow/react';
import { FlowBuilder } from './FlowBuilder';
import { setMessageDestination } from '@/lib/custom-flow-builder/order';

// The real React Flow renders; this only records the props the canvas gives it, so a test can
// fire its own callbacks (connect, move) the way React Flow does, through the real FlowBuilder handlers.
const reactFlow = vi.hoisted(() => ({ props: null as null | Record<string, any>, toFlow: null as null | ((p: { x: number; y: number }) => { x: number; y: number }) }));
vi.mock('@xyflow/react', async (original) => {
  const actual = await original<typeof import('@xyflow/react')>();
  return {
    ...actual,
    ReactFlow: (props: Record<string, any>) => { reactFlow.props = props; return React.createElement(actual.ReactFlow, props as any); },
    // jsdom has no layout, so React Flow's screen-to-canvas conversion gives NaN; a test can supply a fixed one.
    useReactFlow: () => {
      const flow = actual.useReactFlow();
      return React.useMemo(() => ({ ...flow, screenToFlowPosition: (p: { x: number; y: number }) => reactFlow.toFlow ? reactFlow.toFlow(p) : flow.screenToFlowPosition(p) }), [flow]);
    },
  };
});

// Rendered tests for the canvas view (#1566). The same draft, drawn as cards
// and arrows; every action posts the existing payload shape. React Flow needs
// the measurement APIs jsdom lacks, mocked per the xyflow testing recipe.

class ResizeObserverMock {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe(target: Element) { this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  unobserve() {}
  disconnect() {}
}
class DOMMatrixReadOnlyMock {
  m22: number;
  constructor(transform?: string) { this.m22 = transform ? +(transform.match(/scale\(([1-9.]+)\)/)?.[1] ?? 1) : 1; }
}
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverMock);
  vi.stubGlobal('DOMMatrixReadOnly', DOMMatrixReadOnlyMock);
  Object.defineProperties(window.HTMLElement.prototype, {
    offsetHeight: { configurable: true, get() { return parseFloat(this.style.height) || 200; } },
    offsetWidth: { configurable: true, get() { return parseFloat(this.style.width) || 200; } },
  });
  (window.SVGElement.prototype as any).getBBox = () => ({ x: 0, y: 0, width: 0, height: 0 });
  window.localStorage.clear();
});

const food = { id: 'food', name: 'Food orders', status: 'draft', greeting: 'Welcome to the kitchen', fallback_message: 'Tap a button', entry_keyword: 'FOOD', start_node: 'main', nodes: [
  { id: 'main', type: 'menu', text: 'What next?', options: [{ label: 'Order', next: 'order' }, { label: 'Broken', next: '' }] },
  { id: 'order', type: 'message', text: '<img src=x onerror=alert(1)> Jollof is \u20A62,500', next: null },
] };
const bare = { id: 'bare', name: 'No word yet', status: 'draft', greeting: '', fallback_message: 'Sorry', entry_keyword: null, nodes: [
  { id: 'only', type: 'message', text: 'Hello', next: null },
] };
const crowded = { id: 'crowded', name: 'Ten buttons', status: 'draft', greeting: 'Hi', fallback_message: 'Sorry', entry_keyword: 'TEN', start_node: 'big', nodes: [
  { id: 'big', type: 'menu', text: 'Pick', options: Array.from({ length: 10 }, (_, i) => ({ label: `B${i}`, next: 'done' })) },
  { id: 'done', type: 'message', text: 'Done', next: null },
] };
type Flow = typeof food | typeof bare | typeof crowded;
let flows: Array<{ id: string; version: number; definition: Flow; published_definition: Flow | null; published_version: number | null }>;
let posts: Array<Record<string, any>>;
let failNextSave: string[] | null;
let dataTables: Array<Record<string, unknown>>;

beforeEach(() => {
  flows = [
    { id: 'food', version: 1, definition: structuredClone(food), published_definition: null, published_version: null },
    { id: 'bare', version: 1, definition: structuredClone(bare), published_definition: null, published_version: null },
    { id: 'crowded', version: 1, definition: structuredClone(crowded), published_definition: null, published_version: null },
  ];
  posts = [];
  failNextSave = null;
  dataTables = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url.startsWith('/api/custom-flows/data')) return { ok: true, json: async () => ({ tables: dataTables, rows: [] }) };
    if (!options?.method) return { ok: true, json: async () => ({ flows: structuredClone(flows) }) };
    const body = JSON.parse(String(options.body)); posts.push(body);
    if (body.action === 'preview') return { ok: true, json: async () => ({ messages: [] }) };
    if (failNextSave) { const errors = failNextSave; failNextSave = null; return { ok: false, status: 400, json: async () => ({ errors }) }; }
    const flow = { id: body.id ?? 'food', version: (body.version ?? 1) + 1, definition: body.definition, published_definition: null, published_version: null };
    return { ok: true, json: async () => ({ flow }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); reactFlow.toFlow = null; });

async function openFlow(name = 'Food orders') {
  render(<FlowBuilder businessId="biz" businessDetails={{ name: 'Mama Nkechi' }} />);
  fireEvent.click(await screen.findByRole('option', { name: new RegExp(name) }));
  await screen.findByRole('group', { name: 'Builder view' });
}
async function toCanvas() {
  fireEvent.click(screen.getByRole('button', { name: 'Canvas view' }));
  // The canvas is a next/dynamic import: the first test pays the cold module load.
  await screen.findByTestId('flow-canvas', {}, { timeout: 20_000 });
}

describe('list view keeps the canvas layout (#1566 F11)', () => {
  it('an edit and Save in list view posts editor_layout unchanged', async () => {
    const layout = { version: 1, positions: { main: { x: 40, y: 220 }, order: { x: 420, y: 220 } } };
    (flows[0].definition as any).editor_layout = structuredClone(layout);
    await openFlow();
    expect(screen.getByRole('region', { name: 'Step map' })).toBeTruthy(); // list view
    fireEvent.click(screen.getByRole('button', { name: /Edit 2\. Order/ }));
    fireEvent.change(await screen.findByLabelText('Message', { selector: 'textarea' }), { target: { value: 'Changed in list view' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(posts.some(p => p.action === 'save')).toBe(true));
    const saved = posts.find(p => p.action === 'save')!;
    expect(saved.definition.editor_layout).toEqual(layout);
    expect(saved.definition.nodes.find((n: any) => n.id === 'order').text).toBe('Changed in list view');
  });
});

describe('view toggle (#1566 F1)', () => {
  it('defaults to list view, switches to canvas, and persists only the view name per browser', async () => {
    await openFlow();
    expect(screen.getByRole('region', { name: 'Step map' })).toBeTruthy(); // list view by default
    expect(screen.queryByTestId('flow-canvas')).toBeNull();
    await toCanvas();
    expect(window.localStorage.getItem('waaiio.customFlows.view')).toBe('canvas');
    expect(Object.keys(window.localStorage)).toEqual(['waaiio.customFlows.view']); // never flow data
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(window.localStorage.getItem('waaiio.customFlows.view')).toBe('list');
  });
  it('keeps unsaved edits across a toggle in both directions, with no refetch', async () => {
    await openFlow();
    fireEvent.click(screen.getByRole('button', { name: /Edit 2\. Order/ }));
    const field = await screen.findByLabelText('Message', { selector: 'textarea' });
    fireEvent.change(field, { target: { value: 'Changed words' } });
    const fetches = (fetch as any).mock.calls.length;
    await toCanvas();
    expect((await screen.findByLabelText('Message', { selector: 'textarea' }) as HTMLTextAreaElement).value).toBe('Changed words');
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect((await screen.findByLabelText('Message', { selector: 'textarea' }) as HTMLTextAreaElement).value).toBe('Changed words');
    expect((fetch as any).mock.calls.length).toBe(fetches); // same in-memory draft, no reload
    expect(screen.getAllByText('Unsaved changes').length).toBeGreaterThan(0);
  });
  it('falls back to list view and keeps working when localStorage is unavailable', async () => {
    const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, clear: () => {} };
    const original = window.localStorage;
    Object.defineProperty(window, 'localStorage', { configurable: true, value: throwing });
    try {
      await openFlow();
      expect(screen.getByRole('region', { name: 'Step map' })).toBeTruthy();
      await toCanvas(); // in-memory preference for the session
      expect(screen.getByTestId('flow-canvas')).toBeTruthy();
    } finally {
      Object.defineProperty(window, 'localStorage', { configurable: true, value: original });
    }
  });
});

describe('canvas cards and connections (#1566 F2/F3/F12)', () => {
  it('renders every step as a card with its existing label, arrows only for real destinations, and inert merchant text', async () => {
    await openFlow();
    await toCanvas();
    const canvas = screen.getByTestId('flow-canvas');
    await waitFor(() => expect(within(canvas).getByText(/1\. Main menu|1\. Buttons|What next\?/)).toBeTruthy());
    // Merchant text renders as text nodes: the script-ish string appears verbatim, no element is created.
    expect(within(canvas).getByText(/<img src=x onerror=alert\(1\)>/)).toBeTruthy();
    expect(canvas.querySelector('img')).toBeNull();
    // The connected option has an edge; the unset one shows the existing warning instead.
    await waitFor(() => expect(canvas.querySelector('[data-id="main-option-0"]')).toBeTruthy());
    expect(canvas.querySelector('[data-id="main-option-1"]')).toBeNull();
    expect(within(canvas).getByText('Not connected yet')).toBeTruthy();
    // Start card shows the start word; zoom controls are real focusable buttons (F12).
    expect(within(canvas).getByText('FOOD')).toBeTruthy();
    expect(canvas.querySelector('.react-flow__controls-zoomin')).toBeTruthy();
    expect(canvas.querySelector('.react-flow__controls-zoomout')).toBeTruthy();
    expect(canvas.querySelector('.react-flow__controls-fitview')).toBeTruthy();
    for (const control of canvas.querySelectorAll('.react-flow__controls button')) expect(control.tagName).toBe('BUTTON');
  });
  it('keeps the start card apart from steps whose ids look like it (Graphify P2 on #1797)', async () => {
    const clash = { id: 'clash', name: 'Clashing ids', status: 'draft', greeting: 'Hi', fallback_message: 'Sorry', entry_keyword: 'CLASH', start_node: '__start__', nodes: [
      { id: '__start__', type: 'message', text: 'First step', next: 'start' },
      { id: 'start', type: 'message', text: 'Second step', next: null },
    ] };
    flows.push({ id: 'clash', version: 1, definition: clash as unknown as Flow, published_definition: null, published_version: null });
    await openFlow('Clashing ids');
    await toCanvas();
    const canvas = screen.getByTestId('flow-canvas');
    await waitFor(() => expect(within(canvas).getAllByText('Second step').length).toBeGreaterThan(0));
    // Three distinct cards: the start card and both steps, each with its own id.
    const ids = [...canvas.querySelectorAll('.react-flow__node')].map(node => node.getAttribute('data-id'));
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(within(canvas).getAllByText('First step').length).toBeGreaterThan(0);
    expect(within(canvas).getByText('CLASH')).toBeTruthy();
    // The start arrow and the step arrow both render.
    await waitFor(() => expect(canvas.querySelector('[data-id="start-edge"]')).toBeTruthy());
    expect(canvas.querySelector('[data-id="__start__-next"]')).toBeTruthy();
  });
  it('warns on a button whose step was removed, as the list view does (Codex P2 on #1797)', async () => {
    flows[0].definition.nodes[0] = { ...flows[0].definition.nodes[0], options: [{ label: 'Order', next: 'order' }, { label: 'Gone', next: 'deleted_step' }] } as typeof food.nodes[0];
    await openFlow();
    await toCanvas();
    const canvas = screen.getByTestId('flow-canvas');
    const options = await within(canvas).findByRole('list', { name: /Options for/ });
    const gone = within(options).getByText('Gone').closest('li')!;
    expect(within(gone).getByText('Not connected yet')).toBeTruthy();
    expect(within(within(options).getByText('Order').closest('li')!).queryByText('Not connected yet')).toBeNull();
  });
  it('shows the empty-keyword wording on the start card', async () => {
    await openFlow('No word yet');
    await toCanvas();
    expect(within(screen.getByTestId('flow-canvas')).getByText('Pick a start word to begin')).toBeTruthy();
  });
});

describe('same actions and limits from canvas view (#1566 F4/F6/F7)', () => {
  it('palette add creates the same step, and Save posts the same payload shape', async () => {
    await openFlow();
    await toCanvas();
    fireEvent.click(screen.getByRole('button', { name: /Send a message/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(posts.length).toBe(1));
    expect(Object.keys(posts[0]).sort()).toEqual(['action', 'businessId', 'definition', 'id', 'inputs', 'version']);
    expect(posts[0].action).toBe('save');
    expect(posts[0].definition.nodes).toHaveLength(3);
    expect(posts[0].definition.nodes.at(-1)).toMatchObject({ type: 'message', text: '' });
  });
  it('Edit focuses the visible editor under the canvas, and Done returns focus to the card (Codex P2 on #1797)', async () => {
    await openFlow();
    await toCanvas();
    const canvas = screen.getByTestId('flow-canvas');
    await waitFor(() => expect(canvas.querySelector('#canvas-step-edit-order')).toBeTruthy());
    fireEvent.click(canvas.querySelector('#canvas-step-edit-order')!);
    const editor = await waitFor(() => { const panel = document.getElementById('canvas-editor-order'); expect(panel).toBeTruthy(); return panel!; });
    await waitFor(() => expect(editor.contains(document.activeElement)).toBe(true));
    expect(document.activeElement?.matches('textarea, input, select')).toBe(true);
    fireEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(document.activeElement?.id).toBe('canvas-step-edit-order'));
  });
  it('shows each list step\'s entries once in canvas view (Codex P2 on #1797)', async () => {
    dataTables = [{ id: 't-artists', name: 'artists', columns: [{ name: 'name', label: 'Name', type: 'text', required: true }], editor_schema_version: 1, updated_at: 'v0' }];
    const lists = { id: 'lists', name: 'Artist finder', status: 'draft', greeting: 'Hi', fallback_message: 'Sorry', entry_keyword: 'ART', start_node: 'find', tables: [{ name: 'artists', columns: [{ name: 'name', label: 'Name', type: 'text', required: true }] }], nodes: [
      { id: 'find', type: 'lookup', table: 'artists', prompt: 'Type a name', search_fields: ['name'], reply: '{{name}}', no_match: 'Not found', next: null },
    ] };
    flows.push({ id: 'lists', version: 1, definition: lists as unknown as Flow, published_definition: null, published_version: null });
    await openFlow('Artist finder');
    await toCanvas();
    const section = await screen.findByRole('region', { name: 'Lists in this flow' });
    const add = await within(section).findAllByRole('button', { name: /^\+ Add/ });
    expect(add).toHaveLength(1);
    // Only one entry form exists on the page, not a second hidden copy in the small-screen list.
    expect(screen.getAllByRole('button', { name: /^\+ Add/ })).toHaveLength(1);
  });
  it('lights the canvas up as a drop target while a palette step is dragged (Graphify P3 on #1797)', async () => {
    await openFlow();
    await toCanvas();
    const canvas = screen.getByTestId('flow-canvas');
    expect(canvas.getAttribute('data-drop-ready')).toBeNull();
    const data: Record<string, string> = {};
    const transfer = { get types() { return Object.keys(data); }, setData(type: string, value: string) { data[type] = value; }, getData(type: string) { return data[type] ?? ''; }, effectAllowed: 'all', dropEffect: 'none' };
    const chip = screen.getByRole('button', { name: /Send a message/ });
    fireEvent.dragStart(chip, { dataTransfer: transfer });
    expect(canvas.getAttribute('data-drop-ready')).toBe('true');
    expect(canvas.className).toContain('border-dashed');
    fireEvent.dragEnd(chip, { dataTransfer: transfer });
    expect(canvas.getAttribute('data-drop-ready')).toBeNull();
  });
  it('Try it posts the same preview action from canvas view', async () => {
    await openFlow();
    await toCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Try it' }));
    await waitFor(() => expect(posts.length).toBe(1));
    expect(posts[0]).toMatchObject({ action: 'preview', businessId: 'biz', id: 'food', inputs: [] });
  });
  it('validation errors surface the same way, and the 10-button cap still holds', async () => {
    await openFlow('Ten buttons');
    await toCanvas();
    // Opening a flow opens its start step's editor; in canvas view it renders once, in the shared panel.
    const addButton = await screen.findByRole('button', { name: 'Add a button' });
    expect((addButton as HTMLButtonElement).disabled).toBe(true);
    failNextSave = ['Node "big" has a problem.'];
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    // friendlyErrors maps the raw engine message to the same merchant wording as list view.
    expect((await screen.findByRole('alert')).textContent).toContain('needs fixing');
  });
});

describe('small screens (#1566 F8)', () => {
  it('offers a read-only words-editable list below lg, and the canvas only at lg and up', async () => {
    await openFlow();
    await toCanvas();
    expect(screen.getByText(/On a phone you can read the flow and change any step's words/)).toBeTruthy();
    const canvasSide = screen.getByTestId('flow-canvas').closest('.hidden.lg\\:block');
    expect(canvasSide).toBeTruthy();
    const fallback = screen.getByRole('region', { name: 'Step map' });
    expect(fallback.closest('.lg\\:hidden')).toBeTruthy();
    // Structure is locked on the fallback: no drag grips, no drop zones; words stay editable.
    expect(within(fallback).queryByTitle('Drag to move this step')).toBeNull();
    expect(fallback.querySelector('[data-drop-zone]')).toBeNull();
    expect(within(fallback).getByRole('button', { name: /Edit 1\./ })).toBeTruthy();
  });
});

describe('canvas edits change exactly the right fields (#1566 F4/F5; Reviewer A on #1797)', () => {
  const mixed = { id: 'mixed', name: 'Mixed steps', status: 'draft', greeting: 'Hi', fallback_message: 'Sorry', entry_keyword: 'MIX', start_node: 'pick',
    tables: [{ name: 'artists', columns: [{ name: 'name', label: 'Name', type: 'text', required: true }] }],
    editor_layout: { version: 1, positions: { pick: { x: 40, y: 40 }, msg: { x: 400, y: 40 }, q: { x: 760, y: 40 }, find: { x: 1120, y: 40 } } },
    nodes: [
      { id: 'pick', type: 'menu', text: 'Pick', options: [{ label: 'A', next: 'msg' }, { label: 'B', next: 'msg' }] },
      { id: 'msg', type: 'message', text: 'Hello', next: null },
      { id: 'q', type: 'ask', answer_type: 'text', question: 'Your name?', next: null },
      { id: 'find', type: 'lookup', table: 'artists', prompt: 'Type a name', search_fields: ['name'], reply: '{{name}}', no_match: 'Not found', next: null },
    ] };

  beforeEach(() => {
    dataTables = [{ id: 't-artists', name: 'artists', columns: [{ name: 'name', label: 'Name', type: 'text', required: true }], editor_schema_version: 1, updated_at: 'v0' }];
    flows.push({ id: 'mixed', version: 1, definition: structuredClone(mixed) as unknown as Flow, published_definition: null, published_version: null });
  });

  async function save() {
    const before = posts.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(posts.slice(before).some(p => p.action === 'save')).toBe(true));
    return structuredClone(posts.slice(before).find(p => p.action === 'save')!.definition);
  }
  /** Open the flow in canvas view and Save once with no change: what the builder itself sends. */
  async function openMixed() {
    await openFlow('Mixed steps');
    await toCanvas();
    await waitFor(() => expect(reactFlow.props?.onConnect).toBeTypeOf('function'));
    return save();
  }
  const moves = (changes: Array<Record<string, unknown>>) => act(() => { reactFlow.props!.onNodesChange(new NodeChangeset(changes as unknown as NodeChange[])); });

  it.each([
    ['one menu button (the second)', 'step:pick', 'option-1', 'step:find', (d: any) => d.nodes[0].options[1]],
    ['a question\'s next', 'step:q', 'next', 'step:pick', (d: any) => d.nodes[2]],
    ['a search step\'s next', 'step:find', 'next', 'step:msg', (d: any) => d.nodes[3]],
  ])('(a) drawing a connection from %s rewrites exactly that field', async (_label, source, sourceHandle, target, holder) => {
    const baseline = await openMixed();
    act(() => { reactFlow.props!.onConnect({ source, sourceHandle, target, targetHandle: null }); });
    const saved = await save();
    expect(holder(saved).next).toBe(target.slice('step:'.length));
    // Put that one field back: everything else is exactly what the builder sent before.
    holder(saved).next = holder(baseline).next;
    expect(saved).toEqual(baseline);
  });

  it('(a) drawing a connection from a message\'s next does exactly what the list view\'s "Goes to" does', async () => {
    const baseline = await openMixed();
    act(() => { reactFlow.props!.onConnect({ source: 'step:msg', sourceHandle: 'next', target: 'step:q', targetHandle: null }); });
    const saved = await save();
    // The same draft operation as the list editor: that one next, plus the list order it keeps alongside.
    expect(saved).toEqual(setMessageDestination(baseline, 'msg', 'q'));
    expect(saved.nodes[1].next).toBe('q');
    expect({ ...saved, nodes: baseline.nodes, editor_order: baseline.editor_order }).toEqual(baseline);
    expect(saved.nodes.filter((_: unknown, i: number) => i !== 1)).toEqual(baseline.nodes.filter((_: unknown, i: number) => i !== 1));
    expect({ ...saved.nodes[1], next: null }).toEqual(baseline.nodes[1]);
  });

  it('(a) connections to or from the start card, or from a button that does not exist, change nothing', async () => {
    const baseline = await openMixed();
    act(() => {
      reactFlow.props!.onConnect({ source: 'start', sourceHandle: 'start', target: 'step:msg', targetHandle: null });
      reactFlow.props!.onConnect({ source: 'step:msg', sourceHandle: 'next', target: 'start', targetHandle: null });
      reactFlow.props!.onConnect({ source: 'step:pick', sourceHandle: 'option-7', target: 'step:msg', targetHandle: null });
    });
    expect(await save()).toEqual(baseline);
  });

  it('(b) moving a card (drag end) changes only editor_layout in what Save sends', async () => {
    const baseline = await openMixed();
    moves([{ id: 'step:q', type: 'position', position: { x: 700.4, y: 300.6 }, dragging: true }]);
    expect(await save()).toEqual(baseline); // still dragging: nothing written to the draft yet
    moves([{ id: 'step:q', type: 'position', position: { x: 760.4, y: 320.6 }, dragging: false }]);
    const saved = await save();
    expect(saved.editor_layout).toEqual({ version: 1, positions: { ...baseline.editor_layout.positions, q: { x: 760, y: 321 } } });
    expect({ ...saved, editor_layout: baseline.editor_layout }).toEqual(baseline);
  });

  it('(b) an arrow-key move is saved the same way (it has no drag-stop event; Reviewer A P3)', async () => {
    const baseline = await openMixed();
    // What React Flow sends when a selected card is moved with an arrow key: one finished position change.
    moves([{ id: 'step:msg', type: 'position', position: { x: 405, y: 40 }, dragging: false }]);
    const saved = await save();
    expect(saved.editor_layout.positions).toEqual({ ...baseline.editor_layout.positions, msg: { x: 405, y: 40 } });
    expect({ ...saved, editor_layout: baseline.editor_layout }).toEqual(baseline);
  });

  it('(b) a cancelled drag that puts the card back, a move of the start card, or a selection, changes nothing', async () => {
    const baseline = await openMixed();
    moves([{ id: 'step:msg', type: 'position', position: { x: 400, y: 40 }, dragging: false }]);
    moves([{ id: 'start', type: 'position', position: { x: 90, y: 90 }, dragging: false }]);
    moves([{ id: 'step:q', type: 'select', selected: true }]);
    expect(await save()).toEqual(baseline);
  });

  function dropMessage(clientX: number, clientY: number) {
    const data: Record<string, string> = { 'application/x-waaiio-new-step': 'message' };
    const transfer = { get types() { return Object.keys(data); }, setData() {}, getData(type: string) { return data[type] ?? ''; }, effectAllowed: 'copy', dropEffect: 'none' };
    fireEvent.drop(screen.getByTestId('flow-canvas'), { dataTransfer: transfer, clientX, clientY });
  }
  // The palette add and the drop give the step a random id; compare with it replaced.
  const withoutId = (d: any, id: string) => JSON.parse(JSON.stringify(d).split(id).join('NEW'));

  it('(c) a canvas drop creates the same step as a palette add, plus its position', async () => {
    const baseline = await openMixed();
    fireEvent.click(screen.getAllByRole('button', { name: /Send a message/ })[0]);
    const added = await save();
    const clicked = added.nodes.at(-1);
    expect(added.editor_layout).toEqual(baseline.editor_layout); // a palette add stores no position
    cleanup(); posts = [];
    flows = flows.map(flow => flow.id === 'mixed' ? { ...flow, version: 1, definition: structuredClone(mixed) as unknown as Flow } : flow);
    expect(await openMixed()).toEqual(baseline);
    // jsdom drop events carry no pointer position, so the stand-in returns a fixed canvas point.
    reactFlow.toFlow = () => ({ x: 199.6, y: 148.6 });
    dropMessage(300, 200);
    const dropped = await save();
    const node = dropped.nodes.at(-1);
    expect(dropped.editor_layout).toEqual({ version: 1, positions: { ...baseline.editor_layout.positions, [node.id]: { x: 200, y: 149 } } });
    expect(withoutId({ ...dropped, editor_layout: baseline.editor_layout }, node.id)).toEqual(withoutId(added, clicked.id));
  });

  it('(c) a drop whose canvas position cannot be worked out still adds the step, with no position, and Save works', async () => {
    const baseline = await openMixed();
    dropMessage(300, 200); // jsdom: React Flow gives NaN here
    const dropped = await save();
    expect(dropped.nodes).toHaveLength(baseline.nodes.length + 1);
    expect(dropped.editor_layout).toEqual(baseline.editor_layout);
  });
});

describe('"Not connected yet" on the canvas Then row (#1566 F3 parity; Reviewer A on #1797)', () => {
  it('warns for message, question and search steps whose next step was removed, as the list view does', async () => {
    const broken = { id: 'broken', name: 'Broken exits', status: 'draft', greeting: 'Hi', fallback_message: 'Sorry', entry_keyword: 'BRK', start_node: 'msg',
      tables: [{ name: 'artists', columns: [{ name: 'name', label: 'Name', type: 'text', required: true }] }],
      nodes: [
        { id: 'msg', type: 'message', text: 'Hello', next: 'gone_1' },
        { id: 'q', type: 'ask', answer_type: 'text', question: 'Your name?', next: 'gone_2' },
        { id: 'find', type: 'lookup', table: 'artists', prompt: 'Type a name', search_fields: ['name'], reply: '{{name}}', no_match: 'Not found', next: 'gone_3' },
        { id: 'ok', type: 'message', text: 'Fine', next: 'msg' },
        { id: 'end', type: 'message', text: 'Bye', next: null },
        { id: 'back', type: 'lookup', table: 'artists', prompt: 'Again', search_fields: ['name'], reply: '{{name}}', no_match: 'None', next: null },
      ] };
    dataTables = [{ id: 't-artists', name: 'artists', columns: [{ name: 'name', label: 'Name', type: 'text', required: true }], editor_schema_version: 1, updated_at: 'v0' }];
    flows.push({ id: 'broken', version: 1, definition: broken as unknown as Flow, published_definition: null, published_version: null });
    await openFlow('Broken exits');
    await toCanvas();
    const canvas = screen.getByTestId('flow-canvas');
    const card = async (title: RegExp) => (await within(canvas).findByRole('heading', { name: title })).closest('.react-flow__node') as HTMLElement;
    for (const title of [/^1\./, /^2\./, /^3\./]) expect(within(await card(title)).getByText('Not connected yet')).toBeTruthy();
    // A real next, no next (the flow ends), and a search step with none (it returns to the start): no warning.
    for (const title of [/^4\./, /^5\./, /^6\./]) expect(within(await card(title)).queryByText('Not connected yet')).toBeNull();
  });
});
