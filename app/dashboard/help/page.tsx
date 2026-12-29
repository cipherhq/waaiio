'use client';

import { useState } from 'react';
import { TOUR_RESTART_HREF } from '@/lib/dashboard-tour';
import Link from 'next/link';
import { useOwnNumberOpen } from '@/hooks/useOwnNumberOpen';
import { ownNumberHelp } from '@/lib/own-number-words';
import { useCustomerFeePublicFrom } from '@/hooks/useCustomerFeePublicFrom';
import { CUSTOMER_FEE_HIDDEN_FEES_ADDITION } from '@/lib/payments/customerFeePublicWords';

interface HelpArticle {
  category: string;
  question: string;
  answer: string;
  link?: string;
}

const helpArticles = (open: boolean, customerFeeWords = false): HelpArticle[] => [
  // Getting Started
  { category: 'Getting Started', question: 'How do I add my first service?', answer: 'Go to Services in the sidebar → Click "Add Service" → Enter the service name, price, and duration → Save. Your bot will immediately start offering this service to customers.' },
  { category: 'Getting Started', question: 'How do I set my operating hours?', answer: 'Go to Settings → Scroll to "Operating Hours" → Toggle the days you\'re open and set start/end times for each day → Save. The bot will only offer time slots during your operating hours.' },
  { category: 'Getting Started', question: 'How do I share my WhatsApp link?', answer: `Go to QR Code & Link in the sidebar. Choose an available action, such as Scan to Book, Scan to Order, Scan to Pay or Scan to Get Started. Copy your Waaiio link or download the QR code or poster. The recipient opens the link or scans the QR code, then taps Send in WhatsApp to start. Existing links still work.${open ? ' An eligible action-specific link can also take customers straight to that action on your connected own number.' : ''}`, link: '/dashboard/qr-code' },
  { category: 'Getting Started', question: 'How do customers find my business?', answer: 'Share your Waaiio link or QR code from the QR Code & Link page. On Waaiio\'s shared number, customers can also send your bot code (e.g. "KINGS-CUTS").' },
  { category: 'Getting Started', question: 'How do I use the dashboard on a phone?', answer: 'Tap the menu button to open the sidebar and select a page. Tap the sidebar section headings to expand or collapse each group. On desktop, the sidebar toggle reduces the menu to icons and expands it again. In Settings on mobile, use the section selector to switch between tabs.' },
  { category: 'Getting Started', question: 'Where can I learn about or turn on more features?', answer: 'Choose Add Features in the sidebar to open the full capability catalog and read the descriptions. Switch on features you need and click Save Changes to update your business. Available features in the sidebar gives quick access to features.', link: '/dashboard/capabilities' },

  // Bookings & Orders
  { category: 'Bookings & Orders', question: 'How do bookings work?', answer: 'When a customer messages you on WhatsApp, the bot shows your services and available times. The customer selects a service, picks a time, and the booking is automatically confirmed. You\'ll see it in your Bookings dashboard.' },
  { category: 'Bookings & Orders', question: 'How do I group services into categories?', answer: 'Open Services and add or edit a service. In Category, select an existing category or enter a new category name (for example Hair, Lashes, Facials). Save the service and repeat for related services. Leave Category empty to keep a service uncategorized. If multiple groups have available services, customers choose a category first. Uncategorized services appear in Other services, including any services already in a category with that name. With no categories or just one populated group, the bot opens the service list directly.', link: '/dashboard/services' },
  { category: 'Bookings & Orders', question: 'How do customers browse long service lists?', answer: 'Customers tap More or Previous to view additional categories or services. They can type a category name or exact eligible service name, even from another category. If the same name matches a category and service, the bot asks which they want. Numbers select entries on the current page. Back to categories returns to the category list; Menu returns to the shop menu. Variable-price services show their starting price.', link: '/dashboard/services' },
  { category: 'Bookings & Orders', question: 'How do I handle cancellations?', answer: 'Go to Bookings → Find the booking → Click on it → Click "Cancel." The customer will be notified via WhatsApp. Customers can also type "cancel" in the WhatsApp chat to cancel their own bookings.' },
  { category: 'Bookings & Orders', question: 'Can customers reschedule?', answer: 'Yes! Customers can type "reschedule" in the WhatsApp chat to change their booking time. They\'ll see their upcoming bookings and can pick a new time slot.' },
  { category: 'Bookings & Orders', question: 'Are customers sent booking and reservation reminders?', answer: 'Waaiio schedules booking reminders using the business reminder settings (by default 24 hours and 2 hours before the appointment) and accommodation reservation reminders for the day before check-in. Delivery depends on available contact details, messaging permissions and delivery channels. These customer reminders are separate from your optional owner or team WhatsApp business alerts.' },
  { category: 'Bookings & Orders', question: 'How do orders work for shops/restaurants?', answer: 'The bot shows your product catalog. Customers add items to their cart, confirm the order, and receive a payment link. Once paid, you\'ll see the order in your Orders dashboard.' },
  { category: 'Bookings & Orders', question: 'How do customers select product variants?', answer: 'Add your size, color or other product options in Products. On WhatsApp, the customer selects the product and its available options. After the final variant is selected, they go directly to quantity and see the selected variant and price. They can then add more items or continue checkout.', link: '/dashboard/products' },
  { category: 'Bookings & Orders', question: 'How do I hide or reopen my online shop?', answer: 'Open Settings → Features and find Ordering. Turn Web shop page off and click Save Ordering Settings. The public waaiio.com/s/ shop and new web checkouts become unavailable. Turn the same switch back on and save to reopen the online shop if your business is eligible. WhatsApp ordering has its own capability setting.', link: '/dashboard/settings?tab=features' },
  { category: 'Bookings & Orders', question: 'How do customers use the online checkout?', answer: 'Customers open your shop link, add available products and quantities to the cart, and enter the requested contact or delivery details. When prompted, they enter the six-digit verification code sent to their WhatsApp number. They choose a payment option offered at checkout and follow the payment provider instructions. They can also select Order on WhatsApp to start in the WhatsApp bot. Use Orders to track paid orders and fulfillment.', link: '/dashboard/orders' },

  // Payments
  { category: 'Payments', question: 'How do I receive payments?', answer: 'Go to Payouts, accept the applicable terms and configure an available payment arrangement. With a connected provider split, the payment provider sends your merchant share through the connected account. With Waaiio-managed payments, Waaiio collects payments and makes administered settlements of eligible merchant balances. Track your balances and settlement history in Payouts.', link: '/dashboard/payouts' },
  { category: 'Payments', question: 'What are the fees?', answer: `Starter has no monthly fee and a Waaiio fee on each paid transaction. Pro and Premium have a monthly subscription. The current price and Waaiio fee for each plan in your country are shown in Settings → Plan & Upgrade and on the Pricing page. Category rates or a custom agreement may apply. Every new business gets a 14-day free trial of Pro and Premium features; the fee applies from day one. Payment gateway fees are paid by your business. Where direct-to-business bank transfer is available on Pro or Premium, the customer pays straight into your bank account and there is no Waaiio transaction fee or gateway fee. Check the Pricing page for details.${customerFeeWords ? ` ${CUSTOMER_FEE_HIDDEN_FEES_ADDITION}` : ''}`, link: '/pricing' },
  { category: 'Payments', question: 'When do I get paid?', answer: 'With connected-provider split payments, your provider settlement schedule and bank determine timing. With Waaiio-managed payments, track your payable balance and payout status. The merchant settlement is marked paid after the outbound transfer is sent and its completion is recorded by an authorized administrator.', link: '/dashboard/payouts' },
  { category: 'Payments', question: 'What payment methods do customers have?', answer: 'The options shown at checkout depend on your country, payment provider and business settings. Where offered, customers can pay by card, bank transfer or supported digital wallets. When paying by bank transfer, follow the displayed instructions and wait for payment confirmation.' },
  { category: 'Payments', question: 'Can a customer leave the promo-code step without losing their transaction?', answer: 'Yes. When prompted for a promo code in WhatsApp checkout, Back returns to the prior transaction step. Continue without moves the customer forward without a promo code while keeping their order, reservation or booking selections. A customer with a code can enter it as usual.' },

  // WhatsApp Bot
  { category: 'WhatsApp Bot', question: 'How do I customize my bot greeting?', answer: 'Go to WhatsApp Bot in the sidebar → Edit the greeting message and assistant name → Save. You can also set welcome buttons that appear when customers first message.' },
  { category: 'WhatsApp Bot', question: 'How do I reorder and rename options in the bot menu?', answer: 'Open WhatsApp Setup → Bot Menu Order. Drag options or use the Move up and Move down buttons, including across page boundaries. Use Previous and Next to view all pages. Standard options and published custom flows appear together in customer menu order. Edit a standard label here or rename and publish a custom flow in Custom flows. Changes to Bot Menu Order save automatically. Automatic entries are shown separately; unavailable entries cannot be reordered until available. Customers use More and Previous for longer WhatsApp menus.', link: '/dashboard/whatsapp' },
  { category: 'WhatsApp Bot', question: 'How do customers go back in a custom flow?', answer: 'While in a published custom flow, Back or Start over restarts the current flow. Main menu or typing menu returns to the business main menu. Cancel closes the flow. Event registration continues to use its registration-specific options. Follow the prompts shown in the chat.' },
  { category: 'WhatsApp Bot', question: 'How do I subscribe to my business WhatsApp alerts?', answer: 'When WhatsApp alerts are available for your business, choose your country and enter your personal WhatsApp number during signup or in Settings → Features → Notifications. Review the displayed per-alert price and agree, then select Turn on WhatsApp alerts. Open the confirmation link on that phone or select Show QR code and scan it. Tap Send in WhatsApp to confirm. You can copy the confirmation link and share it privately. A link or QR scan alone does not activate alerts. If it expires, generate a new link. Review status in Notifications and keep your messaging balance funded.', link: '/dashboard/settings?tab=features&section=notifications' },
  { category: 'WhatsApp Bot', question: 'How do I add or remove team notification recipients?', answer: 'Under Settings → Features → Notifications, find Keep your team notified. Add a recipient, select email or WhatsApp when available for your business, choose the relevant events, then review the displayed price if using WhatsApp. The recipient must confirm from their own inbox or by opening the WhatsApp confirmation link or QR code and tapping Send. Email is free and each confirmed WhatsApp recipient is charged per alert from your business messaging balance. You can disable or remove a recipient, or they can reply STOP to stop WhatsApp alerts.', link: '/dashboard/settings?tab=features&section=notifications' },
  { category: 'WhatsApp Bot', question: 'Can my bot speak multiple languages?', answer: 'Yes! The bot auto-detects the customer\'s language from their first message and responds accordingly. Supported languages: English, Nigerian Pidgin, Yoruba, Igbo, Hausa, Twi, and French.' },
  { category: 'WhatsApp Bot', question: 'What does the bot do when it doesn\'t understand?', answer: 'If the bot can\'t understand a message, it shows a menu of options the customer can choose from. For complex questions, it can escalate to live chat where you respond manually from the Chat dashboard.' },
  { category: 'WhatsApp Bot', question: 'Can I chat with customers directly?', answer: 'Yes! Go to Chat in the sidebar. You\'ll see all customer conversations. Click on a conversation to read messages and reply directly. The bot pauses while you\'re chatting.', link: '/dashboard/chat' },

  // Account & Billing
  { category: 'Account & Billing', question: 'How do I upgrade my plan?', answer: 'Go to Settings → Account tab → Click "Upgrade" next to the plan you want. You\'ll be redirected to complete payment. New capabilities are unlocked immediately.' },
  { category: 'Account & Billing', question: 'Can I downgrade or cancel?', answer: 'Yes. Go to Settings → Account tab → Click "Downgrade." You\'ll keep your data but lose access to higher-tier capabilities. There are no contracts — cancel anytime.' },
  ...ownNumberHelp(open).map(article => ({ category: 'Account & Billing', ...article })),
];

