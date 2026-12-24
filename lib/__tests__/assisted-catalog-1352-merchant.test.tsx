// @vitest-environment jsdom
import React,{type ComponentProps} from 'react';
import {act,cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({writes:vi.fn()}));
vi.mock('@/components/dashboard/DashboardProvider',()=>({useBusiness:()=>({id:'tenant',name:'Fixture',
 country_code:'NG',category:'salon',flow_type:'scheduling',subscription_tier:'free'})}));
vi.mock('@/hooks/useCategoryConfig',()=>({useCategoryConfig:()=>({labels:{defaultHasPrice:true,serviceName:'Service',serviceNamePlural:'Services',personLabelPlural:'Customers'}})}));
vi.mock('@/components/dashboard/PageHelp',()=>({PageHelp:()=>null}));
vi.mock('@/components/dashboard/ServiceIntakeSettings',()=>({ServiceIntakeSettings:()=>null}));
vi.mock('@/components/dashboard/ItemTaxFields',()=>({ItemTaxFields:()=>null}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>({from:(table:string)=>{
 const row={id:'service',name:'Imported haircut',description:'Reviewed',duration_minutes:null,buffer_minutes:0,
  is_active:false,status:'inactive',price:42,metadata:{},class_schedule:[],available_days:[],available_from:null,
  available_to:null,gallery_urls:[],staff_ids:[],billing_type:'one_time',onboarding_catalog_import_id:'request_1'};
 const query:Record<string,unknown>={};
 for(const method of ['select','eq','is','neq','order','or','gte','in','limit'])query[method]=()=>query;
 query.update=state.writes;query.insert=state.writes;
 query.then=(resolve:(value:unknown)=>unknown)=>Promise.resolve({data:table==='services'?[row]:[],error:null}).then(resolve);
 return query;
}})}));
import ServicesPage from '@/app/dashboard/services/page';
import ProductList from '@/app/dashboard/products/components/ProductList';
afterEach(()=>{cleanup();vi.clearAllMocks();});
describe('existing merchant catalogue surfaces after assisted preload',()=>{
 it('renders imported inactive services in Services and preserves owner edit/delete access',async()=>{
  render(<ServicesPage/>);
  const card=await screen.findByText('Imported haircut');
  await act(async()=>{fireEvent.click(card);});
  expect((screen.getByDisplayValue('Imported haircut') as HTMLInputElement).value).toBe('Imported haircut');
  expect(screen.getByRole('button',{name:'Save Changes'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'Delete Service'})).toBeTruthy();
  expect(state.writes).not.toHaveBeenCalled();
 });
 it('shows booking setup guidance on an imported service draft',async()=>{
  render(<ServicesPage/>);
  await screen.findByText('Imported haircut');
  expect(screen.getByText('Set duration and availability before activating this imported service.')).toBeTruthy();
  expect(state.writes).not.toHaveBeenCalled();
 });
 it('renders a preloaded retail product using the existing edit action',()=>{
  const edit=vi.fn(),remove=vi.fn();
  type Props=ComponentProps<typeof ProductList>;
  const row={id:'product_1',business_id:'tenant',name:'Imported retail item',description:'Reviewed',category:'Fixture',
   price:42,is_active:true,image_url:null,stock_quantity:null,gallery_urls:[],available_days:[]} as unknown as Props['products'][number];
  render(<ProductList products={[row]} filtered={[row]} filter="all" setFilter={()=>{}} setView={()=>{}}
   openAdd={()=>{}} openEdit={edit} handleDelete={remove} toggleActive={()=>{}} country="NG" curr="₦"
   labels={{personLabelPlural:'Customers'}} capabilities={['ordering']} business={{id:'tenant',subscription_tier:'free'}}
   hasWhatsAppChannel={false} syncing={false} syncMessage={null} setSyncMessage={()=>{}} handleCatalogSync={()=>{}}
   syncLogs={[]} showSyncHistory={false} setShowSyncHistory={()=>{}} orderStats={null}/>);
  fireEvent.click(screen.getByText('Imported retail item'));
  expect(edit).toHaveBeenCalledWith(row);expect(remove).not.toHaveBeenCalled();
 });
});
