'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Image from 'next/image';
import { botWords } from './ChatSample';
import type { Bubble, Choice, Practice, PracticeId, Vars } from './practice-chats';
import styles from './PracticeChat.module.css';

/**
 * A chat to try, drawn like WhatsApp on a phone, beside what the shop's owner sees (agreed by the Owner 2026-12-25).
 * Nothing leaves the page: no message, booking or payment is made. The words come from practice-chats.ts.
 *
 * It always waits for the visitor. Every button answers, and typing works for the choices on screen.
 */

type Entry =
  | { from: 'bot'; bubble: Bubble; vars: Vars; time?: string; picked?: string }
  | { from: 'me'; words: string; note?: string; answers?: { bubble: Bubble; vars: Vars }; time: string }
  | { from: 'practice'; words: string };

/** `ready` is false while the bot is "typing". */
interface Run { log: Entry[]; vars: Vars; done: number; ready: boolean }

const SHORTER = 'That button works in the real chat. This practice chat is shorter, so pick another one to carry on.';
const BACK = 'Going back works in the real chat. Here, use “Start again” above the chat.';
const UNKNOWN = 'This practice chat only knows the choices in the last message. Tap one to carry on.';

const fill = (text: string, vars: Vars) => text.replace(/\{(\w+)\}/g, (blank, name) => vars[name] ?? blank);
const clock = () => new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const still = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
/** For matching what someone types: any case, and either kind of apostrophe. */
const simple = (words: string) => words.toLowerCase().replace(/’/g, "'");
const choicesOf = (bubble: Bubble) => bubble.buttons ?? bubble.list?.rows ?? [];

