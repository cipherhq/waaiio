import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFArray, PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { buildVerifyUrl } from '../links';
import { parsePrintOptions, renderPrintLabels, type PrintOptions } from '../print-labels';

const options: PrintOptions = { size:'medium',layout:'sheet',paper:'a4',format:'pdf',count:250 };
const mm = (value:number) => value * 25.4 / 72;
const rows = (count:number) => Array.from({length:count}, (_,i) => {
  const code = 'ABCDEFGHIJKLMNOP' + String(i).padStart(8,'0');
  return {code,url:buildVerifyUrl('LONG-MERCHANT-ROUTING-CODE-123',code)};
});
afterEach(()=>vi.unstubAllEnvs());

function textOperators(doc:PDFDocument, pageIndex:number):string {
  const contents = doc.getPages()[pageIndex].node.Contents();
  if (!(contents instanceof PDFArray)) throw new Error('Missing PDF content array');
  return contents.asArray().map(ref=>{
    const stream=doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) throw new Error('Missing vector stream');
    return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
  }).join('\n');
}

describe('Verify physical print labels', () => {
  it.each([
    ['small','a4',35,45,25],
    ['medium','a4',50,60,12],
    ['large','a4',70,85,6],
    ['small','letter',35,45,25],
    ['medium','letter',50,60,12],
    ['large','letter',70,85,6],
  ] as const)('packs %s labels on %s sheets and renders individual actual-size pages',async(size,paper,w,h,capacity)=>{
    const content=rows(capacity+1);
    const sheet=await PDFDocument.load(await renderPrintLabels(content,{...options,size,paper},'visible'));
    expect(sheet.getPageCount()).toBe(2);
    expect(mm(sheet.getPage(0).getWidth())).toBeCloseTo(paper==='a4'?210:215.9,4);
    expect(mm(sheet.getPage(0).getHeight())).toBeCloseTo(paper==='a4'?297:279.4,4);
    const individual=await PDFDocument.load(await renderPrintLabels(content.slice(0,2),{...options,size,paper,layout:'individual'},'visible'));
    expect(individual.getPageCount()).toBe(2);
    for(const page of individual.getPages()){
      expect(mm(page.getWidth())).toBeCloseTo(w,4);expect(mm(page.getHeight())).toBeCloseTo(h,4);
    }
  });

  it('prints vector paths and the hidden or visible heading with manual code below the QR',async()=>{
    const content=rows(1);
    const hidden=await PDFDocument.load(await renderPrintLabels(content,{...options,size:'small',layout:'individual'},'hidden'));
    const visible=await PDFDocument.load(await renderPrintLabels(content,{...options,size:'small',layout:'individual'},'visible'));
    const hiddenOps=textOperators(hidden,0);
    const visibleOps=textOperators(visible,0);
    expect(hiddenOps).toContain(Buffer.from('Scratch to reveal').toString('hex').toUpperCase());
    expect(visibleOps).toContain(Buffer.from('Scan to verify').toString('hex').toUpperCase());
    expect(hiddenOps).toMatch(/\[2 2\] 0 d/);
    expect(visibleOps).not.toMatch(/\[2 2\] 0 d/);
    expect(hiddenOps).toContain(Buffer.from('ABCD-EFGH-IJKL').toString('hex').toUpperCase());
    expect(hiddenOps).toContain(Buffer.from('MNOP-0000-0000').toString('hex').toUpperCase());
    // Hundreds of vector dark runs, not a flattened external raster.
    expect(hiddenOps.match(/ m$/gm)?.length).toBeGreaterThan(100);
    expect(hiddenOps).not.toMatch(/\/Image/);
  });

  it('produces a single high-resolution QR image that decodes to the canonical verification URL',async()=>{
    const [row]=rows(1);
    const image=await renderPrintLabels([row],{...options,format:'png',count:1},'visible');
    const data=await sharp(image).ensureAlpha().raw().toBuffer({resolveWithObject:true});
    expect(data.info.width).toBeGreaterThan(300);
    expect(jsQR(new Uint8ClampedArray(data.data),data.info.width,data.info.height)?.data).toBe(row.url);
    expect([...data.data.subarray(0,4)]).toEqual([255,255,255,255]);
  });
  it.each(['sheet','individual'] as const)('keeps a worst-case bounded 250-label %s PDF below the private response limit',async(layout)=>{
    const pdf=await renderPrintLabels(rows(250),{...options,size:'small',layout},'hidden');
    expect(pdf.length).toBeLessThan(4_000_000);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(layout==='sheet'?10:250);
  },60_000);
  it('validates paper, count, format and layout without arbitrary row selection',()=>{
    expect(parsePrintOptions({...options})).toEqual(options);
    for(const invalid of [{count:251},{count:0},{count:1.5},{format:'png',count:2},{size:'custom'},{paper:'custom'},{layout:'custom'}]){
      expect(parsePrintOptions({...options,...invalid})).toBeNull();
    }
  });
});
