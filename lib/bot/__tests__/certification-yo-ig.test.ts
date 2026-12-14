/**
 * Yoruba (yo), Igbo (ig) and Hausa (ha) certification.
 * yo/ig: Owner decision 2026-11-18 ("Fix, test, then turn on").
 * ha: activated 2026-12-13 from the native-reviewed 2026-12-08 corpus (Owner: "make
 *     English, Pidgin, Yoruba, Igbo and Hausa active"). Held to the identical bar below.
 *
 * Certified means the deterministic phrase book is served as written, so the
 * bar here is the same as the corpus governance tests plus:
 * - every key has its own yo/ig wording (no English left in the phrase book),
 * - every button / list title fits WhatsApp limits, counted as the app slices
 *   titles (UTF-16 `.length` of the NFC string, so tone marks count),
 * - every menu label fits a button (a menu of 3 or fewer options uses buttons),
 * - hints that say "tap" quote the button the customer actually sees,
 * - no yo/ig item is left open in OWNER_REVIEW_ITEMS,
 * - each customer journey renders in yo/ig through the runtime resolver.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  getFlowCopy,
  fillFlowCopy,
  isPhraseBookText,
  ALL_FLOW_COPY_KEYS,
  BUTTON_TITLE_KEYS,
  LIST_TITLE_KEYS,
  PLACEHOLDER_SCHEMA,
  OWNER_REVIEW_ITEMS,
  _FLOW_COPY_FOR_TESTS as COPY,
} from '../flows/flow-localization';
import { CERTIFIED_LANGUAGES, CERTIFIED_LANGUAGE_OPTIONS } from '@/lib/bot/languages';
import { getEffectiveLanguages, detectLanguageDeterministic } from '@/lib/bot/language-policy';
import { resolveEffectiveResponseLanguage } from '@/lib/bot/language-preference';
import { getCapabilityLabel } from '@/lib/capabilities/labels';
import { formatBankTransferBlock, getBankOnlyButtons, getDualOptionButtons } from '../flows/shared/bank-transfer';
import { matchBookForAnswer } from '../flows/shared/book-for-answer';
import { schedulingFlow } from '../flows/scheduling.flow';

const LANGS = ['yo', 'ig', 'ha'] as const;

/**
 * Keys whose wording is legitimately the same as English in a language
 * (no translatable words). Kept explicit so a new English leftover fails.
 */
const SAME_AS_ENGLISH_ALLOWED: Record<(typeof LANGS)[number], readonly string[]> = {
  yo: [],
  ig: [],
  // Hausa keeps these universal/loanword labels as written (native reviewers' choice,
  // 2026-12-08 corpus): "Menu", "Ref:" (x2) and "RSVP:".
  ha: ['menu.title', 'docs.lbl_ref', 'confirm.lbl_ref', 'rsvp.rsvp_label'],
};

/**
 * Owner 2026-12-14 ("Build it; I'll fix the labels"): these Hausa button labels came
 * OVER the WhatsApp 20-char button limit in the native-reviewed 2026-12-08 corpus and
 * are kept AS WRITTEN for the Owner / a native speaker to shorten — we do NOT invent
 * replacements. THIS PR MUST NOT MERGE until compliant wording is supplied.
 *   payment.paid_online_btn   "Na Biya ta Yanar Gizo"         (21)
 *   savedcard.use_different   "Yi amfani da wani katin daban" (29)
 *   cap.appointment.car_wash  "Yi Ajiyar Wankin Mota"         (21)
 * They are carved out of the length checks below ONLY for ha. The dedicated "pending"
 * test asserts each is STILL over the limit, so the day a compliant value lands that
 * test fails and forces this carve-out to be removed. Nothing is masked: any OTHER
 * over-limit ha button still fails the main button/cap-label checks.
 */
const PENDING_OWNER_HA_OVERLIMIT = ['payment.paid_online_btn', 'savedcard.use_different', 'cap.appointment.car_wash'];

