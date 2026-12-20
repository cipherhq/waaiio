import type { FlowContext, PromptList, PromptMessage, ValidationResult } from '../types';
import { getFlowCopy } from '../flow-localization';
import { isListPageNav, LIST_PAGE_MORE, LIST_PAGE_PREV, nextListPage, pageListRows } from './list-pages';

type ListRow = PromptList['items'][number];

/** Keep paging state local to the picker. Existing sessions start on page one. */
export function bookingListRows(ctx: FlowContext, pageKey: string, rows: ListRow[], fixed?: ListRow[]): ListRow[] {
  const page = pageListRows(rows, ctx.session.session_data[pageKey], {
    fixed,
    prev: { title: getFlowCopy(ctx.copyLang, 'nav.previous_page'), description: getFlowCopy(ctx.copyLang, 'nav.previous_desc'), postbackText: LIST_PAGE_PREV },
    more: { title: getFlowCopy(ctx.copyLang, 'nav.more_options'), description: getFlowCopy(ctx.copyLang, 'nav.more_desc'), postbackText: LIST_PAGE_MORE },
  });
  if (page.page > 0) ctx.session.session_data[pageKey] = page.page;
  else delete ctx.session.session_data[pageKey];
  return page.rows;
}

/**
 * Navigation is a same-step redisplay, not a successful selection.
 * The executor's choicePrompt path persists the page and sends it without
 * evaluating merchant-defined branches or counting an invalid reply.
 */
export async function bookingPageSelection(
  input: string,
  ctx: FlowContext,
  pageKey: string,
  prompt: (ctx: FlowContext) => Promise<PromptMessage[]>,
): Promise<ValidationResult | undefined> {
  if (!isListPageNav(input)) return undefined;
  ctx.session.session_data[pageKey] = nextListPage(ctx.session.session_data[pageKey], input);
  const messages = await prompt(ctx);
  const list = messages.find(message => message.type === 'list');
  if (list) return { valid: false, choicePrompt: list };

  // A stale page tap can arrive after the catalog has changed or emptied.
  // The existing validation retry path will re-show recovery buttons, or send
  // the current text notice when there is no longer an interactive picker.
  const notice = messages.find(message => message.type === 'text');
  delete ctx.session.session_data[pageKey];
  return { valid: false, errorMessage: notice?.text, persistSessionDataOnFailure: true };
}
