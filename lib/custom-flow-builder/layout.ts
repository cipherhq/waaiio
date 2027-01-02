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
/** Height of one menu button row on a card (text-xs pill plus space-y-1), rounded up. */
const OPTION_ROW = 28;

/** A card's drawn height, estimated from its content: a menu card grows with its buttons. */
export function cardHeight(node: EditableFlow['nodes'][number] | undefined): number {
  return node?.type === 'menu' ? CARD_HEIGHT + Math.max(1, node.options.length) * OPTION_ROW : CARD_HEIGHT;
}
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
  // No prototype: step ids are free text, so "__proto__" or "constructor" must stay ordinary keys.
  const positions: FlowLayoutMetadata['positions'] = Object.create(null);
  for (const [id, position] of Object.entries(stored)) if (ids.has(id)) positions[id] = position;
  const heightOf = new Map(definition.nodes.map(node => [node.id, cardHeight(node)]));
  const taken = Object.entries(positions).map(([id, position]) => ({ ...position, height: heightOf.get(id) ?? CARD_HEIGHT }));
  // Two cards clash when their boxes, padded by half a gap, overlap.
  const free = (x: number, y: number, height: number) =>
    taken.every(card => Math.abs(card.x - x) >= CARD_WIDTH + GAP_X / 2 || card.y >= y + height + GAP_Y / 2 || y >= card.y + card.height + GAP_Y / 2);
  // Each grid row starts below the tallest card of the row above, so a long menu never covers the card under it.
  const rowTop = [TOP];
  const rowHeight = [0];
  let cell = 0;
  for (const id of orderedIds(definition)) {
    if (Object.hasOwn(positions, id)) continue;
    const height = heightOf.get(id) ?? CARD_HEIGHT;
    let x: number, y: number, row: number;
    do {
      row = Math.floor(cell / COLUMNS);
      if (rowTop[row] === undefined) { rowTop[row] = rowTop[row - 1] + Math.max(CARD_HEIGHT, rowHeight[row - 1]) + GAP_Y; rowHeight[row] = 0; }
      x = (cell % COLUMNS) * (CARD_WIDTH + GAP_X);
      y = rowTop[row];
      cell++;
    } while (!free(x, y, height));
    rowHeight[row] = Math.max(rowHeight[row], height);
    positions[id] = { x, y };
    taken.push({ x, y, height });
  }
  return positions;
}