/** Keys rendered by each customer journey named in the certification brief. */
const JOURNEYS: Record<string, readonly string[]> = {
  menu: ['menu.title', 'menu.what_to_do', 'nav.footer', 'nav.back', 'nav.back_to_menu', 'nav.more_options', 'greeting.welcome_default', 'greeting.cancel_hint', 'greeting.welcome_back_named', 'cap.scheduling', 'cap.appointment', 'cap.ordering', 'cap.payment', 'cap.ticketing', 'cap.table_reservation', 'cap.my_account'],
  booking: ['booking.select_date', 'booking.type_date_hint', 'booking.later_dates', 'booking.earlier_dates', 'booking.select_time', 'booking.confirm_question', 'booking.confirm_btn', 'booking.collect_name', 'booking.cancelled', 'post.book_again', 'post.my_bookings'],
  ordering: ['ordering.welcome', 'ordering.welcome_categories', 'ordering.browse', 'ordering.choose_option', 'ordering.cart_info', 'ordering.total_label', 'ordering.checkout', 'ordering.confirm_order', 'ordering.edit_body', 'ordering.edit_change_name', 'ordering.delivery', 'ordering.pickup', 'ordering.pay_online_option', 'ordering.bank_transfer_option', 'ordering.pay_here', 'ordering.auto_confirm', 'ordering.after_paying', 'ordering.order_received', 'ordering.order_confirmed', 'ordering.order_cancelled', 'post.order_again'],
  payment: ['payment.options_title', 'payment.pay_online', 'payment.bank_transfer_title', 'payment.bank_label', 'payment.account_label', 'payment.name_label', 'payment.amount_label', 'payment.ref_label', 'payment.ref_warning', 'payment.transfer_hint', 'payment.ive_paid', 'payment.ive_paid_online', 'payment.paid_online_btn', 'payment.ive_sent_transfer', 'payment.ive_paid_hint', 'payment.received_processing', 'payment.verifying', 'payment.not_received', 'payment.get_new_link', 'payment.cancelled', 'savedcard.pay_with_saved', 'savedcard.pay_with_last4', 'savedcard.use_different'],
  tickets: ['ticketing.view_events', 'ticketing.events_title', 'ticketing.types_title', 'ticketing.one_ticket', 'ticketing.two_tickets', 'post.buy_more_tickets', 'post.my_tickets', 'notification.ticket_pdf_caption'],
  account: ['account.title', 'account.body', 'account.my_bookings', 'account.my_orders', 'account.bookings_title', 'account.no_bookings', 'nav.back_to_account', 'updates.account_title', 'updates.confirm', 'updates.confirm_yes', 'updates.confirm_no', 'savedcard.btn_main_menu', 'savedcard.btn_done', 'docs.continue_hint'],
  cancel: ['nav.cancel', 'nav.cancelled', 'cancelHint', 'payment.cancel_booking', 'ordering.cancel_order', 'recurring.yes_cancel', 'recurring.keep_it', 'recurring.cancel_hint', 'recurring.cancelled_ok'],
};

const sampleValues = (key: string): Record<string, string> =>
  Object.fromEntries((PLACEHOLDER_SCHEMA.get(key) ?? []).map(p => [p, `<${p}>`]));

describe('en/pcm/yo/ig/ha are certified; tw/fr/es are not', () => {
  it('certifies exactly en, pcm, yo, ig and ha', () => {
    expect(CERTIFIED_LANGUAGES).toEqual(['en', 'pcm', 'yo', 'ig', 'ha']);
    for (const lang of ['tw', 'fr', 'es']) expect(CERTIFIED_LANGUAGES).not.toContain(lang);
  });

  it('merchants can select Yorùbá, Igbo and Hausa', () => {
    const names = CERTIFIED_LANGUAGE_OPTIONS.map(l => l.nativeName);
    expect(names).toContain('Yorùbá');
    expect(names).toContain('Igbo');
    expect(names).toContain('Hausa');
  });

  it('Business tier entitles yo, ig and ha; Growth can configure them', () => {
    expect(getEffectiveLanguages('business', []).allowedLanguages).toEqual(expect.arrayContaining(['yo', 'ig', 'ha']));
    expect(getEffectiveLanguages('growth', ['en', 'yo', 'ha']).allowedLanguages).toEqual(expect.arrayContaining(['yo', 'ha']));
  });
});

