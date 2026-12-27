'use client';

import Link from 'next/link';
import { useState } from 'react';
import FaqItem from '@/components/marketing/FaqItem';
import SiteIcon from '@/components/marketing/SiteIcon';
import look from '@/components/marketing/site.module.css';
import type { Topic } from './questions';

/** The heading, the search box and the questions. Every answer is in the page from the start, open or closed. */
export default function FaqList({ topics, title, lead, searchLabel, examples }: { topics: Topic[]; title: string; lead?: string; searchLabel: string; examples: string }) {
  const [typed, setTyped] = useState('');
  const word = typed.trim().toLowerCase();
  const matches = topics
    .map((t) => ({ ...t, questions: t.questions.filter((x) => `${x.q} ${x.path ?? ''} ${x.a}`.toLowerCase().includes(word)) }))
    .filter((t) => t.questions.length > 0);

  return (
    <>
      <section className={`${look.night} ${look.opening} pb-12 pt-[108px] sm:pb-20 lg:pt-[160px]`}>
        <div className={`${look.wrap} ${look.over}`}>
          <h1 className={`${look.display} max-w-[13ch] !text-[clamp(42px,5.7vw,80px)]`}>{title}</h1>
          {lead && <p className={look.lead}>{lead}</p>}
          <label htmlFor="faq-search" className="mb-2 mt-7 block text-[17px] font-semibold">{searchLabel}</label>
          <input
            id="faq-search"
            type="search"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={examples}
            className="min-h-[54px] w-full max-w-[560px] rounded-[10px] bg-white px-4 text-[17px] text-site-ink placeholder:text-[#655b7d]"
          />
          <p role="status" className="mt-3.5 text-[17px]">
            {matches.length === 0 && <>Nothing matches that. Try another word, or <Link href="/contact" className="font-semibold underline underline-offset-2">message our team on WhatsApp</Link>.</>}
          </p>
        </div>
      </section>
      <section className={`${look.day} bg-white pb-20 pt-9 text-site-ink sm:pb-28`}>
        <div className={`${look.wrap} grid gap-x-16 gap-y-8 lg:grid-cols-[230px_minmax(0,1fr)]`}>
          <nav aria-label="Topics" className="flex flex-wrap gap-x-5 lg:sticky lg:top-24 lg:block lg:self-start">
            {matches.map((t) => (
              <a key={t.id} href={`#${t.id}`} className="flex min-h-[44px] items-center font-semibold text-[#5b21b6] hover:underline hover:underline-offset-4">{t.title}</a>
            ))}
          </nav>
          <div className="max-w-[820px]">
            {matches.map((t) => (
              <div key={t.id} id={t.id} className="scroll-mt-24 pb-12 last:pb-0">
                <h2 className="mb-4 flex items-center gap-3.5 text-[clamp(26px,2.6vw,34px)] font-[650] leading-tight tracking-[-.03em]">
                  <span className="grid h-[46px] w-[46px] shrink-0 place-items-center rounded-[12px_12px_12px_3px] bg-[#e6dbff] text-[#5a1fbf]"><SiteIcon name={t.icon} className="h-[60%] w-[60%]" /></span>
                  {t.title}
                </h2>
                {t.questions.map((x) => (
                  // A new key when a search starts or ends, so matches open and then close again.
                  <FaqItem key={`${x.q}-${word !== ''}`} q={x.q} path={x.path} open={word !== ''}>{x.linked ?? x.a}</FaqItem>
                ))}
              </div>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
