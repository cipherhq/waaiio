// @vitest-environment jsdom
import { afterEach,beforeEach,describe,it,expect,vi } from 'vitest';
import { cleanup,fireEvent,render,screen,waitFor,act } from '@testing-library/react';
import type { ReactNode } from 'react';
const f=vi.hoisted(()=>({from:vi.fn(),cancel:vi.fn(),bodies:[] as any[]}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:vi.fn()}),useSearchParams:()=>new URLSearchParams()}));
vi.mock('next/link',()=>({default:({children}:{children:ReactNode})=><>{children}</>}));
vi.mock('@/components/dashboard/DashboardProvider', async () => {
  // S10: AccountTab now reads useTierRequirements; return the built-in constant (inert default).
  const { CAPABILITY_TIER_REQUIREMENTS } = await vi.importActual<typeof import('@/shared/capabilities')>('@/shared/capabilities');
  return { useCapabilities: () => ({}), useTierRequirements: () => CAPABILITY_TIER_REQUIREMENTS };
});
// Re-authentication itself is unchanged; this fixture represents its successful callback.
vi.mock('@/components/dashboard/ReAuthModal',()=>({ReAuthModal:({open,onConfirm,onClose}:any)=>open?<button onClick={async()=>{await onConfirm();onClose();}}>Password verified</button>:null}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>({from:f.from,auth:{mfa:{listFactors:async()=>({data:{totp:[]},error:null})}}})}));
import { AccountTab } from '@/app/dashboard/settings/tabs/AccountTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';
const props:SettingsTabProps={business:{id:'business-one',subscription_tier:'growth',country_code:'NG'} as any,capabilities:[],country:'NG',curr:'NGN',saving:false,setSaving:vi.fn(),saved:false,setSaved:vi.fn(),openSections:['plan'],toggleSection:vi.fn()};
beforeEach(()=>{f.from.mockReset().mockImplementation(()=>{throw Error('Unexpected browser database access');});f.cancel.mockReset().mockResolvedValue(Response.json({downgraded:true}));f.bodies=[];vi.stubGlobal('confirm',vi.fn(()=>true));vi.stubGlobal('fetch',vi.fn(async(input:any,init:any)=>{const url=String(input);if(url==='/api/subscriptions/cancel'){f.bodies.push(JSON.parse(init.body));return f.cancel();}if(url.startsWith('/api/settings/whatsapp-channel'))return Response.json({});if(url==='/api/account/consent')return Response.json({consent:{marketing_emails:false,analytics:false,ai_processing:true}});throw Error('Unexpected fetch '+url);}));});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();});
async function submit(){fireEvent.click(await screen.findByRole('button',{name:'Downgrade to Free'}));fireEvent.click(await screen.findByRole('button',{name:'Password verified'}));}
describe('rendered owner downgrade UI',()=>{
 it('commits only through server and shows completed state',async()=>{render(<AccountTab {...props}/>);await submit();await screen.findByText('Downgraded to Free plan successfully.');expect(f.from).not.toHaveBeenCalled();expect(f.bodies[0]).toMatchObject({businessId:'business-one'});expect(f.bodies[0].operationId).toMatch(/^[a-f0-9-]{36}$/);});
 it('shows provider warning alongside successful local downgrade',async()=>{f.cancel.mockResolvedValue(Response.json({downgraded:true,provider_warning:'Provider cancellation could not be confirmed.'}));render(<AccountTab {...props}/>);await submit();await screen.findByText('Downgraded to Free plan successfully.');expect(screen.getByRole('status').textContent).toContain('could not be confirmed');});
 it('does not claim completion after server conflict and discloses possible external change',async()=>{f.cancel.mockResolvedValue(Response.json({error:'Subscription state changed.',provider_cancellation_may_have_changed:true},{status:409}));render(<AccountTab {...props}/>);await submit();expect((await screen.findByRole('alert')).textContent).toContain('Provider cancellation may already have occurred');expect(screen.queryByText('Downgraded to Free plan successfully.')).toBeNull();expect(f.from).not.toHaveBeenCalled();});
 it('network retry reuses operation identity and does not perform browser writes',async()=>{f.cancel.mockRejectedValueOnce(Error('offline'));render(<AccountTab {...props}/>);await submit();await screen.findByRole('alert');await waitFor(()=>expect(screen.queryByText('Password verified')).toBeNull());await submit();await screen.findByText('Downgraded to Free plan successfully.');expect(f.bodies).toHaveLength(2);expect(f.bodies[1].operationId).toBe(f.bodies[0].operationId);expect(f.from).not.toHaveBeenCalled();});
 it('historical replay after upgrade never asserts current plan Free',async()=>{f.cancel.mockResolvedValue(Response.json({downgraded:false,replayed:true,current_tier:'growth'}));render(<AccountTab {...props}/>);await submit();expect((await screen.findByRole('status')).textContent).toContain('plan may have changed');expect(screen.queryByText('Downgraded to Free plan successfully.')).toBeNull();expect(f.from).not.toHaveBeenCalled();});
 it('malformed success response remains retryable without success claim',async()=>{f.cancel.mockResolvedValue(Response.json({success:true}));render(<AccountTab {...props}/>);await submit();expect((await screen.findByRole('alert')).textContent).toContain('not completed');expect(screen.queryByText('Downgraded to Free plan successfully.')).toBeNull();});
 it('late response from previous business cannot mark current business downgraded',async()=>{let resolve!:(v:Response)=>void;f.cancel.mockReturnValue(new Promise<Response>(r=>resolve=r));const view=render(<AccountTab {...props}/>);await submit();await waitFor(()=>expect(f.bodies).toHaveLength(1));view.rerender(<AccountTab {...props} business={{...props.business,id:'business-two'}}/>);await act(async()=>resolve(Response.json({downgraded:true,provider_warning:'Old business warning'})));expect(screen.queryByText('Downgraded to Free plan successfully.')).toBeNull();expect(screen.queryByText('Old business warning')).toBeNull();});
});
