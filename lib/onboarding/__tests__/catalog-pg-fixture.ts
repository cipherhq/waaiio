import {lifecycleDDL} from './catalog-lifecycle-schema';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
const rootUrl=process.env.TEST_DATABASE_URL;
export const adminId='10000000-0000-4000-8000-000000000001',owner='10000000-0000-4000-8000-000000000002',
 stranger='10000000-0000-4000-8000-000000000003',business='20000000-0000-4000-8000-000000000001',
 otherBusiness='20000000-0000-4000-8000-000000000002',invite='30000000-0000-4000-8000-000000000001';
let pool:pg.Pool,control:pg.Client;
const database='catalog_routes_'+randomUUID().replaceAll('-','');
export const getPool=()=>pool;
export async function setupCatalogDatabase(){
    const url = new URL(rootUrl!);
    if (!['127.0.0.1','localhost','::1','[::1]'].includes(url.hostname)) throw new Error('Disposable local PostgreSQL required');
    control = new pg.Client({ connectionString: rootUrl });
    await control.connect();
    for (const role of ['anon','authenticated','service_role']) {
      await control.query(`DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${role}') THEN CREATE ROLE ${role} NOLOGIN ${role === 'service_role' ? 'BYPASSRLS' : ''}; END IF; END $$;`);
    }
    await control.query('CREATE DATABASE ' + database);
    url.pathname = '/' + database;
    pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
    await pool.query(`
      CREATE SCHEMA auth; CREATE SCHEMA private;
      GRANT USAGE ON SCHEMA public,auth,private TO anon,authenticated,service_role;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'
      $$;
    `.replace("SELECT NULLIF(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'",
      "SELECT (NULLIF(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid"));
    await pool.query(`
      CREATE TYPE public.subscription_tier AS ENUM('free','growth','business');
      CREATE TABLE public.profiles(id uuid PRIMARY KEY);
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE TABLE public.countries(code text PRIMARY KEY,currency_code text NOT NULL);
      CREATE TABLE public.businesses(id uuid PRIMARY KEY,owner_id uuid NOT NULL,country_code text,status text NOT NULL);
      CREATE TABLE public.business_staff(id uuid PRIMARY KEY,business_id uuid,is_active boolean,is_rider boolean DEFAULT false);
      CREATE TABLE public.admin_audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid REFERENCES public.profiles(id),
        action text,entity_type text,entity_id uuid,details jsonb);
      CREATE FUNCTION public.update_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    `);
    const base = readFileSync('supabase/migrations/002_multi_industry.sql','utf8');
    for (const table of ['products','services']) {
      const ddl = base.match(new RegExp('CREATE TABLE public\\.'+table+' \\([\\s\\S]*?\\n\\);'))![0];
      await pool.query(ddl);
    }
    await pool.query(readFileSync('supabase/migrations/024_service_enhancements.sql','utf8'));
    await pool.query(`
      ALTER TABLE public.services ADD COLUMN available_days text[] DEFAULT '{}',
        ADD COLUMN available_from time, ADD COLUMN available_to time,
        ADD COLUMN staff_ids uuid[] DEFAULT '{}', ADD COLUMN requires_staff boolean DEFAULT false,
        ADD COLUMN buffer_minutes integer DEFAULT 0, ADD COLUMN deleted_at timestamptz;
      ALTER TABLE public.products ADD COLUMN deleted_at timestamptz;
    `);
    await pool.query(readFileSync('supabase/migrations/429_admin_assisted_onboarding.sql','utf8'));
    await pool.query(`
      GRANT SELECT ON public.businesses,public.countries,public.business_staff TO authenticated,service_role;
      -- Existing staging service_role UPDATE privilege is required by FOR UPDATE.
      GRANT UPDATE ON public.businesses TO service_role;
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.products,public.services TO authenticated,service_role;
      GRANT SELECT,INSERT,UPDATE,DELETE ON public.admin_audit_logs TO service_role;
      ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.services ENABLE ROW LEVEL SECURITY;
      CREATE POLICY owner_products ON public.products FOR ALL TO authenticated
        USING(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()))
        WITH CHECK(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()));
      CREATE POLICY owner_services ON public.services FOR ALL TO authenticated
        USING(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()))
        WITH CHECK(business_id IN(SELECT id FROM public.businesses WHERE owner_id=auth.uid()));
    `);
    await pool.query(readFileSync('supabase/migrations/615_onboarding_catalog_import.sql','utf8'));
    await pool.query(readFileSync('supabase/migrations/657_service_categories.sql','utf8'));

    await pool.query("CREATE TABLE public.business_capabilities(business_id uuid,capability text,is_enabled boolean); GRANT SELECT ON public.business_capabilities TO service_role;");
}
export async function seedCatalogDatabase(){
    await pool.query('TRUNCATE public.admin_onboarding_invites,public.products,public.services,public.admin_audit_logs,public.business_staff,public.businesses,public.profiles,auth.users,public.countries CASCADE');
    await pool.query("INSERT INTO public.countries VALUES('US','USD')");
    for (const id of [adminId,owner,stranger]) { await pool.query('INSERT INTO public.profiles(id) VALUES($1)',[id]); await pool.query('INSERT INTO auth.users VALUES($1)',[id]); }
    await pool.query("INSERT INTO public.businesses(id,owner_id,country_code,status) VALUES($1,$2,'US','pending'),($3,$4,'US','active')",[business,owner,otherBusiness,stranger]);
    await pool.query(`INSERT INTO public.admin_onboarding_invites(id,created_by_admin_id,target_email,target_user_id,business_id,status,request_key)
      VALUES($1,$2,'fixture@example.test',$3,$4,'customer_action_required',$5)`,[invite,adminId,owner,business,randomUUID()]);

 await pool.query("TRUNCATE public.business_capabilities");
 await pool.query("INSERT INTO public.business_capabilities VALUES($1,'ordering',true),($1,'scheduling',true)",[business]);
}
export async function closeCatalogDatabase(){if(pool)await pool.end();if(control){await control.query('DROP DATABASE IF EXISTS '+database);await control.end();}}
export async function serviceQuery(sql:string,values:unknown[]=[]){
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query('SET LOCAL ROLE service_role');
 await c.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:adminId,role:'service_role'})]);
 const result=await c.query(sql,values);await c.query('COMMIT');return result;
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}

export async function authenticatedQuery(subject:string,sql:string,values:unknown[]=[]){
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query('SET LOCAL ROLE authenticated');
 await c.query("SELECT set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:subject,role:'authenticated'})]);
 const result=await c.query(sql,values);await c.query('COMMIT');return result;
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}
export async function extendCatalogLifecycleFixture(){await pool.query(lifecycleDDL);}
