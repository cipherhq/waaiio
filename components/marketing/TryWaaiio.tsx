import Link from 'next/link';
import { TRIAL_DAYS } from '@/lib/constants';
import styles from './site.module.css';

/** The two sentences that go under every "Start free" button. */
export const TRIAL_NOTE = `No card needed. Your first ${TRIAL_DAYS} days include most features of our paid plans, Pro and Premium. Our fee on payments depends on your plan and also applies during the trial.`;

/** The last section of a page. `children` is for the home page's background icons. */
export default function TryWaaiio({ children }: { children?: React.ReactNode }) {
  return (
    <section className={`${styles.night} ${styles.closing}`}>
      {children}
      <div className={`${styles.wrap} ${styles.over}`}>
        <h2 className={styles.title}>Try Waaiio with your own business.</h2>
        <div>
          <Link href="/get-started" data-solid="" className={styles.button}>Start free<span aria-hidden="true">→</span></Link>
          <p className={styles.small}>{TRIAL_NOTE}</p>
        </div>
      </div>
    </section>
  );
}
