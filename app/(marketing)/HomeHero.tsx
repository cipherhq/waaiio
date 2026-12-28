'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Event, Message, Thread } from '@/components/marketing/ChatSample';
import IconDrift from '@/components/marketing/IconDrift';
import type { SiteIconName } from '@/components/marketing/SiteIcon';
import { TRIAL_NOTE } from '@/components/marketing/TryWaaiio';
import look from '@/components/marketing/site.module.css';
import styles from './home.module.css';

const ICONS: SiteIconName[] = ['cart', 'rider', 'ticket', 'calendar', 'whatsapp', 'globe', 'scissors', 'heart', 'card', 'plate', 'qr', 'truck', 'receipt'];

/** How long an example stays up, and how long once someone starts trying the languages. */
const TURN_MS = 8500;
const LANGUAGE_MS = 30_000;

/** The languages that are switched on, in the bot's own words (lib/bot/flows/flow-localization.ts). */
const LANGUAGES = [
  { code: 'pcm', name: '🇳🇬 Naijá', english: 'Nigerian Pidgin', welcome: 'Welcome to Kemi’s Fabrics! 🛍️\n\nPick category to browse:', button: 'See Categories' },
  { code: 'yo', name: '🇳🇬 Yorùbá', english: '', welcome: 'Ẹ káàbọ̀ sí Kemi’s Fabrics! 🛍️\n\nYan ẹ̀ka kan láti wò:', button: 'Wo Àwọn Ẹ̀ka' },
  { code: 'ig', name: '🇳🇬 Igbo', english: '', welcome: 'Nnọọ na Kemi’s Fabrics! 🛍️\n\nHọrọ ụdị ị ga-elele:', button: 'Hụ Ụdị' },
  { code: 'ha', name: '🇳🇬 Hausa', english: '', welcome: 'Barka da zuwa Kemi’s Fabrics! 🛍️\n\nZaɓi rukuni don bincikawa:', button: 'Duba Rukunoni' },
  { code: 'en', name: '🇬🇧 English', english: '', welcome: 'Welcome to Kemi’s Fabrics! 🛍️\n\nChoose a category to browse:', button: 'View Categories' },
];

function LanguageExample({ onTry }: { onTry: () => void }) {
  const [code, setCode] = useState('yo');
  const [tapped, setTapped] = useState(false);
  const chosen = LANGUAGES.find((l) => l.code === code)!;
  return (
    <Thread>
      <Event>Kemi’s Fabrics. Tap a language to try it.</Event>
      <div data-solid="" role="group" aria-label="Choose Language" className={`${look.message} ${styles.languages}`}>
        {'🌐 Please choose your preferred language:'}
        <span className={look.time}>10:20 PM</span>
        {LANGUAGES.map((l) => (
          <button key={l.code} type="button" aria-pressed={l.code === code} onClick={() => { setCode(l.code); setTapped(true); onTry(); }}>
            <span>{l.name}</span>
            {l.english && <small>{l.english}</small>}
            <i aria-hidden="true" />
          </button>
        ))}
      </div>
      {/* A new key replays the bubble, so a tap looks like a message being sent and answered. */}
      <Message key={`me-${code}`} mine time="10:20 PM" className={tapped ? styles.sent : ''}>{chosen.name}</Message>
      <div aria-live="polite" className={styles.reply}>
        <div key={code} lang={code}>
          <Message time="10:21 PM" answers={[chosen.button]} className={tapped ? styles.answered : ''}>{chosen.welcome}</Message>
        </div>
      </div>
      <p className={look.small}>Pro adds two languages to English. Premium has all five. The free trial is English only.</p>
    </Thread>
  );
}

