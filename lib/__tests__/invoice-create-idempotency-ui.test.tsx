// @vitest-environment jsdom
import React from 'react';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { act,cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react';
const mock=vi.hoisted(()=>({fetch:vi.fn(),business:{id:'business-one',owner_id:'owner-one',country_code:'NG',name:'Synthetic shop'},userId:'owner-one',listFailure:false,listRows:[] as Record<string,unknown>[]}));
vi.mock('@/components/dashboard/DashboardProvider',()=>({useDashboard:()=>({business:mock.business,userId:mock.userId})}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>({})}));
vi.mock('@/lib/countries',()=>({loadCountries:async()=>[]}));
vi.mock('@/components/dashboard/PageHelp',()=>({PageHelp:()=>null}));
vi.mock('@/components/ui/PlacesAutocomplete',()=>({default:()=>null}));
vi.mock('@/components/dashboard/CsvExportButton',()=>({CsvExportButton:()=>null}));
vi.mock('@/components/dashboard/ItemTaxFields',()=>({ItemTaxFields:()=>null}));
vi.mock('@/components/dashboard/TaxRateInput',()=>({TaxRateInput:()=>null}));
vi.mock('@/components/auth/PhoneInput',()=>({PhoneInput:()=>null}));
import InvoicesPage from '@/app/dashboard/invoices/page';
const id='a1111111-1111-4111-8111-111111111111';
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status});
const storage=()=>`waaiio:invoice-create:${mock.userId}:${mock.business.id}`;
const calls=()=>mock.fetch.mock.calls.filter(([url,options])=>url==='/api/invoices'&&options?.method==='POST');
const requestKey=(options:RequestInit)=>new Headers(options.headers).get('Idempotency-Key')!;
const result=(options:RequestInit,replayed=false)=>({creation_request_id:requestKey(options),creation_outcome:'created',id,business_id:JSON.parse(String(options.body)).business_id,reference_code:'WA-IN-1234',replayed});
let onCreate:(options:RequestInit)=>Promise<Response>|Response;
let onLookup:(key:string)=>Promise<Response>|Response;
beforeEach(()=>{
  mock.business={id:'business-one',owner_id:'owner-one',country_code:'NG',name:'Synthetic shop'};mock.userId='owner-one'; sessionStorage.clear();mock.listFailure=false;mock.listRows=[];
  onCreate=options=>response(result(options),201);onLookup=key=>response({creation_request_id:key,creation_outcome:'unresolved'});
  mock.fetch.mockReset();mock.fetch.mockImplementation(async(url:string,options:RequestInit={})=>{
    if(url.includes('/tax-settings'))return response({settings:{enabled:false,label:'Tax',rate_bps:0,price_mode:'exclusive'}});
    if(url.startsWith('/api/invoices?')){const key=new URL(url,'https://example.invalid').searchParams.get('creation_request_id');if(key)return onLookup(key);if(mock.listFailure)throw new Error('synthetic list reload failure');return response({invoices:mock.listRows});}
    if(url==='/api/invoices')return onCreate(options);
    if(url.startsWith('/api/invoices/')&&options.method==='PUT')return response({id});
    throw new Error('unexpected request');
  });vi.stubGlobal('fetch',mock.fetch);
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();sessionStorage.clear();});
async function openForm(){fireEvent.click(screen.getByRole('button',{name:'New Invoice'}));await screen.findByPlaceholderText('e.g. John Doe');}
function fill(){fireEvent.change(screen.getByPlaceholderText('e.g. John Doe'),{target:{value:'Synthetic buyer'}});fireEvent.change(screen.getByPlaceholderText('Description'),{target:{value:'Test line'}});}
async function create(){await openForm();fill();const button=screen.getByRole('button',{name:'Create Invoice'});await waitFor(()=>expect((button as HTMLButtonElement).disabled).toBe(false));return button;}
describe('Invoice create operation lifecycle on actual rendered dashboard',()=>{
  it('double submit and Enter while saving use one stable key; deliberate next identical invoice gets fresh key',async()=>{
    let resolve!:(res:Response)=>void;onCreate=()=>new Promise(r=>{resolve=r;});render(<InvoicesPage/>);const button=await create();const form=button.closest('form')!;
    fireEvent.submit(form);fireEvent.submit(form);expect(calls()).toHaveLength(1);const first=calls()[0][1];expect(sessionStorage.getItem(storage())).toBe(requestKey(first));
    await act(async()=>resolve(response(result(first),201)));await screen.findByText('Invoice created');expect(sessionStorage.getItem(storage())).toBeNull();
    onCreate=options=>response(result(options),201);fireEvent.click(await create());await waitFor(()=>expect(calls()).toHaveLength(2));expect(requestKey(calls()[1][1])).not.toBe(requestKey(first));
  });
  it.each(['network','malformed','server500','wrong_identity'])('%s retains exact operation body/key and does not auto-retry',async kind=>{
    onCreate=options=>{if(kind==='network')throw new Error('network');if(kind==='malformed')return new Response('invalid-json');if(kind==='server500')return response({error:'unavailable'},500);return response({...result(options),business_id:'foreign'},201);};
    render(<InvoicesPage/>);fireEvent.click(await create());await screen.findByText(/invoice creation is unconfirmed/i);const first=calls()[0][1];expect(calls()).toHaveLength(1);expect(sessionStorage.getItem(storage())).toBe(requestKey(first));
    onCreate=options=>response(result(options,true));fireEvent.click(screen.getByRole('button',{name:'Retry invoice creation'}));await screen.findByText('Invoice already saved');expect(calls()).toHaveLength(2);expect(requestKey(calls()[1][1])).toBe(requestKey(first));expect(calls()[1][1].body).toBe(first.body);
  });
  it('known terminal refusal allows correction and explicit newly keyed create; generic 4xx remains uncertain',async()=>{
    onCreate=options=>response({creation_request_id:requestKey(options),creation_outcome:'validation_rejected',error:'Correct invoice details'},400);
    render(<InvoicesPage/>);fireEvent.click(await create());await screen.findByText('Correct invoice details');const first=calls()[0][1];expect(sessionStorage.getItem(storage())).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Description'),{target:{value:'Corrected line'}});onCreate=()=>response({error:'generic error'},400);
    fireEvent.click(screen.getByRole('button',{name:'Create Invoice'}));await screen.findByText(/invoice creation is unconfirmed/i);
    expect(requestKey(calls()[1][1])).not.toBe(requestKey(first));expect(sessionStorage.getItem(storage())).toBe(requestKey(calls()[1][1]));
  });
  it('reload absent lookup keeps opaque key and reentered same form retries it, not PII storage',async()=>{
    onCreate=()=>response({error:'unavailable'},500);const page=render(<InvoicesPage/>);fireEvent.click(await create());await screen.findByText(/invoice creation is unconfirmed/i);
    const first=calls()[0][1];expect(sessionStorage.getItem(storage())).toBe(requestKey(first));expect(JSON.stringify(sessionStorage)).not.toContain('Synthetic buyer');page.unmount();
    render(<InvoicesPage/>);await openForm();await screen.findByText(/re-enter the same submitted details/i);fill();onCreate=options=>response(result(options,true));
    fireEvent.click(screen.getByRole('button',{name:'Retry invoice creation'}));await screen.findByText('Invoice already saved');expect(requestKey(calls()[1][1])).toBe(requestKey(first));
  });
  it('reload finds actual prior saved invoice and reconciles without another POST',async()=>{
    const key='c3333333-3333-4333-8333-333333333333';sessionStorage.setItem(storage(),key);
    onLookup=lookup=>response({creation_request_id:lookup,creation_outcome:'created',id,business_id:mock.business.id,reference_code:'WA-IN-1234',replayed:true});
    render(<InvoicesPage/>);fireEvent.click(screen.getByRole('button',{name:'New Invoice'}));await screen.findByText('Previous invoice WA-IN-1234 was saved.');expect(calls()).toHaveLength(0);expect(sessionStorage.getItem(storage())).toBeNull();
  });
  it('confirmed creation clears scoped key before a list refresh failure',async()=>{
    render(<InvoicesPage/>);onCreate=options=>{mock.listFailure=true;return response(result(options),201);};fireEvent.click(await create());await screen.findByText('Invoice created');await screen.findByText(/something went wrong loading data/i);expect(sessionStorage.getItem(storage())).toBeNull();
    mock.listFailure=false;const first=requestKey(calls()[0][1]);fireEvent.click(await create());await waitFor(()=>expect(calls()).toHaveLength(2));expect(requestKey(calls()[1][1])).not.toBe(first);
  });
  it('late old merchant result cannot clear current merchant form/key or close current form',async()=>{
    let resolve!:(res:Response)=>void;onCreate=()=>new Promise(r=>{resolve=r;});const page=render(<InvoicesPage/>);fireEvent.click(await create());const first=calls()[0][1];const oldStorage=storage();
    mock.business={id:'business-two',owner_id:'owner-two',country_code:'NG',name:'Second shop'};mock.userId='owner-two';page.rerender(<InvoicesPage/>);onCreate=()=>response({error:'pending'},500);fireEvent.click(await create());await screen.findByText(/invoice creation is unconfirmed/i);const secondKey=requestKey(calls()[1][1]);
    await act(async()=>resolve(response(result(first),201)));expect(sessionStorage.getItem(oldStorage)).toBeNull();expect(sessionStorage.getItem(storage())).toBe(secondKey);expect(screen.getByRole('button',{name:'Retry invoice creation'})).toBeTruthy();
  });
  it('separate invoice requires explicit confirmation; declined confirmation retains old key',async()=>{
    const confirmation=vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    try{onCreate=()=>response({error:'pending'},500);render(<InvoicesPage/>);fireEvent.click(await create());await screen.findByText(/invoice creation is unconfirmed/i);const first=requestKey(calls()[0][1]);
      fireEvent.click(screen.getByRole('button',{name:'Start a separate invoice'}));expect(sessionStorage.getItem(storage())).toBe(first);
      fireEvent.click(screen.getByRole('button',{name:'Start a separate invoice'}));expect(sessionStorage.getItem(storage())).toBeNull();fill();onCreate=options=>response(result(options),201);
      fireEvent.click(screen.getByRole('button',{name:'Create Invoice'}));await screen.findByText('Invoice created');expect(requestKey(calls()[1][1])).not.toBe(first);
    }finally{confirmation.mockRestore();}
  });
  it('editing an existing draft remains PUT without a create operation key',async()=>{
    mock.listRows=[{id,reference_code:'WA-IN-1234',customer_name:'Synthetic buyer',customer_phone:null,customer_email:null,customer_address:null,status:'draft',currency:'NGN',total_amount:10,discount_value:0,tax_rate:0,notes:null,terms:null,invoice_items:[{id:'line',description:'Test line',quantity:1,unit_price:10,amount:10,sort_order:0}]}];
    render(<InvoicesPage/>);await screen.findByText('WA-IN-1234');fireEvent.click(screen.getByRole('button',{name:'Edit'}));const button=screen.getByRole('button',{name:'Update Invoice'});await waitFor(()=>expect((button as HTMLButtonElement).disabled).toBe(false));fireEvent.click(button);await screen.findByText('Invoice updated');
    const updates=mock.fetch.mock.calls.filter(([url,options])=>url===`/api/invoices/${id}`&&options?.method==='PUT');expect(updates).toHaveLength(1);expect(new Headers(updates[0][1].headers).has('Idempotency-Key')).toBe(false);expect(calls()).toHaveLength(0);
  });

  it('unconfirmed create survives unrelated edit and retries exact previous submission key/body',async()=>{
    mock.listRows=[{id,reference_code:'WA-IN-OTHER',customer_name:'Another buyer',customer_phone:null,customer_email:null,customer_address:null,status:'draft',currency:'NGN',total_amount:10,discount_value:0,tax_rate:0,notes:null,terms:null,invoice_items:[{id:'line',description:'Other line',quantity:1,unit_price:10,amount:10,sort_order:0}]}];
    onCreate=()=>response({error:'pending'},500);render(<InvoicesPage/>);fireEvent.click(await create());await screen.findByText(/invoice creation is unconfirmed/i);const first=calls()[0][1];
    fireEvent.click(screen.getByRole('button',{name:'Close invoice form'}));fireEvent.click(screen.getByRole('button',{name:'Edit'}));
    expect((screen.getByPlaceholderText('e.g. John Doe') as HTMLInputElement).value).toBe('Another buyer');fireEvent.change(screen.getByPlaceholderText('Description'),{target:{value:'Edited unrelated line'}});
    fireEvent.click(screen.getByRole('button',{name:'Update Invoice'}));await screen.findByText('Invoice updated');
    const update=mock.fetch.mock.calls.find(([url,options])=>url===`/api/invoices/${id}`&&options?.method==='PUT')!;expect(new Headers(update[1].headers).has('Idempotency-Key')).toBe(false);expect(JSON.parse(update[1].body).items[0].description).toBe('Edited unrelated line');
    fireEvent.click(screen.getByRole('button',{name:'New Invoice'}));await screen.findByText(/retry the original submitted details/i);expect(screen.getByText('Previous submission')).toBeTruthy();expect(screen.getByText('Synthetic buyer')).toBeTruthy();expect(screen.getByText('1 × Test line')).toBeTruthy();
    onCreate=options=>response(result(options,true));fireEvent.click(screen.getByRole('button',{name:'Retry invoice creation'}));await screen.findByText('Invoice already saved');expect(calls()).toHaveLength(2);expect(requestKey(calls()[1][1])).toBe(requestKey(first));expect(calls()[1][1].body).toBe(first.body);
  });
  it('actual account identity changes with same business context do not expose prior pending intent',async()=>{
    onCreate=()=>response({error:'pending'},500);const page=render(<InvoicesPage/>);fireEvent.click(await create());await screen.findByText(/invoice creation is unconfirmed/i);const previousKey=requestKey(calls()[0][1]);const previousStorage=storage();
    mock.userId='other-account';page.rerender(<InvoicesPage/>);await openForm();expect(screen.queryByText('Previous submission')).toBeNull();expect(sessionStorage.getItem(storage())).toBeNull();expect(sessionStorage.getItem(previousStorage)).toBe(previousKey);
  });

});