for (const lang of LANGS) {
  describe(`${lang}: phrase book complete`, () => {
    it('has its own wording for every key (no English left)', () => {
      const leftovers = ALL_FLOW_COPY_KEYS.filter(
        k => COPY[lang][k] === COPY.en[k] && !SAME_AS_ENGLISH_ALLOWED[lang].includes(k),
      );
      expect(leftovers).toEqual([]);
    });

    it('has every English key', () => {
      expect(ALL_FLOW_COPY_KEYS.filter(k => !COPY[lang][k])).toEqual([]);
    });

    it('is stored NFC-normalised', () => {
      const notNfc = Object.entries(COPY[lang]).filter(([, v]) => v !== v.normalize('NFC')).map(([k]) => k);
      expect(notNfc).toEqual([]);
    });

    it('keeps every placeholder used in English', () => {
      const broken: string[] = [];
      for (const k of ALL_FLOW_COPY_KEYS) {
        for (const ph of COPY.en[k].match(/\{\w+\}/g) ?? []) {
          if (!COPY[lang][k].includes(ph)) broken.push(`${k} ${ph}`);
        }
      }
      expect(broken).toEqual([]);
    });

    it('keeps STOP/START and the typed words *updates* / *directory* in English', () => {
      for (const k of ALL_FLOW_COPY_KEYS.filter(key => key.startsWith('updates.'))) {
        for (const word of ['STOP', 'START', '*updates*', '*directory*', 'Waaiio', '{businessName}']) {
          if (COPY.en[k].includes(word)) expect(COPY[lang][k], `${lang}.${k} ${word}`).toContain(word);
        }
      }
    });
  });

  describe(`${lang}: WhatsApp limits (UTF-16 length of NFC text)`, () => {
    const fits = (keys: readonly string[], max: number) =>
      keys.filter(k => !(lang === 'ha' && PENDING_OWNER_HA_OVERLIMIT.includes(k)))
        .filter(k => COPY[lang][k] && COPY[lang][k].normalize('NFC').length > max)
        .map(k => `${k} = "${COPY[lang][k]}" (${COPY[lang][k].length})`);

    it('button titles are 20 or fewer', () => expect(fits(BUTTON_TITLE_KEYS, 20)).toEqual([]));
    it('list titles are 24 or fewer', () => expect(fits(LIST_TITLE_KEYS, 24)).toEqual([]));
    it('menu labels (cap.*) fit a button: 20 or fewer', () => {
      expect(fits(ALL_FLOW_COPY_KEYS.filter(k => k.startsWith('cap.')), 20)).toEqual([]);
    });
  });

  describe(`${lang}: hints quote the buttons the customer sees`, () => {
    const t = (k: string) => COPY[lang][k];
    it('"I\'ve Paid" hints quote the localized button', () => {
      for (const k of ['payment.received_processing', 'payment.ive_paid_hint', 'payment.already_paid_hint', 'payment.still_verifying', 'payment.verify_failed']) {
        expect(t(k), `${lang}.${k}`).toContain(`*${t('payment.ive_paid')}*`);
        expect(t(k), `${lang}.${k}`).not.toContain("I've Paid");
      }
    });
    it('"Get New Link" hint quotes the localized button', () => {
      expect(t('payment.not_received')).toContain(`*${t('payment.get_new_link')}*`);
    });
    it('bank transfer hint quotes the localized "sent transfer" button', () => {
      expect(t('payment.transfer_hint')).toContain(t('payment.ive_sent_transfer'));
      expect(t('payment.transfer_hint')).not.toContain("I've Sent");
    });
    it('book-for hint only asks for words the parser accepts', () => {
      // scheduling.flow.ts book_for validate() and bot.service step ownership both use matchBookForAnswer.
      const words = [...t('booking.book_for_hint').matchAll(/\*([^*]+)\*/g)].map(m => m[1]);
      expect(words).toHaveLength(2);
      expect(matchBookForAnswer(words[0])).toBe('myself');
      expect(matchBookForAnswer(words[1])).toBe('other');
    });
    it('recurring hints quote the localized buttons', () => {
      expect(t('recurring.cancel_hint')).toContain(`*${t('recurring.yes_cancel')}*`);
      expect(t('recurring.cancel_hint')).toContain(`*${t('recurring.keep_it')}*`);
      expect(t('recurring.pause_hint')).toContain(`*${t('recurring.yes_pause')}*`);
      expect(t('recurring.pause_hint')).toContain(`*${t('recurring.no_keep_active')}*`);
    });
  });

  describe(`${lang}: customer journeys render through the runtime resolver`, () => {
    for (const [journey, keys] of Object.entries(JOURNEYS)) {
      it(`${journey}: every message is ${lang} copy, filled, with no English fallback`, () => {
        for (const key of keys) {
          expect(COPY.en[key], `unknown key ${key}`).toBeDefined();
          const text = fillFlowCopy(lang, key, sampleValues(key));
          expect(getFlowCopy(lang, key), `${lang}.${key} served`).toBe(COPY[lang][key]);
          // A key legitimately identical to English (SAME_AS_ENGLISH_ALLOWED, e.g. Hausa "Menu")
          // is not an English fallback — same exception the phrase-book-complete check uses.
          if (!SAME_AS_ENGLISH_ALLOWED[lang].includes(key)) {
            expect(getFlowCopy(lang, key), `${lang}.${key} is English`).not.toBe(COPY.en[key]);
          }
          for (const ph of PLACEHOLDER_SCHEMA.get(key) ?? []) expect(text).not.toContain(`{${ph}}`);
        }
      });
    }

    it('menu labels resolve to the language for every capability', () => {
      for (const cap of ['scheduling', 'appointment', 'ordering', 'payment', 'ticketing', 'table_reservation'] as const) {
        expect(getCapabilityLabel(cap, 'salon', null, lang)).not.toBe(getCapabilityLabel(cap, 'salon', null, 'en'));
      }
    });

    it('bank transfer block and "I\'ve Paid" buttons render in the language', () => {
      const block = formatBankTransferBlock({ bank_name: 'First Bank', account_number: '0123456789', account_name: 'Bukka Hut Ltd' }, '₦5,000', 'WA-A1B2', lang);
      for (const value of ['First Bank', '0123456789', 'Bukka Hut Ltd', '₦5,000', '*WA-A1B2*']) expect(block).toContain(value);
      for (const english of ['Bank:', 'Account:', 'Name:', 'Amount:', 'Use reference', 'After transferring']) expect(block).not.toContain(english);
      // ha: payment.paid_online_btn is a known Owner-pending over-limit label (see
      // PENDING_OWNER_HA_OVERLIMIT); skip only that title here, still check the rest.
      const pendingTitles = lang === 'ha' ? PENDING_OWNER_HA_OVERLIMIT.map(k => COPY.ha[k]) : [];
      for (const btn of [...getDualOptionButtons(lang), ...getBankOnlyButtons(lang)]) {
        if (pendingTitles.includes(btn.title)) continue;
        expect(btn.title.length).toBeLessThanOrEqual(20);
      }
      expect(getDualOptionButtons(lang)[0].title).toBe(COPY[lang]['payment.paid_online_btn']);
    });

    it('phrase-book text is sent as written (no AI rewording)', () => {
      expect(isPhraseBookText(lang, COPY[lang]['nav.cancelled'])).toBe(true);
      expect(isPhraseBookText(lang, COPY.en['nav.cancelled'])).toBe(false);
    });
  });
}

