/**
 * One question that opens to show its answer. `path` is where to go in the dashboard.
 * `tone="adaptive"` (#1723 F9) adds dark-mode colours for pages that support dark mode;
 * the default keeps the marketing pages' classes exactly as they were.
 */
export default function FaqItem({ q, path, children, open, tone = 'light' }: { q: string; path?: string; children: React.ReactNode; open?: boolean; tone?: 'light' | 'adaptive' }) {
  const dark = tone === 'adaptive';
  return (
    <details open={open || undefined} className={`group border-b border-[#ddd3f2]${dark ? ' dark:border-gray-800' : ''}`}>
      <summary className="flex min-h-[60px] cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-semibold [&::-webkit-details-marker]:hidden">
        {q}
        <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 -translate-y-0.5 rotate-45 border-b-[2.5px] border-r-[2.5px] border-[#5b21b6] transition group-open:translate-y-0.5 group-open:-rotate-[135deg] motion-reduce:transition-none${dark ? ' dark:border-[#c4b5fd]' : ''}`} />
      </summary>
      {path && <p className="mb-2 mt-1 w-fit rounded-lg bg-[#e9e0ff] px-3 py-[3px] text-[15px] font-semibold text-[#3d108f]"><span className="sr-only">In your dashboard: </span>{path}</p>}
      <p className={`max-w-[68ch] text-pretty pb-5 text-[17px] leading-[1.6] text-[#3f3658]${dark ? ' dark:text-gray-300' : ''}`}>{children}</p>
    </details>
  );
}
