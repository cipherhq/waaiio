import Link from 'next/link';
import TryWaaiio from '@/components/marketing/TryWaaiio';
import look from '@/components/marketing/site.module.css';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { shopDomainConfig } from '@/lib/shop/shop-domain-routing.mjs';
import FaqList from '../faq/FaqList';
import { helpTopics } from './questions';
import { customerFeePublicFrom } from '@/lib/payments/customerFeePublic';

// Says whether own numbers are open, so it is never cached (lib/channels/own-number-open.ts).
export const dynamic = 'force-dynamic';

export default async function HelpPage() {
  return (
    <>
      <FaqList
        topics={helpTopics({ ownNumberOpen: await ownNumberOpenToEveryone(), storeOpen: shopDomainConfig() !== null, customerFeeWords: customerFeePublicFrom() !== null })}
        title="Help for your shop"
        lead="Steps for setting up, taking bookings and getting paid."
        searchLabel="Search the help"
        examples="For example: payout, opening hours, menu"
      />
      <section className={`${look.day} bg-[#bdeed3] py-[clamp(44px,5vw,76px)] text-[17px] text-[#0d2f20]`}>
        <div className={`${look.wrap} flex flex-wrap items-center justify-between gap-x-12 gap-y-6`}>
          <div>
            <h2 className={`${look.title} !text-[clamp(28px,3vw,40px)]`}>Still stuck?</h2>
            <p className="mt-2">Message our team on WhatsApp, or send us an email.</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/contact" className={look.button}>Message our team</Link>
            <a href="mailto:support@waaiio.com" className={`${look.button} !bg-[#0d2f20]/10 !text-[#0d2f20] hover:!bg-[#0d2f20]/20`}>Email us</a>
          </div>
        </div>
      </section>
      <TryWaaiio />
    </>
  );
}
