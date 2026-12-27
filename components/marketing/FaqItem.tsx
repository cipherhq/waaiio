/** One question that opens to show its answer. `path` is where to go in the dashboard. */
export default function FaqItem({ q, path, children, open }: { q: string; path?: string; children: React.ReactNode; open?: boolean }) {
  return (
    <details open={open || undefined} className="group border-b border-[#ddd3f2]">
      <summary className="flex min-h-[60px] cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-semibold [&::-webkit-details-marker]:hidden">
        {q}
        <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 -translate-y-0.5 rotate-45 border-b-[2.5px] border-r-[2.5px] border-[#5b21b6] transition group-open:translate-y-0.5 group-open:-rotate-[135deg] motion-reduce:transition-none" />
      </summary>
      {path && <p className="mb-2 mt-1 w-fit rounded-lg bg-[#e9e0ff] px-3 py-[3px] text-[15px] font-semibold text-[#3d108f]"><span className="sr-only">In your dashboard: </span>{path}</p>}
      <p className="max-w-[68ch] text-pretty pb-5 text-[17px] leading-[1.6] text-[#3f3658]">{children}</p>
    </details>
  );
}
