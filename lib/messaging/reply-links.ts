/**
 * Fair-use reply button words and links (R-D2). Kept apart from reply-warnings.ts, which is server-only
 * (email, database), so the dashboard card can import them in the browser.
 */
export const REPLY_TOP_UP_LABEL = 'Top up';
export const REPLY_UPGRADE_LABEL = 'Upgrade';
export const REPLY_TOP_UP_PATH = '/dashboard/billing';
export const REPLY_UPGRADE_PATH = '/dashboard/settings?tab=account'; // the plan section of settings
