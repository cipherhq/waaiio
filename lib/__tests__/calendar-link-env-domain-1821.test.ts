/**
 * #1821: the "Add to calendar" link in booking and reservation confirmations was fixed on
 * https://www.waaiio.com, so on staging it opened production. It now uses the environment's own
 * site (NEXT_PUBLIC_APP_URL), falling back to https://www.waaiio.com as other customer links do.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCalendarLinksText } from '@/lib/calendar/generate-links';

const booking = { businessName: 'Bolu Salon', referenceCode: 'BK-12 AB', date: '2027-01-10', time: '14:30:00' };

afterEach(() => { vi.unstubAllEnvs(); });

describe('#1821 calendar link uses the environment\'s own site', () => {
  it('staging: the link opens the staging site', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
    expect(getCalendarLinksText(booking)).toBe('\n\n📅 Add to calendar: https://staging.waaiio.com/cal/BK-12%20AB');
  });

  it('production: unchanged', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
    expect(getCalendarLinksText(booking)).toBe('\n\n📅 Add to calendar: https://www.waaiio.com/cal/BK-12%20AB');
  });

  it('no app URL set: falls back to https://www.waaiio.com', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect(getCalendarLinksText(booking)).toContain('https://www.waaiio.com/cal/BK-12%20AB');
  });

  it('a trailing slash in the app URL does not double up', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com/');
    expect(getCalendarLinksText(booking)).toContain('https://staging.waaiio.com/cal/BK-12%20AB');
  });

  it('spaces around the app URL are trimmed (Graphify P2)', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '  https://staging.waaiio.com/ \n');
    expect(getCalendarLinksText(booking)).toContain('https://staging.waaiio.com/cal/BK-12%20AB');
  });

  it.each([' ', '\n', '/'])('a blank or slash-only app URL (%j) falls back to https://www.waaiio.com (Graphite)', v => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', v);
    expect(getCalendarLinksText(booking)).toContain('https://www.waaiio.com/cal/BK-12%20AB');
  });

  it('no date or time: still no link', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
    expect(getCalendarLinksText({ ...booking, date: '', time: '' })).toBe('');
  });
});
