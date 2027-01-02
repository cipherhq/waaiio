'use client';

import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import {
  Background, BackgroundVariant, Controls, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider,
  useReactFlow, type Connection, type Edge, type Node, type NodeProps, type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CustomFlowNode } from '@/lib/bot/custom-flow/types';
import type { EditableFlow } from '@/lib/custom-flow-builder/order';
import { computeLayout, CARD_WIDTH } from '@/lib/custom-flow-builder/layout';
import { stepLabel } from '@/lib/custom-flow-builder/block-label';
import { HANDOFF_FEATURE_NAME } from '@/lib/bot/custom-flow/handoff-copy';
import { isNewStep, stepIcon, type NewStep } from './StepPalette';
import { FlowMap } from './FlowMap';
import { Icons, NEW_STEP_TYPE, hasDragType } from './ui';

/**
 * Canvas view (#1566): the same draft FlowMap shows, drawn as draggable cards
 * with arrows. Every change calls back to FlowBuilder, which applies the
 * existing draft operations; nothing here changes the graph on its own.
 * Positions are editor metadata only (editor_layout); the runtime never reads them.
 */

const TYPE_NAME: Record<CustomFlowNode['type'], string> = { message: 'Message', menu: 'Buttons', lookup: 'Search my list', handoff: 'Use what you already have', ask: 'Question' };

interface StepData {
  draft: EditableFlow;
  node: CustomFlowNode;
  index: number;
  startId: string | undefined;
  open: boolean;
  textEditable: boolean;
  editable: boolean;
  onToggleStep: (id: string) => void;
  [key: string]: unknown;
}

function summaryOf(node: CustomFlowNode): string {
  if (node.type === 'lookup') return node.prompt || (node.table ? `Searches ${node.table}` : '');
  if (node.type === 'handoff') return node.capability === 'chat' ? 'Passes the chat to your team.' : `Continues in ${HANDOFF_FEATURE_NAME[node.capability] ?? 'your feature'}`;
  if (node.type === 'ask') return node.question;
  return node.text;
}

/** The list view's "Not connected yet" rule for a step's single exit (FlowMap exitFor). */
function missingNext(draft: EditableFlow, node: CustomFlowNode, startId: string | undefined): boolean {
  if (node.type === 'menu' || node.type === 'handoff') return false;
  const next = node.type === 'lookup' ? node.next || startId : node.next;
  return !!next && !draft.nodes.some(step => step.id === next);
}