const EXAMPLES: { headline: React.ReactNode; chat: React.ReactNode }[] = [
  {
    headline: <>Your shop keeps <b>taking orders</b> on WhatsApp after you close.</>,
    chat: (
      <Thread>
        <Event>Amaka’s Kitchen, closed since 9:00 PM</Event>
        <Message mine time="9:46 PM">Hi, are you still open?</Message>
        <Message time="9:46 PM">We&apos;re currently outside business hours, but you can still browse, book, and order! 🕐</Message>
        <Event>Ngozi picks the food, adds an address and pays</Event>
        <Message time="9:49 PM">✅ <b>Order Confirmed!</b>{'\n🏢 Amaka’s Kitchen\n📋 Order WA-OR-7294\n💰 Amount: ₦8,400\n🔑 Ref: '}<b>WA-OR-7294</b>{'\nThank you for your payment! 🙏'}</Message>
        <p className={look.small}>Night orders work on every plan. Starter and Pro have a monthly limit. The “outside business hours” reply is on Pro, Premium and the free trial, once you switch it on.</p>
      </Thread>
    ),
  },
  {
    headline: <>Your salon keeps <b>taking bookings</b> on WhatsApp after you close.</>,
    chat: (
      <Thread>
        <Event>Tasha’s Salon, closed since 8:00 PM</Event>
        <Message time="10:12 PM">What would you like to book?</Message>
        <Message mine time="10:12 PM">Knotless braids</Message>
        <Event>Maya picks Saturday at 11:00 AM and pays the deposit</Event>
        <Message time="10:14 PM">✅ <b>Appointment Confirmed!</b>{'\n🏢 Tasha’s Salon\n📋 Knotless braids\n💰 Amount: $40\n🔑 Ref: '}<b>WA-BK-4706</b>{'\nThank you for your payment! 🙏\n\n💳 Remaining balance: '}<b>$140</b></Message>
        <p className={look.small}>Bookings work on every plan. Starter and Pro have a monthly limit.</p>
      </Thread>
    ),
  },
  {
    headline: <>Your event keeps <b>selling tickets</b> on WhatsApp while you sleep.</>,
    chat: (
      <Thread>
        <Event>Palmwine Social, 11:20 PM</Event>
        <Message time="11:20 PM">How many tickets? (max 10)</Message>
        <Message mine time="11:20 PM">2 tickets</Message>
        <Event>Ngozi pays, and her tickets arrive</Event>
        <Message time="11:23 PM">
          <Image src="/marketing/ticket-in-chat.webp" width={1280} height={467} sizes="420px" alt="A sample ticket for Rooftop Highlife Night" className={look.picture} />
          Your 2 tickets for Rooftop Highlife Night
        </Message>
        <p className={look.small}>Ticket sales work on every plan. Starter and Pro have a limit for each event.</p>
      </Thread>
    ),
  },
  {
    headline: <>Your restaurant keeps <b>taking table bookings</b> on WhatsApp after you close.</>,
    chat: (
      <Thread>
        <Event>Olaedo’s Grill, kitchen closed at 11:00 PM</Event>
        <Message time="11:32 PM"><b>Reserve a Table</b>{'\n\nWhere would you like to sit at Olaedo’s Grill?'}</Message>
        <Message mine time="11:32 PM">{'Garden table\n2-4 guests'}</Message>
        <Event>Tola picks Friday at 8:00 PM. The table is booked.</Event>
        <p className={look.small}>Table bookings work on every plan. Starter and Pro have a monthly limit.</p>
      </Thread>
    ),
  },
  {
    headline: <>Your church can <b>receive offerings</b> on WhatsApp any day.</>,
    chat: (
      <Thread>
        <Event>Harvest Hill Chapel, Tuesday night</Event>
        <Message time="9:05 PM">What would you like to give towards?</Message>
        <Message mine time="9:05 PM">Offering</Message>
        <Event>Grace types 10000 and pays</Event>
        <Message time="9:07 PM">✅ <b>Donation Confirmed!</b>{'\n🏢 Harvest Hill Chapel\n📋 Offering\n💰 Amount: ₦10,000\n🔑 Ref: '}<b>WA-PY-9362</b>{'\nThank you for your payment! 🙏'}</Message>
        <p className={look.small}>Giving works on every plan. Starter and Pro have a monthly limit.</p>
      </Thread>
    ),
  },
  {
    headline: <>Your riders get <b>delivery jobs</b> on WhatsApp when an order is ready.</>,
    chat: (
      <Thread>
        <Event>Tunde, a rider for Amaka’s Kitchen</Event>
        <Message time="8:40 PM" answers={['Accept', "Can't take it"]}>🛵 <b>New delivery job — Amaka’s Kitchen</b>{'\n\n📍 Pick up: Yaba\n🏠 Drop off: Surulere\n🛍️ Items: 3\n⏰ Ready now\nOrder: WA-OR-3629\n\nFirst rider to accept gets it.'}</Message>
        <Message mine time="8:41 PM">Accept</Message>
        <p className={look.small}>You add your own riders. On Pro, Premium and the free trial.</p>
      </Thread>
    ),
  },
  // The language example goes last. It is built below, because it has buttons that work.
  { headline: <>Your customers <b>choose their language</b> and shop on WhatsApp.</>, chat: null },
];

