import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env.INVOICE_CREATE_676_TEST_DATABASE_URL;
if (!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_invoice_draft_create_676_test') throw new Error('Dedicated disposable M676 PG17 required');
const pool = new pg.Pool({connectionString:url,max:8});
type Fixture={owner:string,biz:string};
async function fixture():Promise<Fixture> {
  const owner=randomUUID(), biz=randomUUID();
  await pool.query('INSERT INTO auth.users(id,email) VALUES($1,$2)',[owner,`${owner}@example.invalid`]);
  await pool.query(`INSERT INTO businesses(id,name,slug,owner_id,address,city,neighborhood,phone,status,country_code,wa_method)
    VALUES($1,'Synthetic invoice',$2,$3,'1 Test','Test','Test','+1','active','NG','shared')`,[biz,`invoice-${biz}`,owner]);
  return {owner,biz};
}
const body=(f:Fixture,quantity=2,price=10)=>({business_id:f.biz,customer_name:'Synthetic Buyer',items:[{description:'Test line',quantity,unit_price:price}],tax_version:1});
async function authQuery(f:Fixture,sql:string,args:unknown[],role='authenticated',user=f.owner) {
  const c=await pool.connect();
  try { await c.query('BEGIN'); await c.query(`SET LOCAL ROLE ${role}`); await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
    const result=await c.query(sql,args); await c.query('COMMIT'); return result.rows[0]?.result;
  } catch(e) {await c.query('ROLLBACK');throw e;} finally{c.release();}
}
const issue=(f:Fixture,key:string,payload:unknown=body(f),replay=false)=>authQuery(f,'SELECT public.save_invoice_draft_once_676($1,$2,$3,$4) result',[f.biz,key,payload,replay]);
const count=async(f:Fixture)=>(await pool.query(`SELECT (SELECT count(*)::int FROM invoices WHERE business_id=$1) invoices,
  (SELECT count(*)::int FROM invoice_items i JOIN invoices v ON v.id=i.invoice_id WHERE v.business_id=$1) items,
  (SELECT count(*)::int FROM private.invoice_draft_create_receipts_676 WHERE business_id=$1) receipts`,[f.biz])).rows[0];
afterAll(()=>pool.end());

describe('M676 full-replay invoice draft operation identity',()=>{
  it('creates one existing M533 tax-authoritative invoice and exact same-key replay',async()=>{
    const f=await fixture(),key=randomUUID();const a=await issue(f,key),b=await issue(f,key);
    expect(a).toMatchObject({outcome:'created',request_id:key,replayed:false,invoice:{business_id:f.biz,total_amount:20,status:'draft'}});
    expect(b).toMatchObject({outcome:'created',request_id:key,replayed:true,invoice:{id:a.invoice.id,reference_code:a.invoice.reference_code,total_amount:20}});
    expect(await count(f)).toEqual({invoices:1,items:1,receipts:1});
  });
  it('two simultaneous identical submissions and lost-ack replay share one invoice',async()=>{
    const f=await fixture(),key=randomUUID();const [a,b]=await Promise.all([issue(f,key),issue(f,key)]);
    expect(a.invoice.id).toBe(b.invoice.id);expect([a.replayed,b.replayed].sort()).toEqual([false,true]);
    expect((await issue(f,key)).invoice.id).toBe(a.invoice.id);expect(await count(f)).toEqual({invoices:1,items:1,receipts:1});
  });
  it('concurrent different payload same key conflicts, no last write or second invoice',async()=>{
    const f=await fixture(),key=randomUUID();const results=await Promise.all([issue(f,key),issue(f,key,body(f,3))]);
    expect(results.map(x=>x.outcome).sort()).toEqual(['conflict','created']);expect(await count(f)).toEqual({invoices:1,items:1,receipts:1});
  });
  it('same content different deliberate operation keys creates two separate invoices',async()=>{
    const f=await fixture();const a=await issue(f,randomUUID()),b=await issue(f,randomUUID());
    expect(a.invoice.id).not.toBe(b.invoice.id);expect(await count(f)).toEqual({invoices:2,items:2,receipts:2});
  });
  it('same opaque key in different businesses is isolated',async()=>{
    const a=await fixture(),b=await fixture(),key=randomUUID();const left=await issue(a,key),right=await issue(b,key);
    expect(left.invoice.id).not.toBe(right.invoice.id);expect(await count(a)).toEqual({invoices:1,items:1,receipts:1});expect(await count(b)).toEqual({invoices:1,items:1,receipts:1});
  });
  it('lookup is safe minimal identity and absence is unresolved, not no-commit',async()=>{
    const f=await fixture(),key=randomUUID();expect(await issue(f,key,null,true)).toEqual({outcome:'unresolved',request_id:key});
    const a=await issue(f,key);const found=await issue(f,key,null,true);
    expect(found).toEqual({outcome:'created',request_id:key,replayed:true,invoice:{id:a.invoice.id,business_id:f.biz,reference_code:a.invoice.reference_code,status:'draft'}});
  });
  it('quota replay-only missing key cannot create, completed same body still reconciles, changed conflicts',async()=>{
    const f=await fixture(),key=randomUUID();expect(await issue(f,key,body(f),true)).toMatchObject({outcome:'unresolved'});expect(await count(f)).toEqual({invoices:0,items:0,receipts:0});
    const a=await issue(f,key);expect((await issue(f,key,body(f),true)).invoice.id).toBe(a.invoice.id);
    expect(await issue(f,key,body(f,3),true)).toMatchObject({outcome:'conflict'});
  });
  it('locked lookup waits for admitted creator and returns committed same identity',async()=>{
    const f=await fixture(),key=randomUUID(),c=await pool.connect();
    try{await c.query('BEGIN');await c.query('SET LOCAL ROLE authenticated');await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[f.owner]);
      const made=(await c.query('SELECT public.save_invoice_draft_once_676($1,$2,$3,false) result',[f.biz,key,body(f)])).rows[0].result;
      let done=false;const pending=issue(f,key,body(f),true).then(r=>{done=true;return r;});
      await new Promise(r=>setTimeout(r,60));expect(done).toBe(false);await c.query('COMMIT');expect((await pending).invoice.id).toBe(made.invoice.id);
    }finally{await c.query('ROLLBACK');c.release();}
  });
  it('deterministic validation refusal is terminal and fresh corrected intent works',async()=>{
    const f=await fixture(),key=randomUUID(),invalid=body(f,-1);expect(await issue(f,key,invalid)).toEqual({outcome:'validation_rejected',request_id:key});
    expect(await count(f)).toEqual({invoices:0,items:0,receipts:1});expect(await issue(f,key,invalid)).toMatchObject({outcome:'validation_rejected'});
    expect(await issue(f,key)).toMatchObject({outcome:'conflict'});expect(await issue(f,randomUUID())).toMatchObject({outcome:'created'});
  });
  it('non-allowlisted validation failure remains unresolved without receipt/invoice',async()=>{
    const f=await fixture(),key=randomUUID();await expect(issue(f,key,{...body(f),customer_profile_id:randomUUID()})).rejects.toThrow('customer_profile_forbidden');
    expect(await count(f)).toEqual({invoices:0,items:0,receipts:0});expect(await issue(f,key,null,true)).toMatchObject({outcome:'unresolved'});
  });
  it('outer transaction rollback removes both created receipt and invoice/items',async()=>{
    const f=await fixture(),key=randomUUID(),c=await pool.connect();try{await c.query('BEGIN');await c.query('SET LOCAL ROLE authenticated');await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[f.owner]);
      await c.query('SELECT public.save_invoice_draft_once_676($1,$2,$3,false)',[f.biz,key,body(f)]);await c.query('ROLLBACK');
    }finally{c.release();}expect(await count(f)).toEqual({invoices:0,items:0,receipts:0});expect(await issue(f,key)).toMatchObject({outcome:'created'});
  });
  it('receipt insert failure rolls back an otherwise successful canonical invoice save',async()=>{
    const f=await fixture(),key=randomUUID();
    await pool.query(`CREATE FUNCTION private.test_receipt_failure_676() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic receipt failure';END$$;
      CREATE TRIGGER test_receipt_failure_676 BEFORE INSERT ON private.invoice_draft_create_receipts_676 FOR EACH ROW EXECUTE FUNCTION private.test_receipt_failure_676()`);
    try{await expect(issue(f,key)).rejects.toThrow('synthetic receipt failure');expect(await count(f)).toEqual({invoices:0,items:0,receipts:0});}
    finally{await pool.query('DROP TRIGGER test_receipt_failure_676 ON private.invoice_draft_create_receipts_676; DROP FUNCTION private.test_receipt_failure_676()');}
    expect(await issue(f,key)).toMatchObject({outcome:'created'});
  });
  it('owner change raced before SHARE lock cannot admit the former owner',async()=>{
    const f=await fixture(),newOwner=await fixture(),key=randomUUID(),c=await pool.connect();
    try{await c.query('BEGIN');await c.query('UPDATE businesses SET owner_id=$2 WHERE id=$1',[f.biz,newOwner.owner]);
      const pending=issue(f,key).then(()=>false,e=>String(e).includes('invoice_creation_forbidden'));
      await new Promise(r=>setTimeout(r,60));await c.query('COMMIT');expect(await pending).toBe(true);
    }finally{await c.query('ROLLBACK');c.release();}
    expect(await count(f)).toEqual({invoices:0,items:0,receipts:0});
  });
  it('current draft edit and soft cancellation remain; replay shows current row without rewrite',async()=>{
    const f=await fixture(),key=randomUUID(),a=await issue(f,key);
    await authQuery(f,'SELECT public.save_invoice_tax_980($1,$2,$3) result',[f.biz,a.invoice.id,body(f,4)]);
    await pool.query("UPDATE invoices SET status='cancelled' WHERE id=$1",[a.invoice.id]);
    expect((await issue(f,key)).invoice).toMatchObject({id:a.invoice.id,total_amount:40,status:'cancelled'});expect(await count(f)).toEqual({invoices:1,items:1,receipts:1});
  });
  it('missing invoice tombstone and changed reference do not reopen the operation',async()=>{
    const f=await fixture(),key=randomUUID(),a=await issue(f,key);await pool.query('UPDATE invoices SET reference_code=$2 WHERE id=$1',[a.invoice.id,`X-${randomUUID().slice(0,6)}`]);
    expect(await issue(f,key)).toMatchObject({outcome:'missing'});await pool.query('DELETE FROM invoices WHERE id=$1',[a.invoice.id]);
    expect(await issue(f,key)).toMatchObject({outcome:'missing'});expect(await count(f)).toEqual({invoices:0,items:0,receipts:1});
    expect((await pool.query("SELECT count(*)::int n FROM pg_constraint WHERE conrelid='private.invoice_draft_create_receipts_676'::regclass AND contype='f'")).rows[0].n).toBe(0);
  });
  it('replay never changes an already paid invoice or creates a second invoice',async()=>{
    const f=await fixture(),key=randomUUID(),a=await issue(f,key);
    await pool.query("UPDATE invoices SET status='paid',amount_paid=total_amount,token='synthetic-paid-invoice-token',token_expires_at=now()+interval '1 day' WHERE id=$1",[a.invoice.id]);
    const replay=(await issue(f,key)).invoice;expect(replay).toMatchObject({id:a.invoice.id,status:'paid',amount_paid:20});expect(replay).not.toHaveProperty('token');expect(replay).not.toHaveProperty('token_expires_at');expect(await count(f)).toEqual({invoices:1,items:1,receipts:1});
  });
  it('existing tax authority prevents moving the original invoice across businesses; replay remains exact',async()=>{
    const from=await fixture(),to=await fixture(),key=randomUUID(),a=await issue(from,key);
    await expect(pool.query('UPDATE invoices SET business_id=$2 WHERE id=$1',[a.invoice.id,to.biz])).rejects.toThrow('tax_business_immutable');
    expect((await issue(from,key)).invoice.id).toBe(a.invoice.id);expect(await count(from)).toEqual({invoices:1,items:1,receipts:1});
    expect(await count(to)).toEqual({invoices:0,items:0,receipts:0});
  });
  it('foreign, anonymous and service role cannot use scoped creation authority or receipts',async()=>{
    const f=await fixture(),other=await fixture(),key=randomUUID();
    const sql='SELECT public.save_invoice_draft_once_676($1,$2,$3,false) result';
    await expect(authQuery(f,sql,[f.biz,key,body(f)],'authenticated',other.owner)).rejects.toThrow('invoice_creation_forbidden');
    for(const role of ['anon','service_role']) await expect(authQuery(f,sql,[f.biz,key,body(f)],role)).rejects.toThrow(/permission denied/);
    for(const role of ['authenticated','anon','service_role']) await expect(authQuery(f,'SELECT * FROM private.invoice_draft_create_receipts_676',[],role)).rejects.toThrow(/permission denied/);
    expect(await count(f)).toEqual({invoices:0,items:0,receipts:0});
  });
  it('new current owner scope supersedes former owner and matches original invoice identity',async()=>{
    const f=await fixture(),newOwner=await fixture(),key=randomUUID(),a=await issue(f,key);
    await pool.query('UPDATE businesses SET owner_id=$2 WHERE id=$1',[f.biz,newOwner.owner]);
    await expect(issue(f,key)).rejects.toThrow('invoice_creation_forbidden');
    expect((await issue({...f,owner:newOwner.owner},key)).invoice.id).toBe(a.invoice.id);
  });
  it('old unkeyed canonical save still creates deliberately distinct invoices and no receipts',async()=>{
    const f=await fixture();const sql='SELECT public.save_invoice_tax_980($1,NULL,$2) result';
    const a=await authQuery(f,sql,[f.biz,body(f)]),b=await authQuery(f,sql,[f.biz,body(f)]);expect(a.id).not.toBe(b.id);
    expect(await count(f)).toEqual({invoices:2,items:2,receipts:0});
  });
  it('used history refuses rollback and no original authority grants are widened',async()=>{
    const f=await fixture();await issue(f,randomUUID());const c=await pool.connect();
    try{await expect(c.query(readFileSync('docs/ops/676-invoice-draft-create-receipt-rollback.sql','utf8'))).rejects.toThrow('history must be preserved');await c.query('ROLLBACK');}
    finally{c.release();}
    expect((await pool.query("SELECT has_function_privilege('authenticated','public.save_invoice_tax_980(uuid,uuid,jsonb)','EXECUTE') AS a,has_function_privilege('service_role','public.save_invoice_tax_980(uuid,uuid,jsonb)','EXECUTE') AS s")).rows[0]).toEqual({a:true,s:false});
  });
});