/** Tomorrow on the visitor's clock, written the way the bot writes it for a US shop. */
function tomorrow(): Vars {
  const day = new Date();
  day.setDate(day.getDate() + 1);
  const write = (options: Intl.DateTimeFormatOptions) => day.toLocaleDateString('en-US', options);
  return {
    tomorrowDay: write({ weekday: 'short' }),
    tomorrow: write({ weekday: 'long', day: 'numeric', month: 'short' }),
    tomorrowInFull: write({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
  };
}

const opening = (chat: Practice): Run => ({ log: chat.steps.start.map((bubble) => ({ from: 'bot', bubble, vars: {} })), vars: {}, done: 0, ready: true });

export default function PracticeChat({ chats, start }: { chats: Record<PracticeId, Practice>; start: PracticeId }) {
  const [id, setId] = useState(start);
  const [run, setRun] = useState(() => opening(chats[start]));
  const [openedAt, setOpenedAt] = useState('');
  const [typed, setTyped] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const [marked, setMarked] = useState<Choice>();
  const hint = useId();
  const log = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const tickets = useRef<HTMLDialogElement>(null);
  const timers = useRef<number[]>([]);

  const chat = chats[id];
  const lastBot = run.log.map((e) => e.from).lastIndexOf('bot');
  const last = run.log[lastBot] as Extract<Entry, { from: 'bot' }>;
  const choices = choicesOf(last.bubble);
  const carriesOn = !!last.bubble.ask || !!last.bubble.skip || choices.some((c) => c.to && c.to !== 'start');
  const count = Number(run.vars.count);
  const hasTickets = run.log.some((e) => e.from === 'bot' && e.bubble.tickets);

  const stop = () => { timers.current.forEach(clearTimeout); timers.current = []; };
  useEffect(() => { setOpenedAt(clock()); return stop; }, []);

  // Keep the newest message in view, and give the keyboard the next choice if it was left waiting on the chat.
  useEffect(() => {
    if (run.log.length <= chat.steps.start.length && run.ready) return;
    log.current?.scrollTo?.({ top: log.current.scrollHeight, behavior: still() ? 'auto' : 'smooth' });
    if (run.ready && document.activeElement === log.current) log.current?.querySelector<HTMLElement>('button[data-next]')?.focus({ preventScroll: true });
  }, [run, chat]);

  useEffect(() => { if (listOpen) sheet.current?.querySelector<HTMLElement>('[role="radio"]')?.focus({ preventScroll: true }); }, [listOpen]);

  function begin(next: PracticeId) {
    stop();
    setId(next);
    setRun(opening(chats[next]));
    setOpenedAt(clock());
    setListOpen(false);
    log.current?.scrollTo?.({ top: 0 });
  }

  /** The customer's message, then the bot's answer. `wrote` is their own words, kept exactly as typed. */
  function play(to: string, { set, wrote, done, said }: { set?: Vars; wrote?: Vars; done?: number; said?: Entry }) {
    if (to === 'start') return begin(id);
    // A button that was just pressed is about to be switched off, so the keyboard waits on the chat itself.
    if (log.current?.parentElement?.querySelector('button:focus')) log.current.focus({ preventScroll: true });
    setListOpen(false);
    const known = { ...tomorrow(), ...run.vars };
    const vars = to === 'cancelled' ? {} : { ...run.vars, ...wrote, ...Object.fromEntries(Object.entries(set ?? {}).map(([name, value]) => [name, fill(value, known)])) };
    const picked = said?.from === 'me' && said.answers ? said.words : undefined;
    const before = run.log.map((e, i) => (i === lastBot && picked && e.from === 'bot' ? { ...e, picked } : e)).filter((e) => e.from !== 'practice');
    setRun({ log: said ? [...before, said] : before, vars, done: to === 'cancelled' ? 0 : done ?? run.done, ready: false });
    const answer = chat.steps[to];
    answer.forEach((bubble, i) => {
      timers.current.push(window.setTimeout(() => setRun((r) => ({
        ...r, log: [...r.log, { from: 'bot', bubble, vars: { ...tomorrow(), ...vars }, time: clock() }], ready: i === answer.length - 1,
      })), still() ? 0 : 700 + i * 450));
    });
  }

  /** Something this practice chat says for itself, under the message it is about. It never piles up. */
  const explain = (words: string, said: Entry[] = []) =>
    setRun((r) => ({ ...r, log: [...r.log.filter((e) => e.from !== 'practice'), ...said, { from: 'practice', words }] }));

  function choose(choice: Choice) {
    if (!choice.to) return explain(choice.tip ?? SHORTER);
    const words = fill(choice.label, last.vars);
    const note = choice.note && fill(choice.note, last.vars);
    play(choice.to, { ...choice, said: { from: 'me', words, note, answers: last, time: clock() } });
  }

  function send(e: React.FormEvent) {
    e.preventDefault();
    const words = typed.trim();
    if (!words || !run.ready) return;
    setTyped('');
    write(words);
  }

  /** What the customer typed: their answer to a question, or one of the choices on screen. */
  function write(words: string) {
    const said: Entry = { from: 'me', words, time: clock() };
    const plain = simple(words);
    if (/^(hi|hello|menu)$/.test(plain)) return begin(id);
    // Typing "cancel" does not undo a payment, so once there is a receipt or a ticket it is just another unknown word.
    const paid = run.log.some((e) => e.from === 'bot' && (e.bubble.receipt || e.bubble.tickets));
    if (/^(cancel|exit)$/.test(plain) && !paid) return play('cancelled', { said });
    if (plain === 'back') return explain(BACK, [said]);
    const { ask } = last.bubble;
    if (ask) return play(ask.to, { wrote: { [ask.name]: words }, said });
    const labels = choices.map((c) => simple(fill(c.label, last.vars)));
    const found = [labels.indexOf(plain), labels.findIndex((l) => l.startsWith(plain)), labels.findIndex((l) => plain.length > 2 && l.includes(plain))].find((i) => i >= 0);
    const choice = found === undefined ? undefined : choices[found];
    if (choice?.to) return play(choice.to, { ...choice, said });
    explain(choice ? choice.tip ?? SHORTER : UNKNOWN, [said]);
  }

  function keepKeyboardInList(e: React.KeyboardEvent) {
    if (e.key === 'Escape') return closeList();
    const rows = [...sheet.current!.querySelectorAll<HTMLElement>('[role="radio"]')];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const move = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (move && at >= 0) {
      e.preventDefault();
      const next = (at + move + rows.length) % rows.length;
      setMarked(last.bubble.list!.rows[next]);
      return rows[next].focus();
    }
    if (e.key !== 'Tab') return;
    const all = [...sheet.current!.querySelectorAll<HTMLElement>('button:enabled:not([tabindex="-1"])')];
    const edge = e.shiftKey ? all[0] : all[all.length - 1];
    if (document.activeElement !== edge) return;
    e.preventDefault();
    all[e.shiftKey ? all.length - 1 : 0].focus();
  }
  function closeList() {
    setListOpen(false);
    log.current?.querySelector<HTMLElement>('button[data-next]')?.focus({ preventScroll: true });
  }
  function sendMarked() {
    closeList();
    choose(marked!);
  }

  const openTickets = () => tickets.current?.showModal();
  const ticket = (n: number, sizes: string) => (
    <Image key={n} src={`/marketing/sample-ticket-${n}of${count}.webp`} width={1280} height={467} sizes={sizes}
      alt={`Sample ticket ${n} of ${count}: Rooftop Highlife Night, Saturday 15 May, 7:00 PM, The Terrace, Lagos. Ngozi Bello, code SAMPLE-0${n}`} />
  );

  return (
    <div>
      <div role="group" aria-label="Pick an example" className={styles.tabs}>
        {(Object.keys(chats) as PracticeId[]).map((k) => (
          <button key={k} type="button" data-solid="" aria-pressed={k === id} onClick={() => begin(k)}>{chats[k].tab}</button>
        ))}
      </div>

      <div className={styles.sides}>
        <div data-clear="">
          <div className={styles.above}>
            <p>You’re the customer</p>
            <button type="button" className={styles.again} onClick={() => begin(id)}>Start again</button>
          </div>
          {/* ph-no-capture: analytics must never record what a visitor types here. */}
          <div data-solid="" className={`ph-no-capture ${styles.phone}`}>
            <div className={styles.screen}>
              <div className={styles.top}>
                <span className={styles.round}><Icon name="back" /></span>
                <span className={styles.who}><span aria-hidden="true">W</span><b>Waaiio</b></span>
              </div>

              <div ref={log} role="log" aria-label="Practice chat" tabIndex={0} className={styles.log}>
                <span className={styles.today}>Today</span>
                {run.log.map((e, i) => {
                  if (e.from === 'practice') return <p key={i} className={styles.practice}>{e.words}</p>;
                  if (e.from === 'me') return (
                    <div key={i} className={`${styles.bubble} ${styles.mine}`}>
                      {e.answers && <Quote {...e.answers} />}
                      <span>{e.words}{e.note && `\n${e.note}`}</span>
                      <time>{e.time} <Icon name="read" /></time>
                    </div>
                  );
                  const { bubble, vars, picked } = e;
                  const off = i !== lastBot || !run.ready;
                  return (
                    <div key={i} className={styles.bubble}>
                      {bubble.tickets && (
                        <button type="button" className={styles.ticket} aria-label={`Open your ${count > 1 ? `${count} tickets` : 'ticket'} full size`} onClick={openTickets}>{ticket(1, '340px')}</button>
                      )}
                      {(bubble.receipt || bubble.tickets) && (
                        <span className={styles.file}><i>PDF</i><span><b>{bubble.receipt ?? bubble.tickets}</b><small>{bubble.receipt ? '39 KB' : `${count} page${count > 1 ? 's' : ''}`} • pdf</small></span></span>
                      )}
                      {bubble.head && <b className={styles.head}>{fill(bubble.head, vars)}</b>}
                      {bubble.body && <span>{botWords(fill(bubble.body, vars))}</span>}
                      {bubble.foot && <small className={styles.foot}>{bubble.foot}</small>}
                      <time>{e.time ?? openedAt}</time>
                      {bubble.list && (
                        <button type="button" data-next={off ? undefined : ''} disabled={off} aria-haspopup="dialog" className={`${styles.answer} ${picked ? styles.picked : ''}`} onClick={() => { setMarked(undefined); setListOpen(true); }}><Icon name="list" />{bubble.list.button}</button>
                      )}
                      {bubble.buttons?.map((c) => {
                        const label = fill(c.label, vars);
                        return <button key={c.label} type="button" data-next={off ? undefined : ''} disabled={off} className={`${styles.answer} ${picked === label ? styles.picked : ''}`} onClick={() => choose(c)}><Icon name="reply" />{label}</button>;
                      })}
                    </div>
                  );
                })}
                {!run.ready && <div aria-hidden="true" className={styles.typing}><i /><i /><i /></div>}
                {run.ready && (
                  <>
                    {last.bubble.ask && <button type="button" data-next="" className={styles.skip} onClick={() => write(last.bubble.ask!.example)}>Type it for me: {last.bubble.ask.example}</button>}
                    {hasTickets && <button type="button" className={styles.skip} onClick={openTickets}>See your {count > 1 ? 'tickets' : 'ticket'} full size</button>}
                    {last.bubble.skip && <button type="button" data-next="" className={styles.skip} onClick={() => play(last.bubble.skip!.to!, last.bubble.skip!)}>{last.bubble.skip.label}</button>}
                    {!carriesOn && <button type="button" data-next="" className={styles.skip} onClick={() => begin(id)}>Start this one again</button>}
                  </>
                )}
              </div>

              {/* As in WhatsApp's own list: its title is the button's words, a tap only ticks a row, and Send is what answers (asked for by the Owner 2026-12-27). */}
              {listOpen && last.bubble.list && (
                <>
                  <div className={styles.shade} onClick={closeList} />
                  <div ref={sheet} role="dialog" aria-modal="true" aria-label={last.bubble.list.button} aria-describedby={hint} className={styles.sheet} onKeyDown={keepKeyboardInList}>
                    <div className={styles.sheetTop}><button type="button" aria-label="Close" onClick={closeList}>×</button><b>{last.bubble.list.button}</b></div>
                    <div role="radiogroup" aria-label={last.bubble.list.button} className={styles.rows}>
                      {last.bubble.list.rows.map((c, i) => (
                        <button key={c.label} type="button" role="radio" aria-checked={c === marked} tabIndex={(marked ? c === marked : i === 0) ? 0 : -1} className={styles.row} onClick={() => setMarked(c)}>
                          <span><b>{fill(c.label, last.vars)}</b>{c.note && <small>{fill(c.note, last.vars)}</small>}</span><Icon name="check" />
                        </button>
                      ))}
                    </div>
                    <div className={styles.sheetEnd}>
                      {!marked && <p id={hint}>Tap an item to select it</p>}
                      <button type="button" disabled={!marked} aria-label={marked && `Send ${fill(marked.label, last.vars)}`} onClick={sendMarked}>Send</button>
                    </div>
                  </div>
                </>
              )}

              <form className={styles.type} onSubmit={send}>
                <span className={styles.round}><Icon name="plus" /></span>
                <input aria-label="Type a message" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={run.ready && last.bubble.ask ? 'Type here' : ''} />
                <span className={`${styles.round} ${styles.camera}`}><Icon name="camera" /></span>
                <button type="submit" aria-label="Send"><Icon name="send" /></button>
              </form>
            </div>
          </div>
        </div>

        <div data-clear="">
          <div className={styles.above}><p>Meanwhile, at the shop</p></div>
          <div data-solid="" className={styles.shop}>
            <div className={styles.shopTop}><h3>{chat.shop}</h3><span>What the owner sees</span></div>
            <ul aria-live="polite">
              {chat.progress.map(([title, words], i) => {
                const text = fill(words, run.vars);
                const waiting = i > run.done || /\{\w+\}/.test(text);
                return <li key={title} className={i < run.done ? styles.finished : waiting ? '' : styles.now}><b>{title}</b><p>{waiting ? 'Waiting' : text}</p></li>;
              })}
            </ul>
          </div>
        </div>
      </div>

      <p className={styles.fine}>This is a practice chat with made-up businesses. Nothing is sent, booked or charged. Sending orders to your own riders needs Pro or Premium, and choosing a staff member needs Premium. The free trial has both.</p>

      {hasTickets && (
        <dialog ref={tickets} aria-label="Your tickets" className={styles.tickets} onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
          <div className={styles.ticketsTop}><b>{count > 1 ? `Your ${count} tickets` : 'Your ticket'}</b><button type="button" onClick={() => tickets.current?.close()}>Close</button></div>
          <p>Swipe sideways to see the whole ticket.</p>
          <div role="group" aria-label="Tickets" tabIndex={0}>{Array.from({ length: count }, (_, i) => ticket(i + 1, '(max-width: 700px) 780px, 1036px'))}</div>
        </dialog>
      )}
    </div>
  );
}

/** The start of the message a tap answers, as WhatsApp shows above the reply. */
function Quote({ bubble, vars }: { bubble: Bubble; vars: Vars }) {
  return (
    <span className={styles.quote}>
      <b>Waaiio</b>
      {bubble.head && <b>{fill(bubble.head, vars)}</b>}
      {bubble.body && <span>{botWords(fill(bubble.body, vars).split('\n').slice(0, bubble.head ? 2 : 3).join('\n'))}</span>}
    </span>
  );
}

const ICONS = {
  back: ['12 20', <path key="a" d="M10 2L2 10l8 8" strokeWidth="2.6" />],
  plus: ['20 20', <path key="a" d="M10 1v18M1 10h18" strokeWidth="2" />],
  camera: ['23 20', <path key="a" d="M2 5h5l2-3h5l2 3h5v13H2z" strokeWidth="1.8" />, <circle key="b" cx="11.5" cy="11" r="3.8" strokeWidth="1.8" />],
  send: ['20 20', <path key="a" d="M2 2l17 8-17 8 3-8z" fill="currentColor" stroke="none" />],
  reply: ['18 15', <path key="a" d="M7 1L1 6.5 7 12V8.5c5 0 8 1.5 10 5C16.5 8 13 4.5 7 4.5z" strokeWidth="1.4" />],
  list: ['18 14', <path key="a" d="M5 2h12M5 7h12M5 12h12M1 2h.1M1 7h.1M1 12h.1" strokeWidth="1.8" />],
  check: ['18 14', <path key="a" d="M1.5 7.5L6.5 12.5 16.5 1.5" strokeWidth="2.4" />],
  read: ['17 10', <path key="a" d="M1 5.5l3 3L11 1M7 7.5l1 1L15 1" strokeWidth="1.3" />],
} as const;

function Icon({ name }: { name: keyof typeof ICONS }) {
  const [size, ...shapes] = ICONS[name];
  const [width, height] = size.split(' ');
  return <svg width={width} height={height} viewBox={`0 0 ${size}`} aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">{shapes}</svg>;
}