export default function HelpPage() {
  const articles = helpArticles(useOwnNumberOpen(), useCustomerFeePublicFrom() !== null);
  const categories = [...new Set(articles.map(a => a.category))];
  const [search, setSearch] = useState('');
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [selectedCategory, setSelectedCategory] = useState('');

  const filtered = articles.filter(a => {
    const matchesSearch = !search || a.question.toLowerCase().includes(search.toLowerCase()) || a.answer.toLowerCase().includes(search.toLowerCase());
    const matchesCategory = !selectedCategory || a.category === selectedCategory;
    return matchesSearch && matchesCategory;
  });

  const grouped = new Map<string, { article: HelpArticle; index: number }[]>();
  filtered.forEach((article, i) => {
    const list = grouped.get(article.category) || [];
    list.push({ article, index: i });
    grouped.set(article.category, list);
  });

  return (
    <div>
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Help Center</h1>
          <p className="mt-1 text-sm text-gray-500">Find answers to common questions</p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Link
            href={TOUR_RESTART_HREF}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-600"
          >
            Take the tour
          </Link>
          <Link
            href="/dashboard/support"
            className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-600 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300"
          >
            Contact Support
          </Link>
        </div>
      </div>

      {/* Search */}
      <div className="mt-6 flex gap-3">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search help articles..."
          className="flex-1 rounded-xl border border-gray-300 px-4 py-3 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand-100 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
        />
        <select
          value={selectedCategory}
          onChange={(e) => setSelectedCategory(e.target.value)}
          className="rounded-xl border border-gray-300 px-4 py-3 text-sm outline-none focus:border-brand dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
        >
          <option value="">All Categories</option>
          {categories.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      </div>

      {/* Articles */}
      <div className="mt-6 space-y-6">
        {Array.from(grouped.entries()).map(([cat, items]) => (
          <div key={cat}>
            <h2 className="text-sm font-bold uppercase tracking-wider text-gray-400 dark:text-gray-500">{cat}</h2>
            <div className="mt-2 divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white dark:divide-gray-700 dark:border-gray-700 dark:bg-gray-800">
              {items.map(({ article, index }) => (
                <div key={index}>
                  <button
                    onClick={() => setOpenIndex(openIndex === index ? null : index)}
                    className="flex w-full items-center justify-between px-5 py-4 text-left transition hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{article.question}</span>
                    <svg
                      className={`h-4 w-4 flex-shrink-0 text-gray-400 transition ${openIndex === index ? 'rotate-180' : ''}`}
                      fill="none" stroke="currentColor" viewBox="0 0 24 24"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                  {openIndex === index && (
                    <div className="border-t border-gray-100 bg-gray-50 px-5 py-4 dark:border-gray-700 dark:bg-gray-900">
                      <p className="text-sm leading-relaxed text-gray-600 dark:text-gray-300">{article.answer}</p>
                      {article.link && (
                        <Link href={article.link} className="mt-2 inline-block text-sm font-medium text-brand hover:underline">
                          Go to {article.link.replace('/dashboard/', '')} →
                        </Link>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
        {filtered.length === 0 && (
          <div className="rounded-xl border border-gray-200 bg-white py-12 text-center dark:border-gray-700 dark:bg-gray-800">
            <p className="text-gray-500">No articles found. Try a different search.</p>
            <Link href="/dashboard/support" className="mt-2 inline-block text-sm font-medium text-brand hover:underline">
              Contact support instead →
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
