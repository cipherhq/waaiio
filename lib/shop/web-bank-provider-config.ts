import type { SupabaseClient } from '@supabase/supabase-js';
import { classifyBusinessPaymentCredential } from '@/lib/payments/saved-card-compat';
export type ManagedGateway='paystack'|'stripe';

/** Offline, coordinator-verified identifiers only. Real authentication is rechecked before dispatch. */
export function verifiedProviderConfig(gateway: ManagedGateway, key: string): {id:string;live:boolean}|null {
  try {
    const config=JSON.parse(process.env.WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS || '{}')[gateway]?.[key];
    if (!config || typeof config.id !== 'string' || typeof config.live !== 'boolean') return null;
    const valid=gateway==='paystack' ? /^[1-9][0-9]{0,14}$/.test(config.id) : /^acct_[A-Za-z0-9]+$/.test(config.id);
    return valid ? config : null;
  } catch { return null; }
}
/** Only open managed admission for a route whose provider identity is explicitly configured. Existing ordinary checkout remains available otherwise. */
export async function managedProviderConfigured(service:SupabaseClient,businessId:string,gateway:string):Promise<boolean>{
  if(gateway!=='paystack'&&gateway!=='stripe')return false;
  const {classification,credential}=await classifyBusinessPaymentCredential(service,businessId);
  if(classification==='error')throw new Error('Managed payment credential unavailable');
  if(classification==='ambiguous'||(credential&&credential.gateway!==gateway))return false;
  if(gateway==='stripe'&&classification==='byo')return false;
  if(classification==='connect'||classification==='byo')return !!credential&&!!verifiedProviderConfig(gateway,credential.id);
  if(!verifiedProviderConfig(gateway,'platform'))return false;
  if(classification==='platform_subaccount')return gateway==='paystack';
  const {data,error}=await service.from('businesses').select('payout_mode').eq('id',businessId).maybeSingle();
  if(error)throw new Error('Managed payout route unavailable');
  if(data?.payout_mode==='platform_managed')return true;
  if(data?.payout_mode!=='direct_split')return false;
  const payout=await service.from('payout_accounts').select('gateway,subaccount_code,stripe_account_id').eq('business_id',businessId).eq('is_active',true).maybeSingle();
  if(payout.error)throw new Error('Managed payout route unavailable');
  return !!payout.data&&(payout.data.gateway||'paystack')===gateway&&!!(gateway==='paystack'?payout.data.subaccount_code:payout.data.stripe_account_id);
}
