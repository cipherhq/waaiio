import { Fragment } from 'react';
import FaqItem from '@/components/marketing/FaqItem';
import type { PublicFaq } from '@/lib/shop/public-faqs';

/**
 * The "Questions" section at the bottom of a business's shop page and booking page (#1723 F1–F5,
 * F16, F21). Renders nothing when there are no FAQs. Merchant text is rendered as React text only;
 * line breaks in an answer become <br>. No Waaiio name, so white-label pages show it as is (F8, F19).
 */
export default function ShopQuestions({ faqs, tone = 'light', className = '' }: { faqs: PublicFaq[]; tone?: 'light' | 'adaptive'; className?: string }) {
  if (faqs.length === 0) return null;
  return (
    <section aria-labelledby="shop-questions-heading" className={className}>
      <h2 id="shop-questions-heading" className="mb-2 text-xl font-medium">Questions</h2>
      <div>
        {faqs.map((faq, index) => (
          <FaqItem key={index} q={faq.question} tone={tone}>
            {faq.answer.split('\n').map((line, lineIndex) => (
              <Fragment key={lineIndex}>{lineIndex > 0 && <br />}{line}</Fragment>
            ))}
          </FaqItem>
        ))}
      </div>
    </section>
  );
}
