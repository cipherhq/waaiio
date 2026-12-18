// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VerifyDashboard } from '@/components/genuine/VerifyDashboard';
import type { VerifyAccess } from '@/lib/genuine/types';
const access:VerifyAccess={active_contract:true,has_history:true,owner:true,can_create_line:true,can_generate:true,can_manage_existing:true,can_export:true};
const business='10000000-0000-4000-8000-000000000001',report='20000000-0000-4000-8000-000000000001',flag='30000000-0000-4000-8000-000000000001';
const fetchMock=vi.fn();
let active=true;let permissions={can_export_data:true,can_reveal_contact:true,can_flag_action:true};
const row={id:report,item_code_id:flag,product_line_id:null,product_name:'Coffee',masked_code:'••••N2WF',masked_phone:'••••0001',created_at:'2026-12-18T00:00:00Z',cleared_at:null,shop_text:'Sample Mart',location_lat:6.5,location_lng:3.3,contact_available:true};
const f={id:flag,product_line_id:'40000000-0000-4000-8000-000000000001',batch_id:'50000000-0000-4000-8000-000000000001',product_name:'Coffee',masked_code:'••••N2WF',distinct_checkers:3,first_checked_at:'2026-12-17T00:00:00Z',flagged_at:'2026-12-18T00:00:00Z',review_state:'open',reviewed_at:null,dismissed_at:null,state_changed_at:'2026-12-18T00:00:00.123456Z',status:'active',reports:1};
beforeEach(()=>{
 active=true;permissions={can_export_data:true,can_reveal_contact:true,can_flag_action:true};
 fetchMock.mockReset().mockImplementation(async(url:string,options?:RequestInit)=>{
  const op=options?.method==='POST'?JSON.parse(String(options.body)).op:new URL(url,'https://local.test').searchParams.get('op');
  const data=op==='counts'?{permissions,business:{billable_checks:50,not_found_checks:7,not_found_reports:2},line:null}:op==='flags'?[f]:op==='reports'?[{...row,shop_text:active?row.shop_text:null,location_lat:active?row.location_lat:null,location_lng:active?row.location_lng:null,contact_available:active&&permissions.can_reveal_contact}]:op==='contact'?{report_id:report,phone:'+15550000001',name:null}:true;
  return {ok:true,json:async()=>({data})};
 });vi.stubGlobal('fetch',fetchMock);
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
describe('Verify merchant dashboard',()=>{
 it('shows exact check counts and masked rows, reveals only one contact by audited action',async()=>{
  render(<VerifyDashboard businessId={business} access={access} lines={[]} onBack={()=>{}}/>);
  await screen.findByText('50');expect(screen.getByText('Billable checks')).toBeTruthy();expect(screen.getAllByText('••••N2WF')).toHaveLength(2);expect(screen.queryByText('+15550000001')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Reveal contact'}));await screen.findByText('+15550000001');
  expect(fetchMock.mock.calls.some(([_,init])=>init?.method==='POST'&&JSON.parse(String(init.body)).op==='contact')).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Hide contact'}));expect(screen.queryByText('+15550000001')).toBeNull();
 });
 it('keeps historical masked summaries/export while withholding contact, pin and actions',async()=>{
  active=false;permissions={can_export_data:true,can_reveal_contact:false,can_flag_action:false};render(<VerifyDashboard businessId={business} access={{...access,active_contract:false,can_generate:false}} lines={[]} onBack={()=>{}}/>);
  await screen.findByText('50');expect(screen.getByText(/Historical activity is available/)).toBeTruthy();expect(screen.getByRole('link',{name:'Reports CSV'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:'Reveal contact'})).toBeNull();expect(screen.queryByText('Shop or area: Sample Mart')).toBeNull();expect(screen.queryByText('Shop location: 6.5, 3.3')).toBeNull();expect(screen.queryByRole('button',{name:'Dismiss flag'})).toBeNull();
 });
 it('honors server permissions for manager and exact flag versions',async()=>{
  permissions={can_export_data:false,can_reveal_contact:false,can_flag_action:true};render(<VerifyDashboard businessId={business} access={{...access,owner:false,can_generate:false,can_export:false}} lines={[]} onBack={()=>{}}/>);
  await screen.findByRole('button',{name:'Dismiss flag'});expect(screen.queryByRole('link',{name:'Reports CSV'})).toBeNull();expect(screen.queryByRole('button',{name:'Reveal contact'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Dismiss flag'}));await waitFor(()=>expect(fetchMock.mock.calls.some(([_,init])=>init?.method==='POST'&&JSON.parse(String(init.body)).expected===f.state_changed_at)).toBe(true));
 });
});
