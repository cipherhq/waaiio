import { isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import { FLOW_START_PREFIX } from './custom-flow/menu';

const MAX_MENU_ITEMS = 1000;
const FLOW_ID = /^cf-start:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEditableMenuId(id: string): boolean {
  return id.startsWith(FLOW_START_PREFIX) ? FLOW_ID.test(id) :
    id.startsWith('cap_') && isSelfServiceCapabilityId(id.slice(4));
}

/** Invalid persisted preferences fall back to the canonical menu. */
export function readMenuOrder(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_MENU_ITEMS ||
      value.some(id => typeof id !== 'string' || !isEditableMenuId(id)) ||
      new Set(value).size !== value.length) return null;
  return value as string[];
}

/** Intersect with current eligibility and append newly available rows in their existing order. */
export function applyMenuOrder<T extends { id: string }>(items: T[], order: string[] | null): T[] {
  if (!order) return items;
  const ranks = new Map(order.map((id, index) => [id, index]));
  return [...items].sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length));
}