describe('Hausa labels pending Owner wording (Owner 2026-12-14 — PR MUST NOT MERGE until supplied)', () => {
  it.each(PENDING_OWNER_HA_OVERLIMIT)(
    '%s is still over the 20-char button limit — Owner/native speaker to supply',
    key => {
      const len = COPY.ha[key].normalize('NFC').length;
      // When this fails, the Owner has supplied a compliant value: remove the key from
      // PENDING_OWNER_HA_OVERLIMIT and the length-check carve-outs, then this PR can merge.
      expect(len, `ha.${key} = "${COPY.ha[key]}" is now ${len} chars`).toBeGreaterThan(20);
    },
  );
});

describe('Owner native-speaker corrections (yo, 2026-11-18)', () => {
  const yo = (k: string) => getFlowCopy('yo', k);
  it('pins the four corrected Yoruba lines', () => {
    expect(yo('payment.received_processing')).toBe(
      '✅ A ti rí owó tí ẹ san! A ń ṣiṣẹ́ lórí ìforúkọsílẹ̀ yín.\n\nẸ óò gba ìjẹ́rìísí láìpẹ́. Bí kò bá dé, tẹ *Mo Ti San* lẹ́ẹ̀kan sí.'.normalize('NFC'),
    );
    expect(yo('ordering.order_received')).toBe('*A Ti Gba Ọjà Tí Ẹ Rà!*'.normalize('NFC'));
    expect(yo('notification.catalog_order_received')).toBe('*A Ti Gba Ọjà Tí Ẹ Rà!*'.normalize('NFC'));
    expect(yo('greeting.welcome_default')).toBe('Ẹ káàbọ̀! Báwo ni mo ṣe lè ràn yín lọ́wọ́ lónìí?'.normalize('NFC'));
    expect(yo('booking.book_for_hint')).toBe('Tẹ *fún ara mi* tàbí *ẹlòmíràn*, tàbí tẹ bọ́tìnì.'.normalize('NFC'));
  });
});

