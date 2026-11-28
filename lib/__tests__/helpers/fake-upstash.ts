/**
 * In-memory stand-in for the @upstash/redis client methods Waaiio uses
 * (get, set with px/nx, del, incr, pexpire, pttl, sadd/smembers/srem, multi). Expiry follows
 * Date.now(), so fake timers work. Shared across module instances when the
 * same object is returned from a mocked getSharedRedis().
 */
export function createFakeUpstash() {
  type Entry = { value: string; expiresAt: number | null };
  const data = new Map<string, Entry>();
  let down = false;
  /** Methods that throw on their next call(s), to simulate a partial outage. */
  const failNext = new Map<string, number>();
  const live = (k: string): Entry | undefined => {
    const e = data.get(k);
    if (!e) return undefined;
    if (e.expiresAt !== null && e.expiresAt <= Date.now()) { data.delete(k); return undefined; }
    return e;
  };
  const guard = (method?: string) => {
    if (down) throw new Error('store unreachable');
    const left = method ? failNext.get(method) ?? 0 : 0;
    if (left > 0) { failNext.set(method!, left - 1); throw new Error(`store refused ${method}`); }
  };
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
    // Like Upstash: numbers come back as numbers, other values as strings.
    async get(k: string) {
      guard('get');
      const e = live(k);
      if (!e) return null;
      const n = Number(e.value);
      return e.value.trim() !== '' && Number.isFinite(n) ? n : e.value;
    },
    async set(k: string, v: string, opts?: { px?: number; nx?: boolean }) {
      guard('set');
      if (opts?.nx && live(k)) return null;
      data.set(k, { value: v, expiresAt: opts?.px ? Date.now() + opts.px : null });
      return 'OK';
    },
    async del(...ks: string[]) { guard('del'); let n = 0; for (const k of ks) if (data.delete(k)) n++; return n; },
    async incr(k: string) { guard('incr'); return incr(k); },
    async pexpire(k: string, ms: number) { guard('pexpire'); return pexpire(k, ms); },
    async pttl(k: string) { guard('pttl'); const e = live(k); if (!e) return -2; return e.expiresAt === null ? -1 : e.expiresAt - Date.now(); },
    async sadd(k: string, ...members: string[]) {
      guard('sadd');
      const set = new Set<string>(JSON.parse(live(k)?.value || '[]'));
      members.forEach(m => set.add(m));
      data.set(k, { value: JSON.stringify([...set]), expiresAt: live(k)?.expiresAt ?? null });
      return members.length;
    },
    async smembers(k: string) { guard('smembers'); return JSON.parse(live(k)?.value || '[]') as string[]; },
    async srem(k: string, ...members: string[]) {
      guard('srem');
      const set = new Set<string>(JSON.parse(live(k)?.value || '[]'));
      members.forEach(m => set.delete(m));
      data.set(k, { value: JSON.stringify([...set]), expiresAt: live(k)?.expiresAt ?? null });
      return members.length;
    },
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
    failNext(method: string, times = 1) { failNext.set(method, times); },
    reset() { data.clear(); down = false; failNext.clear(); },
  };
}