/** One step card. Merchant text renders as React text nodes only (#1566 F3). */
function StepNode({ data }: NodeProps<Node<StepData>>) {
  const { draft, node, index, startId, open, textEditable, editable } = data;
  const label = `${index + 1}. ${stepLabel(draft, node)}`;
  const summary = summaryOf(node);
  const Icon = stepIcon(node);
  const accent = node.type === 'handoff' ? 'border-l-accent' : node.type === 'ask' ? 'border-l-[#13795B]' : 'border-l-brand';
  return <div style={{ width: CARD_WIDTH }}
    className={`rounded-xl border border-l-4 ${accent} bg-white text-left shadow-sm dark:bg-gray-800 ${open ? 'border-brand shadow-md ring-2 ring-brand ring-offset-2 ring-offset-white dark:border-brand-300 dark:ring-brand-300 dark:ring-offset-gray-900' : 'border-gray-200 dark:border-gray-700'}`}>
    <Handle type="target" position={Position.Left} className="!h-3 !w-3 !border-2 !border-white !bg-brand-300 dark:!border-gray-900" />
    <div className="flex items-start gap-2 p-3">
      <span aria-hidden="true" className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700 dark:bg-brand-900/60 dark:text-brand-100"><Icon /></span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wide text-brand-700 dark:text-brand-200">
          {TYPE_NAME[node.type]}
          {open && <span className="rounded-full bg-brand px-2 py-0.5 normal-case tracking-normal text-white">Editing</span>}
        </p>
        <h3 className="break-words text-sm font-semibold text-gray-900 dark:text-gray-100">{label}</h3>
        {node.id === startId && <p className="text-xs font-medium text-[#13795B] dark:text-emerald-300">First step</p>}
        {summary?.trim()
          ? <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-xs text-gray-600 dark:text-gray-400">{summary}</p>
          : <p className="mt-1 text-xs italic text-gray-500 dark:text-gray-400">No text yet</p>}
      </div>
      {textEditable && <button type="button" id={`canvas-step-edit-${node.id}`} aria-expanded={open} aria-label={`Edit ${label}`} onClick={() => data.onToggleStep(node.id)}
        className="nodrag min-h-9 shrink-0 rounded-lg border border-gray-300 px-2 py-1 text-xs font-medium text-gray-800 hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand dark:border-gray-600 dark:text-gray-100 dark:hover:bg-gray-700 dark:focus-visible:outline-brand-300">
        Edit
      </button>}
    </div>
    {node.type === 'menu' && <ul aria-label={`Options for ${label}`} className="space-y-1 border-t border-gray-100 px-3 py-2 dark:border-gray-700">
      {node.options.length === 0 && <li className="text-xs italic text-gray-500 dark:text-gray-400">No buttons yet</li>}
      {node.options.map((option, optionIndex) => <li key={optionIndex} className="relative flex items-center gap-2 pr-3 text-xs">
        <span className="max-w-full break-words rounded-2xl bg-white px-2 py-0.5 font-medium text-[#00796B] ring-1 ring-gray-200 dark:bg-gray-900 dark:text-[#53BDEB] dark:ring-gray-600">{option.label.trim() || 'Untitled button'}</span>
        {/* Same rule as the list view's destination pill: no destination, or one whose step was removed. */}
        {!draft.nodes.some(step => step.id === option.next) && <span className="rounded-2xl bg-red-50 px-2 py-0.5 font-semibold text-red-700 ring-1 ring-red-200 dark:bg-red-950/50 dark:text-red-200 dark:ring-red-800">Not connected yet</span>}
        <Handle type="source" id={`option-${optionIndex}`} position={Position.Right} isConnectable={editable}
          className="!-right-4 !h-3 !w-3 !border-2 !border-white !bg-brand-300 dark:!border-gray-900" style={{ position: 'absolute', top: '50%' }} />
      </li>)}
    </ul>}
    {node.type === 'handoff'
      ? <p className="border-t border-gray-100 px-3 py-2 text-xs font-semibold text-amber-900 dark:border-gray-700 dark:text-amber-100">Continues in {HANDOFF_FEATURE_NAME[node.capability] ?? 'your feature'}</p>
      : node.type !== 'menu' && <div className="relative flex items-center gap-2 border-t border-gray-100 px-3 py-2 text-xs text-gray-600 dark:border-gray-700 dark:text-gray-400">
        Then
        {/* Same rule as the list view's exit pill: a next step that was removed (a lookup with none returns to the start). */}
        {missingNext(draft, node, startId) && <span className="rounded-2xl bg-red-50 px-2 py-0.5 font-semibold text-red-700 ring-1 ring-red-200 dark:bg-red-950/50 dark:text-red-200 dark:ring-red-800">Not connected yet</span>}
        <Handle type="source" id="next" position={Position.Right} isConnectable={editable}
          className="!-right-1 !h-3 !w-3 !border-2 !border-white !bg-brand-300 dark:!border-gray-900" style={{ position: 'absolute', top: '50%' }} />
      </div>}
  </div>;
}

