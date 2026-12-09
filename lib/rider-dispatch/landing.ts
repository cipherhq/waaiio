/**
 * Rider dispatch step 1 (F98): the page a signed-in user without an owned shop should land on. A team member
 * allowed to hand over orders goes to /handover; everyone else keeps today's path. Any failure keeps the fallback.
 */
export async function handoverLanding(fallback: string): Promise<string> {
  try {
    const res = await fetch('/api/handover/landing', { cache: 'no-store' });
    if (!res.ok) return fallback;
    const data = await res.json() as { path?: string };
    return data.path === '/handover' ? '/handover' : fallback;
  } catch {
    return fallback;
  }
}
