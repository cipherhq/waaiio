import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVerifyUrl } from '../links';
import { readPrintRows } from '../print-rows';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';

const path = 'business/export/codes.csv';
const bot = 'TEST-BIZ';
const codeFor = (i: number) => 'CODE' + String(i).padStart(8, '0');
const rowFor = (i: number) => `"${codeFor(i)}","${buildVerifyUrl(bot, codeFor(i))}"\r\n`;
const header = 'code,qr_url\r\n';
const csv = (count: number) => Buffer.from(header + Array.from({length: count}, (_, i) => rowFor(i)).join(''));

function fixture(bytes: Buffer, count: number) {
  const identity = { bytes: bytes.length, version: '"immutable-1"' };
  const scope = {
    actor: 'actor', businessId: 'business', lineId: 'line', batchId: 'batch', exportId: 'export',
    expectedRows: count, expiresAt: Date.now() + 3600_000,
  };
  const range = vi.fn(async (bucket: string, objectPath: string, durable: typeof identity, start: number, end: number) => {
    expect(bucket).toBe('genuine-exports'); expect(objectPath).toBe(path);
    expect(durable).toEqual(identity);
    expect(end - start + 1).toBeLessThanOrEqual(1024 * 1024);
    expect(start).toBeGreaterThanOrEqual(0); expect(end).toBeLessThan(bytes.length);
    return bytes.subarray(start, end + 1);
  });
  const storage = { range };
  return { identity, scope, range, storage, read: (count: number, cursor: string | null) => readPrintRows(storage, path, identity, scope, bot, count, cursor) };
}

beforeEach(() => {
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', 'ca'.repeat(32));
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'production');
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('bounded Verify print CSV', () => {
  it('walks 520 rows in 250/250/20 exact ordered groups without duplication or omission', async () => {
    const f = fixture(csv(520), 520);
    const first = await f.read(250, null);
    expect(first.through).toBe(250);
    const second = await f.read(250, first.nextCursor);
    const third = await f.read(250, second.nextCursor);
    expect(second.through).toBe(500);
    expect(third.through).toBe(520);
    expect(third.nextCursor).toBeNull();
    expect([...first.rows,...second.rows,...third.rows].map(row=>row.code)).toEqual(Array.from({length:520}, (_,i)=>codeFor(i)));
    expect(f.range).toHaveBeenCalledTimes(3);
    const payload = JSON.parse(Buffer.from(first.nextCursor!.split('.')[0], 'base64url').toString());
    expect(payload).toHaveLength(3); expect(payload.every(Number.isSafeInteger)).toBe(true);
    expect(first.nextCursor).not.toContain(codeFor(0));
  });
  it('allows individually sized sequential groups and binds cursor to owner, business, line, batch, export, identity and expiry', async () => {
    const start=Date.now();
    const clock=vi.spyOn(Date,'now').mockReturnValue(start);
    const f = fixture(csv(4),4);
    const first = await f.read(1, null);
    const cursor = first.nextCursor!;
    const originalRangeCalls = f.range.mock.calls.length;
    for (const changed of ['actor','businessId','lineId','batchId','exportId'] as const) {
      await expect(readPrintRows(f.storage,path,f.identity,{...f.scope,[changed]:'other'},bot,1,cursor)).rejects.toMatchObject({kind:'invalid'});
    }
    await expect(readPrintRows(f.storage,path,{...f.identity,version:'"immutable-2"'},f.scope,bot,1,cursor)).rejects.toMatchObject({kind:'invalid'});
    await expect(readPrintRows(f.storage,path,f.identity,{...f.scope,expectedRows:3},bot,1,cursor)).rejects.toMatchObject({kind:'invalid'});
    for (const malformed of ['bad',cursor.replace(/^./,cursor[0]==='A'?'B':'A'),cursor+'.more']) {
      await expect(f.read(1,malformed)).rejects.toMatchObject({kind:'invalid'});
    }
    expect(f.range).toHaveBeenCalledTimes(originalRangeCalls);
    clock.mockReturnValue(start+10*60_000);
    const next=await f.read(2,cursor);
    expect(next.rows.map(row=>row.code)).toEqual([codeFor(1),codeFor(2)]);
    const nextExpiry=JSON.parse(Buffer.from(next.nextCursor!.split('.')[0],'base64url').toString())[2];
    expect(nextExpiry).toBe(start+25*60_000);
    clock.mockReturnValue(first.cursorExpiresAt + 1);
    await expect(f.read(1,cursor)).rejects.toMatchObject({kind:'invalid'});
    const final=await f.read(1,next.nextCursor);
    expect(final.rows.map(row=>row.code)).toEqual([codeFor(3)]);
    expect(final.nextCursor).toBeNull();
  });
  it('refreshes only the authorized cursor lifetime and never extends the artifact deadline',async()=>{
    const start=Date.now();
    const clock=vi.spyOn(Date,'now').mockReturnValue(start);
    const f=fixture(csv(3),3);
    f.scope.expiresAt=start+16*60_000;
    const first=await f.read(1,null);
    clock.mockReturnValue(start+10*60_000);
    const next=await f.read(1,first.nextCursor);
    const expires=JSON.parse(Buffer.from(next.nextCursor!.split('.')[0],'base64url').toString())[2];
    expect(expires).toBe(f.scope.expiresAt);
    clock.mockReturnValue(f.scope.expiresAt+1);
    await expect(f.read(1,next.nextCursor)).rejects.toBeInstanceOf(Error);
  });
  it.each([
    () => Buffer.from('wrong,qr_url\r\n'+rowFor(0)),
    () => Buffer.from(header+rowFor(0).replace('\r\n','\n')),
    () => Buffer.from(header+rowFor(0).replace('"CODE','CODE')),
    () => Buffer.from(header+rowFor(0).replace('waaiio.com','evil.example')),
    () => Buffer.from(header+rowFor(0).replace('/TEST-BIZ/','/OTHER-BIZ/')),
    () => Buffer.from(header+rowFor(0).replace('/v/'+codeFor(0),'/v/'+codeFor(1))),
    () => Buffer.from(header+rowFor(0).replace(codeFor(0),codeFor(0).toLowerCase())),
    () => Buffer.from(header+rowFor(0)+'extra'),
    () => Buffer.from(header+rowFor(0)+rowFor(1)),
  ])('rejects an invalid header, quoting, line termination, URL, code or final coverage', async makeBytes => {
    const bytes = makeBytes();
    await expect(fixture(bytes,1).read(1,null)).rejects.toBeInstanceOf(Error);
  });
  it('rejects missing expected rows and oversized groups', async () => {
    const f = fixture(csv(1),2);
    await expect(f.read(2,null)).rejects.toMatchObject({kind:'unavailable'});
    await expect(f.read(251,null)).rejects.toMatchObject({kind:'invalid'});
    await expect(f.read(0,null)).rejects.toMatchObject({kind:'invalid'});
  });
  it('requires a fresh staging export when its prior CSV has production-host links', async () => {
    const prod = csv(1);
    vi.stubEnv('WAAIIO_ENVIRONMENT','staging');
    vi.stubEnv('VERCEL_PROJECT_ID',STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',STAGING_SUPABASE_URL);
    await expect(fixture(prod,1).read(1,null)).rejects.toMatchObject({kind:'unavailable'});
    const result=await fixture(csv(1),1).read(1,null);
    expect(result.rows[0].url).toBe('https://staging.waaiio.com/m/TEST-BIZ/v/'+codeFor(0));
  });
});
