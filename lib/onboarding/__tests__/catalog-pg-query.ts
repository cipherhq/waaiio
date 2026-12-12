import type pg from 'pg';
export const pgFixtureErrors:Array<{table:string;message:string}>=[];
type FixtureResult={data:any;error:null|{code?:string;message:string}};
type Execute=(sql:string,values:unknown[])=>Promise<pg.QueryResult>;
const tables=new Set(['admin_onboarding_invites','businesses','countries','business_capabilities','admin_audit_logs','profiles','platform_settings','subscriptions','products','services','business_staff','service_addons']);
const jsonColumns=new Set(['metadata','details','consent_preferences','schedule','class_schedule','config']);
const identifier=(key:string)=>{if(!/^[a-z_][a-z0-9_]*$/.test(key))throw new Error('Unexpected fixture identifier');return key;};
export function pgTable(table:string,execute:Execute){
 if(!tables.has(table))throw new Error('Unexpected fixture table: '+table);
 let columns='*',mode='select',record:Record<string,unknown>={},conflict='',limit:number|undefined;
 const filters:Array<{sql:string;values:unknown[]}>=[],orders:string[]=[];
 const selected=(value:string)=>value==='*'?'*':value.split(',').map(v=>identifier(v.trim())).join(',');
 const run=async(single=false):Promise<FixtureResult>=>{
  try{
   const values:unknown[]=[];const bind=(v:unknown)=>{values.push(v);return '$'+values.length;};
   const entries=Object.entries(record).filter(([,v])=>v!==undefined).map(([key,value])=>[identifier(key),jsonColumns.has(key)&&value!==null?JSON.stringify(value):value] as const);
   let sql='';
   if(mode==='select')sql='SELECT '+columns+' FROM public.'+table;
   if(mode==='update')sql='UPDATE public.'+table+' SET '+entries.map(([key,v])=>key+'='+bind(v)).join(',');
   if(mode==='insert'||mode==='upsert'){
    sql='INSERT INTO public.'+table+'('+entries.map(([key])=>key).join(',')+') VALUES('+entries.map(([,v])=>bind(v)).join(',')+')';
    if(mode==='upsert')sql+=' ON CONFLICT('+conflict+') DO UPDATE SET '+entries.filter(([key])=>key!==conflict).map(([key])=>key+'=EXCLUDED.'+key).join(',');
   }
   if(filters.length)sql+=' WHERE '+filters.map(filter=>{let index=0;return filter.sql.replace(/\?/g,()=>bind(filter.values[index++]));}).join(' AND ');
   if(mode==='select'){if(orders.length)sql+=' ORDER BY '+orders.join(',');if(limit!==undefined)sql+=' LIMIT '+limit;}
   else sql+=' RETURNING '+columns;
   const result=await execute(sql,values);
   if(single&&result.rows.length!==1)return {data:null,error:{code:'PGRST116',message:'Expected one fixture row'}};
   return {data:single?result.rows[0]:result.rows,error:null};
  }catch(error){pgFixtureErrors.push({table,message:(error as Error).message});return {data:null,error:{message:(error as Error).message}};}
 };
 const chain={
  select(value='*'){columns=selected(value);return chain;},
  eq(key:string,value:unknown){filters.push({sql:identifier(key)+'=?',values:[value]});return chain;},
  neq(key:string,value:unknown){filters.push({sql:identifier(key)+'<>?',values:[value]});return chain;},
  is(key:string,value:unknown){if(value!==null)throw new Error('Unexpected fixture IS');filters.push({sql:identifier(key)+' IS NULL',values:[]});return chain;},
  or(value:string){const args:unknown[]=[];const clauses=value.split(',').map(part=>{const[key,op,...rest]=part.split('.');
   if(op==='is'&&rest.join('.')==='null')return identifier(key)+' IS NULL';if(op!=='eq')throw new Error('Unexpected fixture OR');
   args.push(rest.join('.'));return identifier(key)+'=?';});filters.push({sql:'('+clauses.join(' OR ')+')',values:args});return chain;},
  order(key:string,options?:{ascending?:boolean}){orders.push(identifier(key)+(options?.ascending===false?' DESC':' ASC'));return chain;},
  limit(value:number){if(!Number.isSafeInteger(value)||value<0||value>500)throw new Error('Fixture limit');limit=value;return chain;},
  update(value:Record<string,unknown>){record=value;mode='update';return chain;},
  insert(value:Record<string,unknown>){record=value;mode='insert';return chain;},
  upsert(value:Record<string,unknown>,options:{onConflict:string}){record=value;mode='upsert';conflict=identifier(options.onConflict);return chain;},
  single:()=>run(true),maybeSingle:async()=>{const result=await run();if(result.error)return result;return {...result,data:Array.isArray(result.data)?result.data[0]||null:result.data};},
  then(resolve?:(value:FixtureResult)=>unknown,reject?:(error:unknown)=>unknown){return run().then(resolve,reject);},
 };return chain;
}