describe('Owner Yoruba word choices (2026-11-18, second round)', () => {
  const yo = (k: string) => getFlowCopy('yo', k);
  const yoValues = Object.entries(COPY.yo);
  it('uses "ràn yín" (never ẹ́/ọ́) whenever the bot offers to help the customer', () => {
    const offenders = yoValues.filter(([, v]) => /ràn (ẹ́|ọ́) lọ́wọ́/.test(v.normalize('NFC'))).map(([k]) => k);
    expect(offenders).toEqual([]);
  });
  it('addresses the customer politely: no singular you/your (o, ọ, rẹ, tìrẹ, ìwọ)', () => {
    // Owner 2026-11-18: "Polite yín everywhere". Allowed: the interjection in "Rárá o" (No thanks)
    // and "kọ ọ́" ("write it", where ọ́ means "it"). Third-person rẹ̀ (with grave) is not matched.
    const singular = new Set(['o', 'O', 'ọ', 'ọ́', 'Ọ', 'Ọ́', 'rẹ', 'Rẹ', 'tìrẹ', 'tirẹ', 'ìwọ', 'Ìwọ'].map(w => w.normalize('NFC')));
    const offenders: string[] = [];
    for (const [key, raw] of yoValues) {
      const words = raw.normalize('NFC').split(/(?:\\n|\n|[^\p{L}\p{M}])+/u);
      words.forEach((w, i) => {
        if (!singular.has(w)) return;
        if ((w === 'o' || w === 'O') && words[i - 1] === 'Rárá'.normalize('NFC')) return;
        if (w === 'ọ́'.normalize('NFC') && words[i - 1] === 'kọ'.normalize('NFC')) return;
        offenders.push(`${key}: …${words.slice(Math.max(0, i - 3), i + 3).join(' ')}…`);
      });
    }
    expect(offenders).toEqual([]);
  });
  it('pins the two "help" lines', () => {
    expect(yo('menu.how_can_help')).toBe('Báwo ni mo ṣe lè ràn yín lọ́wọ́ lónìí?'.normalize('NFC'));
    expect(yo('feedback.anything_else')).toBe('Nǹkan mìíràn tún wà tí mo lè ràn yín lọ́wọ́ sí?'.normalize('NFC'));
  });
  it('"booking" is ìforúkọsílẹ̀ everywhere; ìfipamọ́ is gone', () => {
    const old = yoValues.filter(([, v]) => /ìfipamọ́/i.test(v.normalize('NFC')));
    expect(old.map(([k]) => k)).toEqual([]);
    expect(yo('account.my_bookings')).toContain('Ìforúkọsílẹ̀'.normalize('NFC'));
    expect(yo('post.book_again')).toContain('Ìforúkọsílẹ̀'.normalize('NFC'));
  });
  it('"subscription" is ìsanwó lóòrèkóòrè, so it never shares the booking word', () => {
    expect(yo('account.subscriptions')).toBe('Àwọn Ìsanwó Lóòrèkóòrè'.normalize('NFC'));
    for (const k of ['account.subscriptions', 'recurring.not_found', 'recurring.cancel_failed', 'recurring.sub_not_found_retry']) {
      expect(yo(k).normalize('NFC'), k).not.toMatch(/ìforúkọsílẹ̀/i);
      expect(yo(k).normalize('NFC').toLowerCase(), k).toContain('ìsanwó lóòrèkóòrè'.normalize('NFC'));
    }
  });
});

