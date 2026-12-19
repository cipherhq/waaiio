import type { FlowContext, PromptList, ValidationResult } from '../types';
import { getFlowCopy } from '../flow-localization';
import { isListPageNav, LIST_PAGE_MORE, LIST_PAGE_PREV, nextListPage, pageListRows } from './list-pages';

type ListRow = PromptList['items'][number];

/** Keep paging state local to the picker. Existing sessions start on page one. */
export function bookingListRows(ctx: FlowContext, pageKey: string, rows: ListRow[]): ListRow[] {
  const page = pageListRows(rows, ctx.session.session_data[pageKey], {
    prev: { title: getFlowCopy(ctx.copyLang, 'nav.previous_page'), description: getFlowCopy(ctx.copyLang, 'nav.previous_desc'), postbackText: LIST_PAGE_PREV },
    more: { title: getFlowCopy(ctx.copyLang, 'nav.more_options'), description: getFlowCopy(ctx.copyLang, 'nav.more_desc'), postbackText: LIST_PAGE_MORE },
  });
  if (page.page > 0) ctx.session.session_data[pageKey] = page.page;
  else delete ctx.session.session_data[pageKey];
  return page.rows;
}

export function bookingPageSelection(input: string, ctx: FlowContext, pageKey: string): ValidationResult | undefined {
  if (!isListPageNav(input)) return undefined;
  return { valid: true, data: { [pageKey]: nextListPage(ctx.session.session_data[pageKey], input), _booking_page_nav: pageKey } };
}

/** Consume navigation before any service selection or checkout transition. */
export function stayOnBookingPage(ctx: FlowContext, pageKey: string): boolean {
  const data = ctx.session.session_data;
  if (data._booking_page_nav === pageKey) {
    delete data._booking_page_nav;
    return true;
  }
  delete data[pageKey];
  return false;
}
