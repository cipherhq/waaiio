import { createHash } from 'node:crypto';
import { getFlowCopy, fillFlowCopy } from '../flow-localization';
import type { FlowContext, PromptList, PromptMessage } from '../types';
import { truncTitle } from '../../utils/truncate';
import { bookingListRows } from './booking-list-pages';

export const SERVICE_CATEGORY_PREFIX = 'service_category:';
export const SERVICE_CATEGORY_BACK = 'service_category_back';

type ServiceRow = { id: string; name: string; category?: string | null };
export type ServiceGroup<T extends ServiceRow> = { id: string; name: string; services: T[]; other: boolean };

export function normalizeServiceCategory(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function serviceGroups<T extends ServiceRow>(services: T[], lang: string, businessId: string): ServiceGroup<T>[] {
  if (!services.some(service => service.category?.trim())) return [];
  const groups = new Map<string, ServiceGroup<T>>();
  for (const service of services) {
    const name = service.category?.trim() || 'Other services';
    const key = normalizeServiceCategory(name);
    if (!groups.has(key)) {
      const other = key === 'other services';
      groups.set(key, {
        id: SERVICE_CATEGORY_PREFIX + createHash('sha256').update(businessId + '\0' + key).digest('hex'),
        name: other ? getFlowCopy(lang, 'booking.other_services') : name,
        services: [],
        other,
      });
    }
    groups.get(key)!.services.push(service);
  }
  return [...groups.values()];
}

export const SERVICE_CATALOG_KEYS = [
  '_service_catalog_visited', '_service_catalog_group', '_service_category_page',
  '_service_list_page', '_service_catalog_snapshot', '_service_catalog_validated',
] as const;

export function clearServiceCatalogState(data: Record<string, unknown>, retainVisited = false): void {
  for (const key of SERVICE_CATALOG_KEYS) {
    if (key !== '_service_catalog_visited' || !retainVisited) delete data[key];
  }
}

export function visitServiceCatalog(ctx: FlowContext): void {
  const data = ctx.session.session_data;
  if (data._service_catalog_visited && data._service_catalog_visited !== ctx.business?.id) {
    clearServiceCatalogState(data);
  }
  data._service_catalog_visited = ctx.business?.id;
}

type Snapshot = { kind: 'categories' | 'services' | 'choices' | 'flat'; ids: string[]; accepted: boolean };

export function serviceCatalogSnapshot(ctx: FlowContext): Snapshot | undefined {
  return ctx.session.session_data._service_catalog_snapshot as Snapshot | undefined;
}

/** Every group/ambiguity menu invalidates the previous ordinal map until transport acceptance and CAS. */
export function stageServiceCatalogSnapshot(ctx: FlowContext, prompt: PromptList & Pick<PromptMessage, '_localization'>, kind: Snapshot['kind'], ids: string[]): PromptMessage & PromptList {
  const snapshot: Snapshot = { kind, ids, accepted: false };
  const data = ctx.session.session_data;
  data._service_catalog_snapshot = snapshot;
  return {
    ...prompt,
    footer: prompt.footer || getFlowCopy(ctx.copyLang, 'nav.footer'),
    _afterSend: async () => {
      if (data._service_catalog_snapshot !== snapshot || !ctx.persistServiceCatalogSnapshot) return;
      await ctx.persistServiceCatalogSnapshot({ ...data, _service_catalog_snapshot: { ...snapshot, accepted: true } });
    },
  };
}

export function categoryMenu<T extends ServiceRow>(ctx: FlowContext, groups: ServiceGroup<T>[]): PromptList {
  const rows = groups.map(group => ({
    title: truncTitle(group.name, 24),
    description: truncTitle(fillFlowCopy(ctx.copyLang,
      group.services.length === 1 ? 'booking.category_one_service' : 'booking.category_many_services',
      { count: String(group.services.length) }) + (group.name.length > 24 ? ' · ' + group.name : ''), 72),
    postbackText: group.id,
  }));
  const items = bookingListRows(ctx, '_service_category_page', rows, [
    { title: getFlowCopy(ctx.copyLang, 'nav.back_to_menu'), postbackText: 'menu' },
  ]);
  // Number colliding titles on the displayed page and show their full names.
  const shown = groups.filter(group => items.some(item => item.postbackText === group.id));
  const longNames: string[] = [];
  for (const [index, group] of shown.entries()) {
    const row = items.find(item => item.postbackText === group.id)!;
    const shortened = truncTitle(group.name, 24);
    if (shown.filter(item => truncTitle(item.name, 24) === shortened).length > 1) {
      row.title = truncTitle(`${index + 1}. ${group.name}`, 24);
      longNames.push(`${index + 1}. ${group.name}`);
    } else if (group.name.length > 24) {
      longNames.push(`${index + 1}. ${group.name}`);
    }
  }
  const body = [getFlowCopy(ctx.copyLang, 'booking.category_body'), ...longNames].join('\n').slice(0, 1024);
  return stageServiceCatalogSnapshot(ctx, {
    type: 'list',
    title: truncTitle(getFlowCopy(ctx.copyLang, 'booking.category_title'), 24),
    body,
    buttonLabel: truncTitle(getFlowCopy(ctx.copyLang, 'ordering.view_categories'), 20),
    items,
    _localization: { protectedValues: shown.map(group => group.name) },
  }, 'categories', shown.map(group => group.id));
}
