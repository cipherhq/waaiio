/**
 * In-memory stand-in for the @upstash/redis client methods Waaiio uses
 * (get, set with px/nx, del, incr, pexpire, pttl, multi). Expiry follows
 * Date.now(), so fake timers work. Shared across module instances when the
 * same object is returned from a mocked getSharedRedis().
 */
export function createFakeUpstash() {
  type Entry = { value: string; expiresAt: number | null };
  const data = new Map<string, Entry>();
  let down = false;
  const live = (k: string): Entry | undefined => {
    const e = data.get(k);
    if (!e) return undefined;
    if (e.expiresAt !== null && e.expiresAt <= Date.now()) { data.delete(k); return undefined; }
    return e;
  };
  const guard = () => { if (down) throw new Error('store unreachable'); };
  const incr = (k: string) => {
    const e = live(k);
    const n = (e ? Number(e.value) : 0) + 1;
    data.set(k, { value: String(n), expiresAt: e?.expiresAt ?? null });
    return n;
  };
  const pexpire = (k: string, ms: number) => {
    const e = live(k);
    if (!e) return 0;
    e.expiresAt = Date.now() + ms;
    return 1;
  };
  const redis = {
    async get(k: string) { guard(); const e = live(k); return e ? Number(e.value) : null; },
    async set(k: string, v: string, opts?: { px?: number; nx?: boolean }) {
      guard();
      if (opts?.nx && live(k)) return null;
      data.set(k, { value: v, expiresAt: opts?.px ? Date.now() + opts.px : null });
      return 'OK';
    },
    async del(...ks: string[]) { guard(); let n = 0; for (const k of ks) if (data.delete(k)) n++; return n; },
    async incr(k: string) { guard(); return incr(k); },
    async pexpire(k: string, ms: number) { guard(); return pexpire(k, ms); },
    async pttl(k: string) { guard(); const e = live(k); if (!e) return -2; return e.expiresAt === null ? -1 : e.expiresAt - Date.now(); },
    multi() {
      const ops: Array<() => number> = [];
      const tx = {
        incr(k: string) { ops.push(() => incr(k)); return tx; },
        pexpire(k: string, ms: number) { ops.push(() => pexpire(k, ms)); return tx; },
        async exec() { guard(); return ops.map((op) => op()); },
      };
      return tx;
    },
  };
  return {
    redis,
    data,
    setDown(v: boolean) { down = v; },
    reset() { data.clear(); down = false; },
  };
}