const LANGUAGE = 6;

const shuffled = (list: number[]) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/**
 * The top of the home page. A headline and the sample chat that goes with it, changing every few seconds.
 *
 * `start` is picked on the server for each visit, so the first headline is in the page before any script runs.
 * It holds still while someone points at it, tabs into it, presses Pause, looks away, or has motion turned off.
 */
export default function HomeHero({ start }: { start: number }) {
  const [at, setAt] = useState(start);
  const [turned, setTurned] = useState(false);
  const [motion, setMotion] = useState(false);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [watching, setWatching] = useState(true);
  const [tries, setTries] = useState(0);
  const section = useRef<HTMLElement>(null);
  const queue = useRef<number[]>([]);

  const next = useCallback(() => {
    if (!queue.current.length) queue.current = shuffled(EXAMPLES.map((_, i) => i).filter((i) => i !== at));
    setAt(queue.current.shift()!);
    setTurned(true);
    setTries(0);
  }, [at]);

  useEffect(() => {
    setMotion(!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    let onScreen = true;
    const update = () => setWatching(onScreen && !document.hidden);
    const sight = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; update(); });
    sight?.observe(section.current!);
    document.addEventListener('visibilitychange', update);
    return () => {
      sight?.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  useEffect(() => {
    if (!motion || paused || held || !watching) return;
    const timer = setTimeout(next, tries ? LANGUAGE_MS : TURN_MS);
    return () => clearTimeout(timer);
  }, [motion, paused, held, watching, tries, next]);

  // Pause stops everything that moves on the page, including the icons in the sections below.
  useEffect(() => {
    document.documentElement.toggleAttribute('data-still', paused);
    return () => document.documentElement.removeAttribute('data-still');
  }, [paused]);

  return (
    <section ref={section} className={`${look.night} ${look.opening} ${styles.hero}`}>
      <IconDrift icons={ICONS} />
      <div className={`${look.wrap} ${look.over} ${styles.columns} ${styles.heroColumns}`}>
        <div>
          <div className={`${look.display} ${styles.stack}`}>
            <h1 key={at} className={turned ? styles.arriving : ''}>{EXAMPLES[at].headline}</h1>
            {/* Unseen copies of the others keep the space the longest one needs, so the page never jumps. */}
            {EXAMPLES.map((e, i) => i !== at && <span key={i} aria-hidden="true" data-nosnippet="" className={styles.unseen}>{e.headline}</span>)}
          </div>
          <p className={look.lead}>Waaiio answers your customers on WhatsApp. They book, order, buy tickets or give in the chat and pay with a link. You see it all on one dashboard.</p>
          <div className={look.buttons}>
            <Link href="/get-started" data-solid="" className={look.button}>Get started free<span aria-hidden="true">→</span></Link>
            <a href="#try" className={`${look.button} ${look.outline}`}>See it in action</a>
          </div>
          <p className={look.small}>{TRIAL_NOTE}</p>
        </div>
        <div
          data-testid="hero-example"
          onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHeld(true); }}
          onPointerLeave={() => setHeld(false)}
          onFocus={(e) => { if (e.target.matches(':focus-visible')) setHeld(true); }}
          onBlur={() => setHeld(false)}
        >
          <div className={styles.stack}>
            {EXAMPLES.map((e, i) => (
              <div key={i} aria-hidden={i !== at} className={`${styles.example} ${i === at ? '' : styles.unseen}`}>
                {i === LANGUAGE ? <LanguageExample onTry={() => setTries((n) => n + 1)} /> : e.chat}
              </div>
            ))}
          </div>
          <div className={styles.controls}>
            {motion && <button type="button" onClick={() => setPaused(!paused)}>{paused ? 'Play' : 'Pause'}</button>}
            <button type="button" aria-label="Next example" onClick={next}>Next<span aria-hidden="true">›</span></button>
          </div>
        </div>
      </div>
      <div aria-hidden="true" className={styles.horizon} />
    </section>
  );
}
