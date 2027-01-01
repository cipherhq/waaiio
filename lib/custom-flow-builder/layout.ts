import { withOrderMetadata, type EditableFlow, type FlowLayoutMetadata } from './order';

/**
 * Per-node default canvas placement (#1566 F10). A node with a stored position
 * keeps it untouched; every node without one gets a deterministic position
 * computed from the flow's existing order metadata (editor_order chains,
 * falling back to node order), on a grid cell that no stored card occupies.
 * Pure: never mutates the draft, so opening the canvas changes nothing.
 */

export const CARD_WIDTH = 288;
export const CARD_HEIGHT = 140;
const GAP_X = 96;
const GAP_Y = 72;
const COLUMNS = 3;
/** The start card is drawn above the grid, so default placement begins below it. */
const TOP = CARD_HEIGHT + GAP_Y;

/** Node ids in editor order: chains that follow the start first, then the rest in node order. */
function orderedIds(definition: EditableFlow): string[] {
  const source = withOrderMetadata(definition);
  const chains = source.editor_order?.chains ?? [];
  const seen = new Set<string>();
  const ids: string[] = [];
  const push = (id: string) => { if (!seen.has(id)) { seen.add(id); ids.push(id); } };
  for (const chain of chains) if (chain.followsStart) chain.members.forEach(push);
  for (const chain of chains) chain.members.forEach(push);
  for (const node of source.nodes) push(node.id);
  return ids;
}

export function computeLayout(definition: EditableFlow): FlowLayoutMetadata['positions'] {
  const stored = definition.editor_layout?.positions ?? {};
  const ids = new Set(definition.nodes.map(node => node.id));
  const positions: FlowLayoutMetadata['positions'] = {};
  for (const [id, position] of Object.entries(stored)) if (ids.has(id)) positions[id] = position;
  const taken = Object.values(positions);
  const free = (x: number, y: number) =>
    taken.every(position => Math.abs(position.x - x) >= CARD_WIDTH + GAP_X / 2 || Math.abs(position.y - y) >= CARD_HEIGHT + GAP_Y / 2);
  let cell = 0;
  for (const id of orderedIds(definition)) {
    if (positions[id]) continue;
    let x: number, y: number;
    do {
      x = (cell % COLUMNS) * (CARD_WIDTH + GAP_X);
      y = TOP + Math.floor(cell / COLUMNS) * (CARD_HEIGHT + GAP_Y);
      cell++;
    } while (!free(x, y));
    positions[id] = { x, y };
    taken.push(positions[id]);
  }
  return positions;
}
