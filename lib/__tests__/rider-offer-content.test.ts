/**
 * Rider offer content (Owner 2026-12-10): areas never carry a house number; map links; missing lines are left out.
 */
import { describe, expect, it } from 'vitest';
import { areaFromAddress, dropoffArea, mapLink, pickupArea } from '@/lib/rider-dispatch/places';
import * as COPY from '@/lib/rider-dispatch/whatsapp-copy';
import { RIDER_WA, fitJob, fitPickedUp, JOB_BUDGET } from '@/lib/rider-dispatch/whatsapp-copy';
import { loadCustomerFirstName, loadItems, loadMainItemPhoto, orderNote } from '@/lib/rider-dispatch/job-view';
import { renderCopy } from './helpers/render-copy';
import MAIN_COPY from './fixtures/rider-whatsapp-copy-main-81cc2bac9.json';
import MAIN_WEB from './fixtures/rider-web-copy-main-81cc2bac9.json';
import * as WEB from '@/lib/rider-dispatch/web-copy';

describe('areas (no house number)', () => {
  it('never the first comma part; at most the last two of the rest (area, city)', () => {
    expect(areaFromAddress('12 Admiralty Way, Lekki Phase 1, Lagos')).toBe('Lagos');
    expect(areaFromAddress('12 Admiralty Way, Lekki, Lagos')).toBe('Lekki, Lagos');
    expect(areaFromAddress('No. 5B Allen Avenue, Ikeja')).toBe('Ikeja');
    expect(areaFromAddress('Plot 3, Block 7, Admiralty Way, Lekki')).toBe('Admiralty Way, Lekki');
    expect(areaFromAddress('Flat 2 Block 4 Jakande Estate, Lekki')).toBe('Lekki');
    expect(areaFromAddress('14/16 Broad Street, Lagos Island')).toBe('Lagos Island');
    expect(areaFromAddress('Opposite the filling station, Yaba')).toBe('Yaba');
    expect(areaFromAddress('Admiralty Way Lekki')).toBeNull(); // one part only: it is the first part
  });
  it('nothing usable gives null', () => {
    for (const a of [null, '', '  ', '12', '12, 14', '#3']) expect(areaFromAddress(a)).toBeNull();
  });
  it('free text that names or reaches the customer never shows (reviewers A and B, #1344)', () => {
    const cases: Array<[string, string | null]> = [
      ['Ada Okafor, Admiralty Way', 'Admiralty Way'],
      ['Mrs Bisi Ade, Lekki', 'Lekki'],
      ['Gate code ABCD, Lekki', 'Lekki'],
      ['ada@example.com, Lekki', 'Lekki'],
      ['Call Ada on arrival', null],
      ['Chief Obi compound', null],
      ['Bisi Adeyemi residence', null],
      ['Twelve B, Allen Avenue', 'Allen Avenue'],
      // the same words in a later part are dropped too
      ['Admiralty Way, Mrs Bisi Ade, Lekki', 'Lekki'],
      ['Admiralty Way, call Ada on arrival', null],
      ['Admiralty Way, ada@example.com', null],
      ['Admiralty Way, Chief Obi compound, Lekki', 'Lekki'],
      ['Admiralty Way, Dr Obi, Lekki', 'Lekki'],
      ['Admiralty Way, estate gate ABCD, Lekki', 'Lekki'],
      ['Admiralty Way, Twelve Lane, Lekki', 'Lekki'],
      ['Admiralty Way, c/o Ada, Lekki', 'Lekki'],
      ['Admiralty Way, 08012345678, Lekki', 'Lekki'],
    ];
    for (const [address, area] of cases) expect(areaFromAddress(address), address).toBe(area);
  });
  it('right-to-left and zero-width characters are removed', () => {
    expect(areaFromAddress('5 Road, Lek\u202Eki, La\u200Bgos')).toBe('Lek ki, La gos');
    expect(pickupArea('Ya\u202Eba', 'Lagos')).toBe('Ya ba, Lagos');
    expect(orderNote('Gate\u202E code\u200B')).toBe('Gate code');
  });
  it('never keeps a house detail: compound, punctuated, lettered or trailing house numbers drop the whole part (Codex P1)', () => {
    const cases: Array<[string, string | null]> = [
      ['Flat B, 7 Admiralty Way, Lekki', 'Admiralty Way, Lekki'],
      ['5-B Admiralty Way, Lekki', 'Lekki'],
      ['No.5 Allen Avenue, Ikeja', 'Ikeja'],
      ['House No 5, Allen Avenue, Ikeja', 'Allen Avenue, Ikeja'],
      ['Admiralty Way No. 5, Lekki', 'Lekki'],
      ['Admiralty Way 5, Lekki', 'Lekki'],
      ['Block C Flat 4, Jakande Estate, Lekki', 'Jakande Estate, Lekki'],
      ['Apt. 12B; Admiralty Way; Lekki', 'Admiralty Way, Lekki'],
      ['Plot B5 Admiralty Way, Lekki', 'Lekki'],
      ['Room 3 Duplex, Lekki', 'Lekki'],
      ['5th floor, Eko Tower, Victoria Island', 'Eko Tower, Victoria Island'],
      ['Admiralty Way, Flat 2, 5-B Lane', null],
      ['Admiralty Way, Block 4 Flat B', null],
      ['Admiralty Way, Room 3', null],
      ['Twelve Admiralty Way', null],
      ['Flat B', null],
      ['A', null],
    ];
    for (const [address, area] of cases) {
      const got = areaFromAddress(address);
      expect(got, address).toBe(area);
      if (got) { expect(got).not.toMatch(/\p{N}/u); expect(got).not.toMatch(/\b(flat|block|house|plot|apt|room|no)\b/i); }
    }
  });
  it('drop-off adds the zone in brackets; either alone when the other is missing', () => {
    expect(dropoffArea('5 Admiralty Way, Lekki Phase 1, Lagos', 'Island')).toBe('Lagos (Island)');
    expect(dropoffArea('5 Admiralty Way, Lekki', null)).toBe('Lekki');
    expect(dropoffArea('5 Admiralty Way', 'Island')).toBe('Island');
    expect(dropoffArea('12', 'Island')).toBe('Island');
    expect(dropoffArea(null, null)).toBeNull();
  });
  it('pickup is the shop neighbourhood and city, without repeats', () => {
    expect(pickupArea('Yaba', 'Lagos')).toBe('Yaba, Lagos');
    expect(pickupArea('Lagos', 'lagos')).toBe('Lagos');
    expect(pickupArea(null, 'Lagos')).toBe('Lagos');
    expect(pickupArea(' ', null)).toBeNull();
  });
});