/** The start card: entry keyword, greeting and fallback. Fixed, never a drop target. */
function StartNode({ data }: NodeProps<Node<{ draft: EditableFlow; startLabel: string | null }>>) {
  const { draft, startLabel } = data;
  return <div style={{ width: CARD_WIDTH }} className="rounded-xl border-2 border-whatsapp bg-white p-3 text-left shadow-sm dark:bg-gray-800">
    <p className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-[#13795B] dark:text-emerald-300"><Icons.play width={12} height={12} /> Flow start</p>
    <p className="mt-1 break-words text-sm font-semibold text-gray-900 dark:text-gray-100">
      {draft.entry_keyword?.trim() ? <>Someone sends <span className="rounded bg-whatsapp/20 px-1.5 py-0.5 font-mono">{draft.entry_keyword.trim()}</span></> : 'Pick a start word to begin'}
    </p>
    {draft.greeting?.trim() && <p className="mt-1 line-clamp-2 break-words text-xs text-gray-600 dark:text-gray-400">{draft.greeting}</p>}
    {!draft.entry_keyword?.trim() && startLabel && <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">Starts at {startLabel}</p>}
    <Handle type="source" id="start" position={Position.Right} isConnectable={false} className="!h-3 !w-3 !border-2 !border-white !bg-whatsapp dark:!border-gray-900" />
  </div>;
}

const nodeTypes = { step: StepNode, start: StartNode };
// React Flow ids: steps are namespaced so no merchant step id (any string) can equal the start card's.
const START_ID = 'start';
const stepNodeId = (id: string) => `step:${id}`;
const stepIdOf = (nodeId: string) => nodeId.slice('step:'.length);

function buildEdges(draft: EditableFlow, startId: string | undefined): Edge[] {
  const ids = new Set(draft.nodes.map(node => node.id));
  const edges: Edge[] = [];
  const marker = { type: MarkerType.ArrowClosed, width: 18, height: 18, color: '#B794F6' };
  const style = { stroke: '#B794F6', strokeWidth: 2 };
  if (startId && ids.has(startId)) edges.push({ id: 'start-edge', source: START_ID, sourceHandle: 'start', target: stepNodeId(startId), style: { stroke: '#25D366', strokeWidth: 2 }, markerEnd: { ...marker, color: '#25D366' } });
  for (const node of draft.nodes) {
    if (node.type === 'handoff') continue;
    if (node.type === 'menu') {
      node.options.forEach((option, index) => {
        if (option.next && ids.has(option.next)) edges.push({ id: `${node.id}-option-${index}`, source: stepNodeId(node.id), sourceHandle: `option-${index}`, target: stepNodeId(option.next), style, markerEnd: marker });
      });
      continue;
    }
    // Same runtime rules as the engine: a lookup with no next returns to the start step.
    const next = node.type === 'lookup' ? node.next || startId : node.next;
    if (next && ids.has(next)) edges.push({ id: `${node.id}-next`, source: stepNodeId(node.id), sourceHandle: 'next', target: stepNodeId(next), style, markerEnd: marker });
  }
  return edges;
}

interface CanvasProps {
  draft: EditableFlow;
  editable: boolean;
  textEditable?: boolean;
  busy?: boolean;
  openSteps: string[];
  onToggleStep: (id: string) => void;
  renderEditor: (node: CustomFlowNode, index: number) => ReactNode;
  renderEntries?: (node: CustomFlowNode) => ReactNode;
  /** A palette step was dropped on the canvas, at this canvas position. */
  onDropStep?: (type: NewStep, position: { x: number; y: number }) => void;
  /** A connection was drawn: re-point this source (a step's "next" or one menu button) at the target step. */
  onConnectStep?: (sourceId: string, handle: string, targetId: string) => void;
  /** A card was dragged: the full position map to persist in the draft. */
  onLayoutChange?: (positions: Record<string, { x: number; y: number }>) => void;
  /** A palette step is being dragged: light the canvas up as a drop target, as list view lights its drop zones. */
  paletteDragging?: boolean;
}

function Canvas({ draft, editable, textEditable = editable, busy = false, openSteps, onToggleStep, onDropStep, onConnectStep, onLayoutChange, paletteDragging = false }: CanvasProps) {
  const { screenToFlowPosition } = useReactFlow();
  const startId = draft.start_node ?? draft.nodes[0]?.id;
  const positions = useMemo(() => computeLayout(draft), [draft]);
  const startLabel = useMemo(() => {
    const index = draft.nodes.findIndex(node => node.id === startId);
    return index < 0 ? null : `${index + 1}. ${stepLabel(draft, draft.nodes[index])}`;
  }, [draft, startId]);
  const canEdit = editable && !busy;
  const [nodes, setNodes] = useState<Node[]>([]);
  useEffect(() => {
    setNodes([
      { id: START_ID, type: 'start', position: { x: 0, y: 0 }, draggable: false, selectable: false, data: { draft, startLabel } },
      ...draft.nodes.map((node, index) => ({
        id: stepNodeId(node.id), type: 'step', position: positions[node.id] ?? { x: 0, y: 0 }, draggable: canEdit,
        data: { draft, node, index, startId, open: textEditable && openSteps.includes(node.id), textEditable, editable: canEdit, onToggleStep } satisfies StepData,
      })),
    ]);
  }, [draft, positions, startId, startLabel, openSteps, textEditable, canEdit, onToggleStep]);
  const edges = useMemo(() => buildEdges(draft, startId), [draft, startId]);

  const paletteDrag = (event: DragEvent) => canEdit && hasDragType(event.dataTransfer?.types, NEW_STEP_TYPE);
  const dropReady = canEdit && paletteDragging;
  return <div data-testid="flow-canvas" data-drop-ready={dropReady || undefined} className={`h-[36rem] overflow-hidden rounded-2xl border bg-white dark:bg-gray-900 ${dropReady ? 'border-dashed border-brand ring-2 ring-brand/40 dark:border-brand-300' : 'border-gray-200 dark:border-gray-700'}`}
    onDragOver={event => { if (paletteDrag(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
    onDrop={event => {
      if (!paletteDrag(event)) return;
      event.preventDefault();
      const type = event.dataTransfer.getData(NEW_STEP_TYPE);
      if (isNewStep(type)) onDropStep?.(type, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
    }}>
    <ReactFlow
      nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView
      onNodesChange={(changes => {
        setNodes(current => changes.applyTo(current));
        // A finished move (the end of a drag, or an arrow-key move, which has no drag-stop event)
        // is saved to the draft. A cancelled drag puts cards back where they were, so nothing changes.
        if (!canEdit) return;
        const moved: Record<string, { x: number; y: number }> = {};
        for (const change of changes) {
          if (change.type !== 'position' || change.dragging !== false || !change.position || change.id === START_ID) continue;
          const id = stepIdOf(change.id);
          const to = { x: Math.round(change.position.x), y: Math.round(change.position.y) };
          if (positions[id]?.x !== to.x || positions[id]?.y !== to.y) moved[id] = to;
        }
        if (Object.keys(moved).length > 0) onLayoutChange?.({ ...positions, ...moved });
      }) satisfies OnNodesChange<Node>}
      onConnect={(connection: Connection) => {
        if (!canEdit || !connection.source || !connection.target || connection.source === START_ID || connection.target === START_ID) return;
        onConnectStep?.(stepIdOf(connection.source), connection.sourceHandle ?? 'next', stepIdOf(connection.target));
      }}
      nodesDraggable={canEdit} nodesConnectable={canEdit} elementsSelectable={!busy}
      deleteKeyCode={null} multiSelectionKeyCode={null} selectionKeyCode={null}
      edgesFocusable={false} edgesReconnectable={false}
      minZoom={0.2} maxZoom={1.75} proOptions={{ hideAttribution: false }}>
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} className="!bg-white dark:!bg-gray-900" color="#EDE5FF" />
      <Controls showInteractive={false} position="bottom-right" />
    </ReactFlow>
  </div>;
}

export function CanvasBuilder(props: CanvasProps) {
  const { draft, busy = false, openSteps, onToggleStep, renderEditor, renderEntries, textEditable = props.editable } = props;
  const openNode = draft.nodes.find(node => textEditable && openSteps.includes(node.id));
  const openIndex = openNode ? draft.nodes.findIndex(node => node.id === openNode.id) : -1;
  // List entries render once, below the canvas or card list, on every screen size (one mounted form per list step).
  const entryNodes = renderEntries ? draft.nodes.filter(node => node.type === 'lookup') : [];
  return <div className="space-y-4">
    {/* lg and up: the canvas. Moving cards and drawing connections need this width (#1566 F8). */}
    <div className="hidden lg:block">
      <ReactFlowProvider>
        <Canvas {...props} />
      </ReactFlowProvider>
      <p className="mt-2 text-xs text-gray-600 dark:text-gray-400">Drag a dot to another card to connect it, or tap the dot and then tap the card.</p>
    </div>
    {/* Below lg: read the flow and change any step's words; the existing map, structure locked. */}
    <div className="lg:hidden space-y-3">
      <p className="rounded-lg bg-brand-50 px-3 py-2 text-xs text-brand-800 dark:bg-brand-900/40 dark:text-brand-100">
        On a phone you can read the flow and change any step&apos;s words. To move cards and draw connections, open it on a computer.
      </p>
      {/* The one editor instance renders in the shared panel below, so no id exists twice. */}
      <FlowMap draft={draft} editable={false} textEditable={textEditable} busy={busy} openSteps={openSteps}
        onToggleStep={onToggleStep} renderEditor={() => null} />
    </div>
    {/* One editor for every screen size: under the canvas on lg+, under the card list below it. */}
    {openNode && <div id={`canvas-editor-${openNode.id}`} role="group" aria-labelledby={`editing-heading-${openNode.id}`}
      className="space-y-4 rounded-xl border-t-2 border-brand bg-white p-3 shadow-sm dark:border-brand-300 dark:bg-gray-800 sm:p-4">
      {renderEditor(openNode, openIndex)}
    </div>}
    {entryNodes.length > 0 && <section aria-label="Lists in this flow" className="space-y-3">
      {entryNodes.map(node => <div key={node.id} className="overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">{renderEntries?.(node)}</div>)}
    </section>}
  </div>;
}
