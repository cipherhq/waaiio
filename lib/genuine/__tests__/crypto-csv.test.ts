import { createHash, randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  process.env.PROMO_HMAC_KEY = 'promo-key-mock-only-0000000000000';
  process.env.GENUINE_CODE_HMAC_KEY = 'genuine-code-key-mock-only-000000';
  process.env.GENUINE_PHONE_HMAC_KEY = 'genuine-phone-key-mock-only-00000';
});
import { codeHashes, decryptVerifyItem, encryptedRow, generateVerifyRows, hashGenuinePhone } from '../crypto';
import { restoreHash, saveHash } from '../hash-checkpoint';
import { readImportChunk, readDiscardChunk } from '../csv';
import type { VerifyStorage } from '../storage';
import { productLineArgs } from '../service';

function source(data: Buffer): VerifyStorage {
  return { range: vi.fn(async (_bucket, _path, _identity, start, end) => data.subarray(start, end + 1)) } as unknown as VerifyStorage;
}

describe('Verify cryptographic checkpoints', () => {
  it.each([1, 63, 64, 65, 128, 4097, 1024 * 1024 + 17])('resumes SHA256 for %s bytes exactly', length => {
    const bytes = randomBytes(length);
    let hash = restoreHash(0, null);
    let offset = 0;
    while (length - offset > 64) {
      const count = Math.min(128, Math.floor((length - offset - 1) / 64) * 64);
      hash.update(bytes.subarray(offset, offset + count));
      offset += count;
      const state = saveHash(hash, offset);
      expect(state).toMatch(/^[0-9a-f]{64}$/);
      hash.clean();
      hash = restoreHash(offset, state);
    }
    hash.update(bytes.subarray(offset));
    expect(Buffer.from(hash.digest()).toString('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
  it('rejects unaligned checkpoint and malformed state', () => {
    const hash = restoreHash(0, null);
    hash.update(Buffer.from('A'));
    expect(() => saveHash(hash, 1)).toThrow();
    expect(() => restoreHash(63, '0'.repeat(64))).toThrow();
    expect(() => restoreHash(64, 'secret')).toThrow();
  });
  it('separates item, phone and unchanged promo domains and refuses plaintext/tampering', () => {
    const normalized = 'ABCD23456789';
    const row = encryptedRow(normalized, 1);
    expect(row.item_hash).not.toBe(row.promo_hash);
    expect(row.item_hash).not.toBe(hashGenuinePhone('+12025550123'));
    expect(row.encrypted_code).not.toContain(normalized);
    expect(decryptVerifyItem(row)).toBe(normalized);
    expect(() => decryptVerifyItem({ ...row, encrypted_code: normalized })).toThrow();
    expect(() => decryptVerifyItem({ ...row, display_suffix: '0000' })).toThrow();
    expect(() => decryptVerifyItem({ ...row, item_hash: '0'.repeat(64) })).toThrow();
    expect(codeHashes('ab-cd 2345.6789', 9).item_hash).toBe(row.item_hash);
  });
  it('generates bounded rows with random 16-character bodies and a digit', () => {
    const rows = generateVerifyRows(1000, 2000);
    expect(rows).toHaveLength(1000);
    expect(new Set(rows.map(row => row.item_hash)).size).toBe(1000);
    expect(rows.every(row => /^[A-Z0-9]{16}$/.test(decryptVerifyItem(row)) && /\d/.test(decryptVerifyItem(row)))).toBe(true);
    expect(rows[0].row_number).toBe(2001);
  });
  it('fails closed when an independent credential is missing or reused', () => {
    const original = process.env.GENUINE_PHONE_HMAC_KEY;
    try {
      delete process.env.GENUINE_PHONE_HMAC_KEY;
      expect(() => codeHashes('ABCD23456789', 1)).toThrow();
      process.env.GENUINE_PHONE_HMAC_KEY = process.env.GENUINE_CODE_HMAC_KEY;
      expect(() => codeHashes('ABCD23456789', 1)).toThrow();
    } finally { process.env.GENUINE_PHONE_HMAC_KEY = original; }
  });
});

describe('bounded CSV reader', () => {
  it('resumes exact byte/row cursor across quoted multiline CRLF, BOM and normalization', async () => {
    const data = Buffer.from('\ufeff"code"\r\n"ABC-234\r\n5678"\r\nXYZ987654321\r\n"bad"\n');
    const identity = { bytes: data.length, version: '"v1"' };
    const store = source(data);
    const first = await readImportChunk(store, 'source', identity, 0, 0, 1);
    expect(first.rows).toEqual([{ row: 1, code: 'ABC2345678' }]);
    const second = await readImportChunk(store, 'source', identity, first.nextByte, 1, 1);
    expect(second.rows).toEqual([{ row: 2, code: 'XYZ987654321' }]);
    const third = await readImportChunk(store, 'source', identity, second.nextByte, 2);
    expect(third.rows).toEqual([{ row: 3, code: null, reason: 'invalid_code' }]);
    expect(third.eof).toBe(true);
    expect(third.nextByte).toBe(data.length);
  });
  it('reports malformed rows without retaining their original text', async () => {
    const data = Buffer.from('code\nsecret-value,other\nAB23456789\n' + 'Z'.repeat(257) + '\n');
    const result = await readImportChunk(source(data), 'source', { bytes: data.length, version: 'v' }, 0, 0);
    expect(result.rows).toEqual([
      { row: 1, code: null, reason: 'invalid_csv' },
      { row: 2, code: 'AB23456789' },
      { row: 3, code: null, reason: 'invalid_csv' },
    ]);
    expect(JSON.stringify(result)).not.toContain('secret-value');
  });
  it('discards oversized well-delimited records using bounded reads and resumes exact ordinals',async()=>{
    const data=Buffer.from('code\n"'+ 'X'.repeat(1024*1024+19)+'"\nwrong\nABC234567890\n');
    const id={bytes:data.length,version:'v'};
    const store=source(data);
    const header=await readImportChunk(store,'source',id,0,0,1);
    expect(header).toMatchObject({rows:[],nextByte:5});
    let progress=(await readImportChunk(store,'source',id,header.nextByte,0,1)).discard!;
    expect(progress).toMatchObject({recordStart:5,expectedOffset:5,expectedState:null,parserState:'quoted',boundary:false});
    expect(JSON.stringify(progress)).not.toContain('XXXXX');
    while(!progress.boundary){
      progress=(await readDiscardChunk(store,'source',id,progress.recordStart,progress.nextOffset,progress.parserState,Infinity))!;
    }
    const next=await readImportChunk(store,'source',id,progress.nextOffset,1);
    expect(next.rows).toEqual([{row:2,code:null,reason:'invalid_code'},{row:3,code:'ABC234567890'}]);
    expect(next.eof).toBe(true);
  });
  it('reports an unclosed quoted record through terminal discard after committing earlier known rows',async()=>{
    const data=Buffer.from('code\nwrong\n"unterminated\nmore');
    const id={bytes:data.length,version:'v'};
    const first=await readImportChunk(source(data),'source',id,0,0);
    expect(first.rows).toEqual([{row:1,code:null,reason:'invalid_code'}]);
    const next=await readImportChunk(source(data),'source',id,first.nextByte,1);
    expect(next).toMatchObject({rows:[],nextByte:first.nextByte,discard:{
      recordStart:first.nextByte,expectedOffset:first.nextByte,nextOffset:data.length,parserState:'quoted',terminalStructure:true,boundary:false,
    }});
  });
  it('resumes across bounded artificial lease deadlines without rereading the discarded prefix',async()=>{
    const data=Buffer.from('code\nwrong\n'+ 'X'.repeat(2*1024*1024)+'\nABC234567890\n');
    const id={bytes:data.length,version:'v'};
    let now=0;const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
    const store=source(data);
    const range=store.range.bind(store);
    const offsets:number[]=[];
    store.range=async(...args)=>{now+=10;offsets.push(args[3]);return range(...args);};
    try{
      const first=await readImportChunk(store,'source',id,0,0,1000,25);
      expect(first.rows).toEqual([{row:1,code:null,reason:'invalid_code'}]);
      expect(first.nextByte).toBe(Buffer.byteLength('code\nwrong\n'));
      let checkpoint=(await readImportChunk(store,'source',id,first.nextByte,1,1000,now+25)).discard!;
      const recordStart=checkpoint.recordStart;
      let leases=0;
      while(!checkpoint.boundary){
        const before=checkpoint.nextOffset;
        checkpoint=(await readDiscardChunk(store,'source',id,recordStart,before,checkpoint.parserState,now+25))!;
        expect(checkpoint.expectedOffset).toBe(before);
        expect(checkpoint.nextOffset).toBeGreaterThan(before);
        leases++;
      }
      expect(leases).toBeGreaterThan(1);
      const next=await readImportChunk(store,'source',id,checkpoint.nextOffset,2,1000,Infinity);
      expect(next.rows).toEqual([{row:3,code:'ABC234567890'}]);
      expect(offsets.filter(value=>value===recordStart)).toHaveLength(1);
    }finally{clock.mockRestore();}
  });
  it.each([true,false])('resolves a persisted CR with exactly one byte, CRLF=%s',async(lf)=>{
    const header='code\n';
    const record='Z'.repeat(256*1024-1)+'\r';
    const data=Buffer.from(header+record+(lf?'\n':'')+'ABC234567890\n');
    const id={bytes:data.length,version:'v'};
    const store=source(data);
    const initial=await readImportChunk(store,'source',id,0,0);
    expect(initial.nextByte).toBe(header.length);
    const partial=(await readImportChunk(store,'source',id,header.length,0)).discard!;
    expect(partial.parserState).toBe('cr');
    const done=await readDiscardChunk(store,'source',id,partial.recordStart,partial.nextOffset,'cr',Infinity);
    expect(done).toMatchObject({boundary:true,nextOffset:partial.nextOffset+(lf?1:0)});
    const following=await readImportChunk(store,'source',id,done!.nextOffset,1);
    expect(following.rows).toEqual([{row:2,code:'ABC234567890'}]);
  });
  it('rejects unsupported header, empty data reports no code rows, bare CR is resumed', async () => {
    const bad = Buffer.from('wrong\nABC23456789');
    expect((await readImportChunk(source(bad), 'source', { bytes: bad.length, version: 'v' }, 0, 0)).headerInvalid).toBe(true);
    const empty = Buffer.from('code\r\n');
    expect(await readImportChunk(source(empty), 'source', { bytes: empty.length, version: 'v' }, 0, 0)).toMatchObject({ rows: [], eof: true });
    const data = Buffer.from('code\rABC23456789\rDEF23456789\r');
    const id = { bytes: data.length, version: 'v' };
    const first = await readImportChunk(source(data), 'source', id, 0, 0, 1);
    expect(first.rows[0].code).toBe('ABC23456789');
    const next = await readImportChunk(source(data), 'source', id, first.nextByte, 1);
    expect(next.rows[0].code).toBe('DEF23456789');
    expect(next.eof).toBe(true);
  });
});

describe('product line input', () => {
  const base = { product_name: 'Product', code_placement: 'visible', age_check: true };
  it('explicit month precision computes month-end without timezone or inferred age', () => {
    expect(productLineArgs({ ...base, best_before: '2028-02', best_before_precision: 'month' }))
      .toMatchObject({ p_best_before: '2028-02-29', p_precision: 'month', p_age: true, p_threshold: null, p_placement: 'visible' });
    expect(productLineArgs({ ...base, best_before: '2027-02', best_before_precision: 'month' }).p_best_before).toBe('2027-02-28');
  });
  it('rejects invalid dates, threshold and empty or multiline details', () => {
    expect(() => productLineArgs({ ...base, made_on: '2026-02-30' })).toThrow();
    expect(() => productLineArgs({ ...base, flag_threshold: 1 })).toThrow();
    expect(() => productLineArgs({ ...base, product_name: 'bad\nname' })).toThrow();
  });
});
