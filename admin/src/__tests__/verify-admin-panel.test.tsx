// @vitest-environment jsdom
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react';
const h=vi.hoisted(()=>({get:vi.fn(),post:vi.fn()}));
vi.mock('@/lib/adminApi',()=>({adminApiGet:h.get,adminApiFetch:h.post}));
vi.mock('@/hooks/useStepUp',()=>({useStepUp:()=>({state:{phase:'idle',description:'',error:'',method:'totp'},execute:async(options:{onAuthorized:(id:string)=>Promise<void>})=>options.onAuthorized('verified'),reset:()=>{},submitCode:async()=>{}})}));
import { VerifyAdminPanel } from '@/components/VerifyAdminPanel';
const business='10000000-0000-4000-8000-000000000001';
beforeEach(()=>{h.get.mockReset().mockResolvedValue({ok:true,json:async()=>({data:{business_id:business,month:'2026-12-01',billable_checks:150,not_found_checks:9,not_found_ceiling:2000}})});h.post.mockReset().mockResolvedValue({ok:true,json:async()=>({data:{old_per_hour:2000,new_per_hour:1500}})});});
afterEach(cleanup);
describe('Verify admin monthly view',()=>{
 it('opens scoped activity only on demand and saves the exact ceiling for the selected business',async()=>{
  render(<VerifyAdminPanel businessId={business}/>);expect(h.get).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'View Verify activity'}));await screen.findByText('150');expect(screen.getByText('Billable checks')).toBeTruthy();expect(h.get.mock.calls[0][0]).toMatch(new RegExp(`/api/admin/businesses/${business}/verify\\?month=`));
  fireEvent.change(screen.getByRole('spinbutton',{name:'Unknown checks per hour'}),{target:{value:'1500'}});fireEvent.click(screen.getByRole('button',{name:'Save ceiling'}));await waitFor(()=>expect(h.post).toHaveBeenCalledWith(`/api/admin/businesses/${business}/verify`,{perHour:1500,stepUpId:'verified'}));await screen.findByText('Hourly ceiling updated.');
 });
});