describe('map links', () => {
  it('is a Google Maps search for the full address; none for an empty one', () => {
    expect(mapLink('5 Admiralty Way, Lekki')).toBe('https://www.google.com/maps/search/?api=1&query=5%20Admiralty%20Way%2C%20Lekki');
    expect(mapLink('  ')).toBeNull();
    expect(mapLink(null)).toBeNull();
  });
  it('encodes every character that could change the URL, and always stays on google.com', () => {
    const link = mapLink('Flat 2 & 3, #7 Road?x=1/2 "Ẹ̀kọ́" 🍕\nLagos')!;
    expect(link.startsWith('https://www.google.com/maps/search/?api=1&query=')).toBe(true);
    const query = link.slice('https://www.google.com/maps/search/?api=1&query='.length);
    expect(query).not.toMatch(/[&#?/" \n]/);
    expect(decodeURIComponent(query)).toBe('Flat 2 & 3, #7 Road?x=1/2 "Ẹ̀kọ́" 🍕 Lagos');
    expect(new URL(link).hostname).toBe('www.google.com');
  });
  it('WhatsApp formatting characters are encoded too, so the link is never cut or restyled', () => {
    const link = mapLink("Ada's *Shop* _2_ ~x~ (gate)!")!;
    expect(link.split('query=')[1]).not.toMatch(/[*_~()!']/);
    expect(decodeURIComponent(link.split('query=')[1])).toBe("Ada's *Shop* _2_ ~x~ (gate)!");
  });
  it('a very long address is cut to 300 whole characters', () => {
    const q = decodeURIComponent(mapLink('🍕'.repeat(400))!.split('query=')[1]);
    expect(Array.from(q)).toHaveLength(300);
  });
});

describe('order note', () => {
  it('missing, blank or the bot\'s own "Pickup order" marker: no note', () => {
    for (const n of [null, undefined, '', '   ', 'Pickup order', 42]) expect(orderNote(n)).toBeNull();
  });
  it('kept as one line and cut to 300 whole characters', () => {
    expect(orderNote('  Gate code\n 1234  ')).toBe('Gate code 1234');
    const long = orderNote('🍕'.repeat(301) + 'tail')!;
    expect(Array.from(long)).toHaveLength(300);
    expect(() => encodeURIComponent(long)).not.toThrow();
  });
});

/** A minimal Supabase stand-in for the two loaders below: one table answer per call chain. */
const fakeDb = (rows: unknown) => {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'select', 'eq', 'limit']) chain[m] = () => chain;
  chain.maybeSingle = async () => ({ data: rows, error: null });
  chain.then = (res: (v: unknown) => unknown) => res({ data: rows, error: null });
  return chain as never;
};

describe('customer first name only', () => {
  it('the first word of the first name; "Customer" when there is none', async () => {
    expect(await loadCustomerFirstName(fakeDb({ first_name: '  Ada Grace ' }), 'u1')).toBe('Ada');
    expect(await loadCustomerFirstName(fakeDb({ first_name: '' }), 'u1')).toBe('Customer');
    expect(await loadCustomerFirstName(fakeDb(null), 'u1')).toBe('Customer');
    expect(await loadCustomerFirstName(fakeDb({ first_name: 'Ada' }), null)).toBe('Customer');
  });
});

describe('main item photo', () => {
  const line = (quantity: number, unit_price: number, name: string, image_url: string | null) => ({ quantity, unit_price, products: { name, image_url } });
  it('the line with the highest quantity × price', async () => {
    expect(await loadMainItemPhoto(fakeDb([line(3, 500, 'Chapman', 'https://x.test/c.jpg'), line(2, 3000, 'Jollof', 'https://x.test/j.jpg')]), 'o1'))
      .toEqual({ url: 'https://x.test/j.jpg', quantity: 2, name: 'Jollof' });
  });
  it('no photo when the main item has none, even if another item has one', async () => {
    expect(await loadMainItemPhoto(fakeDb([line(1, 9000, 'Cake', null), line(1, 100, 'Candle', 'https://x.test/k.jpg')]), 'o1')).toBeNull();
  });
  it('no photo for a non-https URL, or an order without lines', async () => {
    expect(await loadMainItemPhoto(fakeDb([line(1, 100, 'A', 'http://x.test/a.jpg')]), 'o1')).toBeNull();
    expect(await loadMainItemPhoto(fakeDb([line(1, 100, 'A', 'javascript:alert(1)')]), 'o1')).toBeNull();
    expect(await loadMainItemPhoto(fakeDb([]), 'o1')).toBeNull();
  });
});

/**
 * Rider multi-job (M613, Owner-approved wording 2026-12-10): the messages it names its order in (F17), replaces
 * (S-W11e → S-MJ3) or adds. Their exact text is checked in rider-dispatch-slice-c-handler.test.ts and below.
 */
const M613_CHANGED_WA = ['RIDER_WA.askCode', 'RIDER_WA.codeLocked', 'RIDER_WA.codeTimeUp', 'RIDER_WA.codeWrong', 'RIDER_WA.pickedUp'];
const M613_REMOVED_WA = ['RIDER_WA.busy'];
const M613_ADDED_WA = ['RIDER_WA.full', 'RIDER_WA.fullOwnNumber', 'RIDER_WA.keepJobs', 'RIDER_WA.maxJobsAsk', 'RIDER_WA.maxJobsHint',
  'RIDER_WA.maxJobsOnWaaiio', 'RIDER_WA.maxJobsRow', 'RIDER_WA.maxJobsSaved', 'RIDER_WA.myJobsDelivered', 'RIDER_WA.myJobsMore',
  'RIDER_WA.myJobsNone', 'RIDER_WA.myJobsOnWaaiio', 'RIDER_WA.myJobsPickedUp', 'RIDER_WA.myJobsTitle', 'RIDER_WA.myJobsToPickUp',
  'RIDER_WA.tapDelivered'];
const M613_CHANGED_WEB = ['RIDER_WEB.codeLocked', 'RIDER_WEB.codeTimeUp', 'RIDER_WEB.codeWrong'];
const M613_REMOVED_WEB = ['RIDER_WEB.busy', 'RIDER_WEB.sections.job'];
const M613_ADDED_WEB = ['RIDER_WEB.full', 'RIDER_WEB.groups.deliveredToday', 'RIDER_WEB.groups.pickedUp', 'RIDER_WEB.groups.toPickUp',
  'RIDER_WEB.jobsAtOnce', 'RIDER_WEB.jobsAtOnceRow', 'RIDER_WEB.keepJobs', 'RIDER_WEB.maxJobsHint', 'RIDER_WEB.maxJobsSaved',
  'RIDER_WEB.more', 'RIDER_WEB.noJobs', 'RIDER_WEB.sections.jobs'];

describe('no other message changed', () => {
  it('every rider, customer and owner message except the offer, job, picked-up and photo lines and M613\'s is as on main 81cc2bac9', () => {
    const now = renderCopy(COPY as never);
    const skip = new Set([...M613_CHANGED_WA, ...M613_REMOVED_WA]);
    for (const [key, text] of Object.entries(MAIN_COPY as Record<string, string>)) if (!skip.has(key)) expect(now[key], key).toBe(text);
    for (const key of M613_CHANGED_WA) expect(now[key], key).not.toBe((MAIN_COPY as Record<string, string>)[key]);
    for (const key of M613_REMOVED_WA) expect(now[key], key).toBeUndefined();
    const added = Object.keys(now).filter(k => !(k in (MAIN_COPY as Record<string, string>)));
    expect(added.sort()).toEqual(['RIDER_WA.job', 'RIDER_WA.offer', 'RIDER_WA.photoCaption', 'RIDER_WA.pickedUpTo', ...M613_ADDED_WA].sort());
  });
  it('every rider web page text except the offer line, Open map, the note line and M613\'s is as on main 81cc2bac9', () => {
    const now = renderCopy(WEB as never);
    const skip = new Set([...M613_CHANGED_WEB, ...M613_REMOVED_WEB]);
    for (const [key, text] of Object.entries(MAIN_WEB as Record<string, string>)) if (!skip.has(key)) expect(now[key], key).toBe(text);
    for (const key of M613_CHANGED_WEB) expect(now[key], key).not.toBe((MAIN_WEB as Record<string, string>)[key]);
    for (const key of M613_REMOVED_WEB) expect(now[key], key).toBeUndefined();
    const added = Object.keys(now).filter(k => !(k in (MAIN_WEB as Record<string, string>)));
    expect(added.sort()).toEqual(['RIDER_WEB.note', 'RIDER_WEB.offerLine', 'RIDER_WEB.openMap', ...M613_ADDED_WEB].sort());
  });
  it('M613 wording exactly as the Owner approved (2026-12-10)', () => {
    expect(RIDER_WA.pickedUp('OR-1')).toBe("👍 Picked up OR-1. The customer knows you're on the way.");
    expect(RIDER_WA.askCode('OR-1')).toBe('Ask the customer for their 4-digit delivery code for order OR-1 and type it here.');
    expect(RIDER_WA.codeWrong('OR-1', 3)).toBe("That code isn't right for order OR-1. 3 tries left.");
    expect(RIDER_WA.codeTimeUp('OR-1')).toBe("The code time for order OR-1 ran out. Tap *Delivered* again when you're with the customer.");
    expect(RIDER_WA.codeLocked('OR-1', 'S')).toBe('Too many wrong codes for order OR-1. S will confirm this delivery.');
    expect(RIDER_WA.fullOwnNumber).toBe("You can't take this job right now.");
    expect(RIDER_WA.myJobsNone).toBe('You have no jobs right now.');
    expect(RIDER_WA.maxJobsRow(1, false)).toBe('1 job');
    expect(RIDER_WA.maxJobsRow(10, true)).toBe('10 jobs (now)');
    expect(WEB.RIDER_WEB.codeWrong('OR-1', 3)).toBe(RIDER_WA.codeWrong('OR-1', 3));
    expect(WEB.RIDER_WEB.codeTimeUp('OR-1')).toBe(RIDER_WA.codeTimeUp('OR-1'));
    expect(WEB.RIDER_WEB.codeLocked('OR-1', 'S')).toBe(RIDER_WA.codeLocked('OR-1', 'S'));
    expect(WEB.RIDER_WEB.full(3, 2)).toBe(RIDER_WA.full(3, 2));
  });
});

describe('messages leave out a line whose data is missing', () => {
  it('offer without areas', () => {
    expect(RIDER_WA.offer({ shop: 'S', pickupArea: null, dropoffArea: null, items: 2, ref: 'OR-1', ready: '⏰ Ready now' }))
      .toBe('🛵 *New delivery job — S*\n\n🛍️ Items: 2\n⏰ Ready now\nOrder: OR-1\n\nFirst rider to accept gets it.');
  });
  it('offer and job exactly as the Owner approved (A, B), and picked up with the drop-off (D)', () => {
    expect(RIDER_WA.offer({ shop: 'S', pickupArea: 'Yaba, Lagos', dropoffArea: 'Admiralty Way, Lekki (Island)', items: 3, ref: 'OR-1', ready: '⏰ Ready at 2:15 pm' }))
      .toBe('🛵 *New delivery job — S*\n\n📍 Pick up: Yaba, Lagos\n🏠 Drop off: Admiralty Way, Lekki (Island)\n🛍️ Items: 3\n⏰ Ready at 2:15 pm\nOrder: OR-1\n\nFirst rider to accept gets it.');
    expect(RIDER_WA.job({ given: false, shop: 'S', ref: 'OR-1', pickup: '1 A St', pickupMap: 'M1', dropoff: '2 B St', dropoffMap: 'M2',
      customer: 'Ada', phone: '+234', items: '1 × A', note: 'N', ready: '⏰ Ready now', shopPhone: '+235', code: '1234' }))
      .toBe('✅ Job accepted — *S* · OR-1\n\n📍 Pick up: 1 A St\n🗺️ M1\n\n🏠 Drop off: 2 B St\n🗺️ M2\n\n👤 Ada · +234\n🛍️ 1 × A\n📝 Note: N\n⏰ Ready now\n📞 Shop: +235'
        + '\n\n🔑 Your pickup code: *1234*. Show it to the shop. They enter it to hand you the order.');
    expect(RIDER_WA.photoCaption(2, 'Jollof rice')).toBe('🖼️ 2 × Jollof rice');
    expect(RIDER_WA.pickedUpTo('OR-1', '2 B St', 'M2')).toBe("👍 Picked up OR-1. The customer knows you're on the way.\n\n🏠 2 B St\n🗺️ M2");
    expect(RIDER_WA.pickedUpTo('OR-1', '2 B St', null)).toBe("👍 Picked up OR-1. The customer knows you're on the way.\n\n🏠 2 B St");
  });
  it('job without map links or note', () => {
    const body = RIDER_WA.job({ given: false, shop: 'S', ref: 'OR-1', pickup: 'S', pickupMap: null, dropoff: '—', dropoffMap: null,
      customer: 'Customer', phone: '—', items: '1 × A', note: null, ready: '⏰ Ready now', shopPhone: null, code: null });
    expect(body).toBe('✅ Job accepted — *S* · OR-1\n\n📍 Pick up: S\n\n🏠 Drop off: —\n\n👤 Customer · —\n🛍️ 1 × A\n⏰ Ready now');
  });
});

describe('job message length (Codex P1: WhatsApp cuts a button body at 1,024)', () => {
  const base = { given: false, shop: 'Mama Put', ref: 'OR-12345678', customer: 'Ada', phone: '+2348012345678', ready: '⏰ Ready at 2:15 pm',
    shopPhone: '+2348011111111', code: '4821' };
  const pickup = 'Shop 14, Tejuosho Market Complex, Ojuelegba Road, Yaba, Lagos Mainland, Lagos State, Nigeria (blue gate)';
  const dropoff = 'Flat 3, Block 12, Lekki Gardens Estate Phase 2, off Ajah-Lekki Expressway, Ajah, Lagos State, Nigeria';
  const full = { ...base, pickup, pickupMap: mapLink(pickup), dropoff, dropoffMap: mapLink(dropoff),
    items: '2 × Jollof rice with chicken\n3 × Chapman\n1 × Small chops platter', note: 'n'.repeat(256) };
  it('a short job is unchanged', () => {
    const short = { ...base, pickup: '1 A St', pickupMap: 'M1', dropoff: '2 B St', dropoffMap: 'M2', items: '1 × A', note: 'Gate' };
    expect(fitJob(short)).toEqual(short);
  });
  it('a long one fits the budget and still ends with the ready time, shop phone and pickup code', () => {
    expect(RIDER_WA.job(full).length).toBeGreaterThan(1024);
    const fitted = fitJob(full);
    const body = RIDER_WA.job(fitted);
    expect(body.length).toBeLessThanOrEqual(JOB_BUDGET);
    expect(body).toContain('🔑 Your pickup code: *4821*');
    expect(body).toContain('📞 Shop: +2348011111111');
    expect(body).toContain('⏰ Ready at 2:15 pm');
    expect(body).toContain(pickup);
    expect(body).toContain(dropoff);
  });
  it('keeps both map links and cuts the note when that is enough; keeps as much note as fits after dropping a link', () => {
    const roomy = fitJob({ ...full, pickup: '1 A St', pickupMap: mapLink('1 A St'), dropoff: '2 B St', dropoffMap: mapLink('2 B St'), note: 'x'.repeat(900) });
    expect(roomy.pickupMap).not.toBeNull();
    expect(roomy.dropoffMap).not.toBeNull();
    expect(roomy.note!.length).toBeGreaterThan(400);
    expect(roomy.note!.endsWith('…')).toBe(true);
    const fitted = fitJob(full); // Codex's case: 104/101-character addresses and a 256-character note
    expect(fitted.dropoffMap).not.toBeNull();
    expect(fitted.note === null || fitted.note.length >= 40).toBe(true);
    expect(RIDER_WA.job(fitted).length).toBeLessThanOrEqual(JOB_BUDGET);
  });
  it('first name capped at 40 and shop phone at 20, so the budget always holds (P3-1)', () => {
    const fitted = fitJob({ ...full, customer: 'A'.repeat(500), shopPhone: '+'.padEnd(200, '9') });
    expect(Array.from(fitted.customer).length).toBeLessThanOrEqual(40);
    expect(Array.from(fitted.shopPhone!).length).toBeLessThanOrEqual(20);
    expect(RIDER_WA.job(fitted).length).toBeLessThanOrEqual(JOB_BUDGET);
    expect(RIDER_WA.job(fitted)).toContain('*4821*');
  });
  it('even absurd input fits', () => {
    const huge = { ...full, pickup: 'p'.repeat(2000), dropoff: 'd'.repeat(2000), pickupMap: mapLink('🍕'.repeat(300)), dropoffMap: mapLink('🍕'.repeat(300)),
      items: 'i'.repeat(3000), shop: 's'.repeat(300) };
    const body = RIDER_WA.job(fitJob(huge));
    expect(body.length).toBeLessThanOrEqual(JOB_BUDGET);
    expect(body).toContain('*4821*');
  });
  it('picked up keeps the link when it fits and drops it when it does not', () => {
    expect(fitPickedUp('OR-1', '2 B St', 'M2')).toEqual({ dropoff: '2 B St', map: 'M2' });
    const long = fitPickedUp('OR-1', '🍕'.repeat(300), mapLink('🍕'.repeat(300)));
    expect(long.map).toBeNull();
    expect(RIDER_WA.pickedUpTo('OR-1', long.dropoff, long.map).length).toBeLessThanOrEqual(JOB_BUDGET);
  });
  it('the customer phone and the order reference are capped, so the budget always holds (#1344 P3s)', () => {
    const a = fitJob({ given: false, shop: 'S', ref: 'R'.repeat(500), pickup: 'P', pickupMap: null, dropoff: 'D', dropoffMap: null,
      customer: 'Ada', phone: '+'.padEnd(500, '9'), items: '1 × A', note: null, ready: '⏰ Ready now', shopPhone: null, code: '4821' });
    expect(Array.from(a.phone).length).toBeLessThanOrEqual(20);
    expect(Array.from(a.ref).length).toBeLessThanOrEqual(40);
    expect(RIDER_WA.job(a).length).toBeLessThanOrEqual(JOB_BUDGET);
    expect(RIDER_WA.job(a)).toContain('*4821*');
  });
});

/** M614 (Owner-approved 2026-12-11, W8/W9): the package line in the offer, the job and the web offer line. */
describe('M614 package size and weight line', () => {
  const offer = { shop: 'Mama Put', pickupArea: 'Yaba', dropoffArea: 'Lekki Phase 1', items: 3, ref: 'OR-1234', ready: '⏰ Ready now' };
  it('the offer adds 📦 after the approved items line; each part left out when unknown; no line when neither', () => {
    expect(RIDER_WA.offer({ ...offer, pkg: 'Medium · 3.5 kg' })).toBe('🛵 *New delivery job — Mama Put*\n\n📍 Pick up: Yaba\n🏠 Drop off: Lekki Phase 1'
      + '\n🛍️ Items: 3\n📦 Medium · 3.5 kg\n⏰ Ready now\nOrder: OR-1234\n\nFirst rider to accept gets it.');
    expect(RIDER_WA.offer({ ...offer, pkg: 'Medium' })).toContain('🛍️ Items: 3\n📦 Medium\n⏰');
    expect(RIDER_WA.offer({ ...offer, pkg: '3.5 kg' })).toContain('🛍️ Items: 3\n📦 3.5 kg\n⏰');
    expect(RIDER_WA.offer({ ...offer, pkg: null })).toBe(RIDER_WA.offer(offer));
    expect(RIDER_WA.offer(offer)).not.toContain('📦');
  });
  it('the job adds the same line after the item list', () => {
    const job = { given: false, shop: 'S', ref: 'OR-1', pickup: '1 A St', pickupMap: null, dropoff: '2 B St', dropoffMap: null,
      customer: 'Ada', phone: '+234', items: '2 × Rice tray, 1 × Drink', note: 'Gate', ready: '⏰ Ready now', shopPhone: null, code: '1234' };
    expect(RIDER_WA.job({ ...job, pkg: 'Medium · 3.5 kg' })).toContain('🛍️ 2 × Rice tray, 1 × Drink\n📦 Medium · 3.5 kg\n📝 Note: Gate\n⏰ Ready now');
    expect(RIDER_WA.job({ ...job, pkg: null })).toBe(RIDER_WA.job(job));
  });
  it('the web offer line puts size and weight after the item count (W9)', () => {
    expect(WEB.RIDER_WEB.offerLine('Mama Put', 'Yaba', 'Lekki', 3, 'OR-1234', 'Medium · 4.5 kg')).toBe('Mama Put · Yaba → Lekki · 3 items · Medium · 4.5 kg · OR-1234');
    expect(WEB.RIDER_WEB.offerLine('Mama Put', 'Yaba', 'Lekki', 3, 'OR-1234')).toBe('Mama Put · Yaba → Lekki · 3 items · OR-1234');
  });
  it('the job keeps the pickup code within the budget at the largest total and a long translated size word (F17)', () => {
    const pickup = 'p'.repeat(2000), dropoff = 'd'.repeat(2000);
    for (const pkg of ['Large · 999,999,000 kg', `${'Ńlá-púpọ̀'.repeat(6)} · 999,999,000 kg`]) {
      const fitted = fitJob({ given: false, shop: 's'.repeat(300), ref: 'OR-12345678', pickup, pickupMap: mapLink(pickup), dropoff,
        dropoffMap: mapLink(dropoff), customer: 'Ada', phone: '+2348012345678', items: 'i'.repeat(3000), pkg, note: 'n'.repeat(300),
        ready: '⏰ Ready at 2:15 pm', shopPhone: '+2348011111111', code: '4821' });
      const body = RIDER_WA.job(fitted);
      expect(body.length).toBeLessThanOrEqual(JOB_BUDGET);
      expect(body).toContain(`📦 ${pkg}`);
      expect(body).toContain('🔑 Your pickup code: *4821*');
    }
  });
  it('the offer worst case (long shop, areas and ref, largest total) stays within WhatsApp\'s 1,024', () => {
    const body = RIDER_WA.offer({ shop: 'S'.repeat(300), pickupArea: 'P'.repeat(150), dropoffArea: 'D'.repeat(150), items: 99999,
      pkg: 'Medium · 999,999,000 kg', ref: 'R'.repeat(40), ready: '⏰ Ready at 12:45 pm' });
    expect(body.length).toBeLessThanOrEqual(1024);
  });
  it('loadItems works the package out from EVERY line, while the item text keeps its first-30 limit (F8-F9)', async () => {
    const line = (quantity: number, name: string, package_size: string | null, weight_grams: number | null) => ({ quantity, products: { name, package_size, weight_grams } });
    const rows = [...Array.from({ length: 30 }, (_, i) => line(1, `Spice ${i}`, 'small', 100)), line(2, 'Fridge', 'large', 60000)];
    const items = await loadItems(fakeDb(rows), 'o1');
    expect(items!.pkg).toEqual({ size: 'large', grams: 123000 });
    expect(items!.count).toBe(30);
    expect(items!.lines).not.toContain('Fridge');
    expect((await loadItems(fakeDb([line(2, 'Rice tray', 'medium', 1500), line(1, 'Drink', null, null)]), 'o1'))!.pkg)
      .toEqual({ size: 'medium', grams: null });
    expect((await loadItems(fakeDb([line(1, 'Rice', null, null)]), 'o1'))!.pkg).toEqual({ size: null, grams: null });
  });
});