describe('book_for_other accepts Yoruba typed answers', () => {
  it.each([
    ['fún ara mi', false], ['fun ara mi', false], ['Fún Ara Mi', false], ['  fun  ara mi ', false],
    ['ẹlòmíràn', true], ['elomiran', true], ['ELOMIRAN', true], ['Fún ẹlòmíràn', true], ['fun elomiran', true],
    ['fún ara mi'.normalize('NFD'), false], ['ẹlòmíràn'.normalize('NFD'), true],
    ['myself', false], ['me', false], ['someone else', true], ['other', true], ['for_myself', false], ['for_other', true],
  ])('%j → book_for_other=%s', async (input, expected) => {
    const bfo = schedulingFlow.steps.find((s: { id: string }) => s.id === 'book_for_other')!;
    const result = await bfo.validate(input, { copyLang: 'yo' } as any);
    expect(result.valid).toBe(true);
    expect(result.data?.book_for_other).toBe(expected);
  });
  it.each(['ara', 'mi', 'elomi', 'fun', 'someone'])('rejects %j with the localized hint', async input => {
    const bfo = schedulingFlow.steps.find((s: { id: string }) => s.id === 'book_for_other')!;
    const result = await bfo.validate(input, { copyLang: 'yo' } as any);
    expect(result.valid).toBe(false);
    expect(result.errorMessage).toBe(getFlowCopy('yo', 'booking.book_for_hint'));
  });
  it('bot.service lets the step own the Yoruba answers (no keyword routing)', () => {
    const src = readFileSync(resolve(process.cwd(), 'lib/bot/bot.service.ts'), 'utf8');
    expect(src).toMatch(/step === 'book_for_other' && matchBookForAnswer\(text\) !== null/);
  });
});

describe('yo/ig: language detection and response authority', () => {
  it.each([
    ['Bawo ni, mo fe book', 'yo'],
    ['E jowo, mo nilo appointment', 'yo'],
    ['Kedu, biko achoro m order', 'ig'],
    ['Ndewo, daalu', 'ig'],
  ])('"%s" → %s', (text, lang) => {
    expect(detectLanguageDeterministic(text)).toBe(lang);
  });

  it.each(LANGS)('remembered %s is served on a Business tier', lang => {
    expect(resolveEffectiveResponseLanguage({
      rememberedLanguage: lang,
      entitlement: getEffectiveLanguages('business', []),
      certifiedLanguages: CERTIFIED_LANGUAGES,
    }).language).toBe(lang);
  });
});

describe('Owner review list', () => {
  it('has no open yo or ig item', () => {
    expect(OWNER_REVIEW_ITEMS.filter(i => i.locale === 'yo' || i.locale === 'ig')).toEqual([]);
  });
});
