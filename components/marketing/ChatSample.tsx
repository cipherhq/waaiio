import styles from './site.module.css';

/** A few WhatsApp messages with made-up people, in the bot's own words. The answers shown on them are pictures, not buttons. */
export function Thread({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`${styles.thread} ${className}`}>{children}</div>;
}

/** The bot's own text as WhatsApp shows it: *bold* and _italic_. [Words] in square brackets are drawn as a link that goes nowhere. */
export function botWords(text: string): React.ReactNode[] {
  return text.split(/(\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\])/).map((part, i) => {
    if (i % 2 === 0) return part;
    const Mark = part[0] === '*' ? 'b' : part[0] === '_' ? 'i' : 'u';
    return <Mark key={i}>{botWords(part.slice(1, -1))}</Mark>;
  });
}

/** What happened between two messages, or whose phone this is. */
export function Event({ children }: { children: React.ReactNode }) {
  return <span data-solid="" className={styles.event}>{children}</span>;
}

export function Message({ children, time, mine = false, answers = [], className = '' }: {
  children: React.ReactNode;
  time: string;
  /** Written by the person holding the phone, so it sits on the right in green. */
  mine?: boolean;
  answers?: string[];
  className?: string;
}) {
  return (
    <div data-solid="" className={`${styles.message} ${mine ? styles.mine : ''} ${className}`}>
      {children}
      <span className={styles.time}>{time}</span>
      {answers.map((a) => <span key={a} className={styles.answer}>{a}</span>)}
    </div>
  );
}
