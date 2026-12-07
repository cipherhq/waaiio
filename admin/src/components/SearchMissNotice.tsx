/**
 * Shown when a record picked in quick search is not in the list this page has
 * loaded (for example, older than the newest rows shown), so a pick never
 * silently does nothing.
 */
export function SearchMissNotice({ what, onClose }: { what: string; onClose: () => void }) {
  return (
    <div role="status" className="mt-4 flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
      <span>That {what} isn't in the list shown here, so it can't be opened from this page yet.</span>
      <button type="button" onClick={onClose} className="shrink-0 font-medium underline">Dismiss</button>
    </div>
  );
}
