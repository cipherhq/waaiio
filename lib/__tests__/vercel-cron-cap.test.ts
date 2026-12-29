/**
 * vercel.json cron cap: at most 50 cron paths. A new scheduled job goes into an
 * existing daily cron that does similar work (as the public form upload sweep
 * now runs inside /api/cron/custom-flow-upload-sweep), not into a new path.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CRON_CAP = 50;
const crons: Array<{ path: string; schedule: string }> = JSON.parse(readFileSync('vercel.json', 'utf8')).crons;

describe('vercel.json cron paths', () => {
  it(`has at most ${CRON_CAP} cron paths`, () => {
    expect(crons.length).toBeLessThanOrEqual(CRON_CAP);
  });

  it('lists each path once, and each has a route file', () => {
    const paths = crons.map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const p of paths) expect(existsSync(`app${p}/route.ts`), p).toBe(true);
  });

  it('runs the form upload sweep through the daily Custom Flow upload sweep, not its own path', () => {
    expect(crons.find((c) => c.path === '/api/cron/form-upload-sweep')).toBeUndefined();
    expect(crons.find((c) => c.path === '/api/cron/custom-flow-upload-sweep')?.schedule).toBe('0 2 * * *');
  });
});
