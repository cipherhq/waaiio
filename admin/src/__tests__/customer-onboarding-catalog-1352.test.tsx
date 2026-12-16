import {act,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {beforeEach,describe,expect,it,vi} from 'vitest';
const {post}=vi.hoisted(()=>({post:vi.fn()}));
vi.mock('@/lib/adminApi',()=>({adminApiFetch:post}));
import OnboardingCatalog from '@/components/OnboardingCatalog';
const row={candidate_id:'item_1',kind:'product',name:'Fixture meal',price:42,currency:'USD',
 description:'Fresh',category:'Meals',source_image_url:'https://merchant.example/photo.jpg',price_confirmed:false,method:'structured'};
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status});
async function open(){
 render(<OnboardingCatalog onboardingId="fixture-invite" customer="merchant@example.test" onClose={()=>{}}/>);
 await waitFor(()=>expect(screen.getByRole('button',{name:'Extract for review'})).toBeEnabled());
 fireEvent.change(screen.getByLabelText('Merchant website or booking link'),{target:{value:'https://merchant.example/menu'}});
 fireEvent.click(screen.getByRole('button',{name:'Extract for review'}));
 await screen.findByDisplayValue('Fixture meal');
}
function permission(){
 for(const [label,value] of Object.entries({'Merchant who gave permission':'Fixture merchant','Merchant contact':'merchant@example.test',
 'When permission was given':'2026-12-01T12:00','Evidence link to the merchant’s setup request':'message:merchant-request'}))
  fireEvent.change(screen.getByLabelText(label),{target:{value}});
 fireEvent.click(screen.getByRole('checkbox',{name:/I confirm this is the merchant/}));
 for(const field of screen.getAllByRole('checkbox',{name:'I confirm this price in USD'}))fireEvent.click(field);
}
beforeEach(()=>{
 post.mockReset();sessionStorage.clear();
 post.mockImplementation(async(_path:string,body:{action:string})=>{
  if(body.action==='status')return response({currency:'USD',capabilities:['ordering','scheduling'],imports:[]});
  if(body.action==='extract')return response({source_url:'https://merchant.example/menu',candidates:[row],warnings:[]});
  return response({outcomes:[{candidate_id:'item_1',entity_id:'entity_1',kind:'product'}],errors:[],uncertain:false});
 });
});
describe('admin catalogue review rendered flow',()=>{
 it('extracts without writes, shows source price and never hotlinks image previews',async()=>{
  await open();
  expect(post.mock.calls.map(call=>call[1].action)).toEqual(['status','extract']);
  expect(screen.getByLabelText('Price')).toHaveValue(42);
  expect(screen.getByText(/Source currency: USD/)).toBeInTheDocument();
  expect(document.querySelector('img')).toBeNull();
  expect(screen.getByRole('checkbox',{name:'I confirm this price in USD'})).not.toBeChecked();
 });
 it('edits type/name/image, records actual permission fields, and imports only explicitly submitted review',async()=>{
  await open();permission();
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Reviewed meal'}});
  fireEvent.change(screen.getByLabelText('Type'),{target:{value:'service'}});
  fireEvent.click(screen.getByRole('button',{name:'Remove image'}));
  expect(screen.getByText('Set duration and availability before activating this imported service.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  await waitFor(()=>expect(post.mock.calls.some(call=>call[1].action==='import')).toBe(true));
  const payload=post.mock.calls.find(call=>call[1].action==='import')![1];
  expect(payload.rows).toEqual([expect.objectContaining({name:'Reviewed meal',kind:'service',price:42,
   currency:'USD',price_confirmed:true,source_image_url:null})]);
  expect(payload.consent).toMatchObject({merchant_name:'Fixture merchant',merchant_contact:'merchant@example.test',
   evidence_reference:'message:merchant-request',source_rights_confirmed:true});
  expect(payload).not.toHaveProperty('business_id');
  expect(await screen.findByText(/1 items imported/)).toBeInTheDocument();
  expect(screen.queryByDisplayValue('Reviewed meal')).not.toBeInTheDocument();
 });
 it('removes a candidate without catalogue writes',async()=>{
  await open();fireEvent.click(screen.getByRole('button',{name:'Remove item'}));
  expect(screen.queryByRole('button',{name:'Record permission and import reviewed items'})).not.toBeInTheDocument();
  expect(post.mock.calls.some(call=>call[1].action==='import')).toBe(false);
 });
 it('requires renewed confirmation when a price is edited and never treats blank as zero',async()=>{
  await open();fireEvent.click(screen.getByRole('checkbox',{name:'I confirm this price in USD'}));
  fireEvent.change(screen.getByLabelText('Price'),{target:{value:''}});
  expect(screen.getByLabelText('Price')).toHaveValue(null);
  expect(screen.getByRole('checkbox',{name:'I confirm this price in USD'})).not.toBeChecked();
 });
 it('retains failed image rows visibly for explicit correction',async()=>{
  post.mockImplementation(async(_path:string,body:{action:string})=>{
   if(body.action==='status')return response({currency:'USD',capabilities:['ordering'],imports:[]});
   if(body.action==='extract')return response({source_url:'https://merchant.example/menu',candidates:[row]});
   return response({outcomes:[],errors:[{candidate_id:'item_1',reason:'Replace or remove the image.'}],uncertain:false});
  });
  await open();permission();fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Replace or remove the image.');
  expect(screen.getByDisplayValue('Fixture meal')).toBeInTheDocument();
  expect(screen.getByRole('button',{name:'Remove image'})).toBeEnabled();
 });

 it('unlocks correction only after the abandonment fence is confirmed and preserves authoritative successes',async()=>{
  const base=post.getMockImplementation()!;let release!:(value:Response)=>void;
  post.mockImplementation(async(path:string,body:{action:string})=>{
   if(body.action==='import')throw new Error('Connection lost');
   if(body.action==='abandon')return new Promise<Response>(resolve=>{release=resolve;});
   return base(path,body);
  });
  await open();permission();fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  await screen.findByText('Connection lost');
  fireEvent.click(screen.getByRole('button',{name:'Correct remaining items'}));
  expect(screen.getByLabelText('Name')).toBeDisabled();
  await act(async()=>release(response({abandoned:true,snapshot:null,outcomes:[]})));
  await waitFor(()=>expect(screen.getByLabelText('Name')).toBeEnabled());
  expect(sessionStorage.getItem('onboarding-catalog:fixture-invite')).toBeNull();
  expect(post.mock.calls.filter(call=>call[1].action==='import')).toHaveLength(1);
 });
 it('a not-found status does not unlock edited replacement requests',async()=>{
  const base=post.getMockImplementation()!;
  post.mockImplementation(async(path:string,body:{action:string;request_id?:string})=>{
   if(body.action==='import')throw new Error('Connection lost');
   if(body.action==='status'&&body.request_id)return response({found:false,status:'customer_action_required'});
   return base(path,body);
  });
  await open();permission();fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  await screen.findByText('Connection lost');fireEvent.click(screen.getByRole('button',{name:'Check import status'}));
  await screen.findByText('No prepared import was found. Resume the same request or stop it before correcting items.');
  expect(screen.getByLabelText('Name')).toBeDisabled();
  expect(screen.getByRole('button',{name:'Correct remaining items'})).toBeEnabled();
 });


 it('restores validation-rejected candidates from the full immutable review after a lost response',async()=>{
  const bad={...row,candidate_id:'rejected',name:'Rejected item',source_image_url:'https://cdn.example/image.png'};
  let snapshot:Record<string,unknown>|undefined;
  post.mockImplementation(async(_path:string,body:Record<string,unknown>)=>{
   if(body.action==='status'&&body.request_id)return response({found:true,status:'customer_action_required',abandoned:true,
    snapshot,outcomes:[{candidate_id:'item_1',entity_id:'entity_1',kind:'product'}]});
   if(body.action==='status')return response({currency:'USD',capabilities:['ordering'],imports:[]});
   if(body.action==='extract')return response({source_url:'https://merchant.example/menu',candidates:[row,bad]});
   snapshot={request_id:body.request_id,rows:[row],input:{source_url:body.source_url,rows:[row],consent:body.consent,
    review:{rows:body.rows,errors:[{candidate_id:'rejected',reason:'Replace or remove this image.'}]}}};
   throw new Error('Response lost');
  });
  await open();permission();fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  await screen.findByText('Response lost');fireEvent.click(screen.getByRole('button',{name:'Check import status'}));
  expect(await screen.findByDisplayValue('Rejected item')).toBeEnabled();
  expect(screen.queryByDisplayValue('Fixture meal')).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('Replace or remove this image.');
  expect(screen.getByDisplayValue('https://cdn.example/image.png')).toBeInTheDocument();
 });
 it('discards the prior review when the source changes and a new extraction fails',async()=>{
  const base=post.getMockImplementation()!;
  post.mockImplementation(async(path:string,body:Record<string,unknown>)=>{
   if(body.action==='extract'&&body.source_url==='https://second.example/menu')return response({error:'No catalogue found.'},422);
   return base(path,body);
  });
  await open();permission();
  fireEvent.change(screen.getByLabelText('Merchant website or booking link'),{target:{value:'https://second.example/menu'}});
  expect(screen.queryByDisplayValue('Fixture meal')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'Extract for review'}));
  await screen.findByText('No catalogue found.');
  expect(screen.queryByRole('button',{name:'Record permission and import reviewed items'})).not.toBeInTheDocument();
  expect(post.mock.calls.some(call=>call[1].action==='import')).toBe(false);
 });
 it('keeps operator-entered price text exact through submission',async()=>{
  await open();permission();
  fireEvent.change(screen.getByLabelText('Price'),{target:{value:'2147483647.0000001'}});
  fireEvent.click(screen.getByRole('checkbox',{name:'I confirm this price in USD'}));
  const button=screen.getByRole('button',{name:'Record permission and import reviewed items'});
  fireEvent.submit(button.closest('form')!);
  await waitFor(()=>expect(post.mock.calls.some(call=>call[1].action==='import')).toBe(true));
  expect(post.mock.calls.find(call=>call[1].action==='import')![1].rows[0].price_text).toBe('2147483647.0000001');
 });
 it('reopens historical review after activation with no import or correction controls',async()=>{
  const snapshot={request_id:'old_request',rows:[row],input:{source_url:'https://merchant.example/menu',rows:[row],
   consent:{merchant_name:'Fixture merchant',merchant_contact:'merchant@example.test',permission_at:'2026-01-01T00:00:00Z',
    evidence_reference:'message:fixture',source_rights_confirmed:true},review:{rows:[row],errors:[]}}};
  post.mockImplementation(async(_path:string,body:Record<string,unknown>)=>body.request_id?
   response({found:true,status:'active',read_only:true,snapshot,outcomes:[{candidate_id:'item_1',entity_id:'entity_1'}]}):
   response({status:'active',read_only:true,currency:null,capabilities:[],imports:[{snapshot,outcomes:[{candidate_id:'item_1'}]}]}));
  render(<OnboardingCatalog onboardingId="fixture-invite" customer="merchant@example.test" onClose={()=>{}}/>);
  await screen.findByRole('heading',{name:'Catalogue import history'});
  fireEvent.click(screen.getByText('Previous imports'));
  fireEvent.click(screen.getByRole('button',{name:/Check import:/}));
  expect(await screen.findByDisplayValue('Fixture meal')).toBeDisabled();
  expect(screen.queryByRole('button',{name:'Extract for review'})).not.toBeInTheDocument();
  expect(screen.queryByRole('button',{name:'Record permission and import reviewed items'})).not.toBeInTheDocument();
  expect(screen.queryByRole('button',{name:'Correct remaining items'})).not.toBeInTheDocument();
 });

 it('freezes editing after a lost response and requires status reconciliation',async()=>{
  const base=post.getMockImplementation()!;
  post.mockImplementation(async(path:string,body:{action:string})=>{if(body.action==='import')throw new Error('Connection lost');return base(path,body);});
  await open();permission();fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  expect(await screen.findByText('Connection lost')).toBeInTheDocument();
  expect(screen.getByLabelText('Name')).toBeDisabled();
  expect(screen.getByRole('button',{name:'Check import status'})).toBeEnabled();
  expect(sessionStorage.getItem('onboarding-catalog:fixture-invite')).toBeTruthy();
 });
 it('shows partial-extraction warnings in the rendered review',async()=>{
  const base=post.getMockImplementation()!;
  post.mockImplementation(async(path:string,body:Record<string,unknown>)=>body.action==='extract'?
   response({source_url:'https://merchant.example/menu',candidates:[row],warnings:['This is a partial catalogue; more items remain.']}):base(path,body));
  await open();expect(screen.getByRole('status')).toHaveTextContent('partial catalogue');
 });
 it('restores an unfinished server request in a fresh tab and awaits its authoritative fence and late successes',async()=>{
  const original={...row,price_confirmed:true};
  const snapshot={request_id:'server_request',rows:[original],input:{source_url:'https://merchant.example/menu',rows:[original],
   consent:{merchant_name:'Fixture merchant',merchant_contact:'merchant@example.test',permission_at:'2026-01-01T00:00:00Z',evidence_reference:'message:fixture',source_rights_confirmed:true},
   review:{rows:[original],errors:[]}}};
  let release!:(value:Response)=>void;
  post.mockImplementation(async(_path:string,body:Record<string,unknown>)=>{
   if(body.action==='status'&&!body.request_id)return response({currency:'USD',capabilities:['ordering'],imports:[{snapshot,outcomes:[],abandoned:false}]});
   if(body.action==='status')return response({found:true,status:'customer_action_required',snapshot,outcomes:[],abandoned:false});
   if(body.action==='abandon')return new Promise<Response>(resolve=>{release=resolve;});
   throw new Error('A replacement request must not run before the fence');
  });
  render(<OnboardingCatalog onboardingId="fixture-invite" customer="merchant@example.test" onClose={()=>{}}/>);
  await screen.findByText('Check the previous import status before continuing.');
  expect(screen.getByRole('button',{name:'Extract for review'})).toBeDisabled();
  fireEvent.click(screen.getByRole('button',{name:'Check import status'}));
  expect(await screen.findByDisplayValue('Fixture meal')).toBeDisabled();
  fireEvent.click(screen.getByRole('button',{name:'Correct remaining items'}));
  expect(screen.getByLabelText('Name')).toBeDisabled();
  await act(async()=>release(response({snapshot,outcomes:[{candidate_id:'item_1',entity_id:'late_entity',kind:'product'}],abandoned:true,errors:[]})));
  await waitFor(()=>expect(screen.queryByDisplayValue('Fixture meal')).not.toBeInTheDocument());
  expect(post.mock.calls.filter(call=>call[1].action==='import')).toHaveLength(0);
  expect(post.mock.calls.find(call=>call[1].action==='abandon')![1].request_id).toBe('server_request');
 });
 it('rechecks server history before submitting a replacement from a previously empty tab',async()=>{
  const base=post.getMockImplementation()!;let checks=0;
  post.mockImplementation(async(path:string,body:Record<string,unknown>)=>{
   if(body.action==='status'&&!body.request_id&&++checks>1)return response({currency:'USD',capabilities:['ordering'],imports:[{
    snapshot:{request_id:'other_tab',rows:[row],input:{rows:[row]}},outcomes:[],abandoned:false}]});
   return base(path,body);
  });
  await open();permission();fireEvent.click(screen.getByRole('button',{name:'Record permission and import reviewed items'}));
  await screen.findByText('Check the previous import status before continuing.');
  expect(screen.getByLabelText('Name')).toBeDisabled();
  expect(post.mock.calls.filter(call=>call[1].action==='import')).toHaveLength(0);
 });
 it('restores the actionable image-completion message after response loss and reload',async()=>{
  const snapshot={request_id:'image_request',rows:[row],input:{source_url:'https://merchant.example/menu',rows:[row],
   consent:{merchant_name:'Fixture merchant',merchant_contact:'merchant@example.test',permission_at:'2026-01-01T00:00:00Z',evidence_reference:'message:fixture',source_rights_confirmed:true},
   review:{rows:[row],errors:[]}}};
  sessionStorage.setItem('onboarding-catalog:fixture-invite','image_request');
  post.mockImplementation(async(_path:string,body:Record<string,unknown>)=>body.request_id?
   response({found:true,status:'customer_action_required',snapshot,outcomes:[],abandoned:true,errors:[{candidate_id:'item_1',reason:'This image was not imported. Review, replace or remove it before retrying this item.'}]}):
   response({currency:'USD',capabilities:['ordering'],imports:[{snapshot,outcomes:[],abandoned:true}]}));
  render(<OnboardingCatalog onboardingId="fixture-invite" customer="merchant@example.test" onClose={()=>{}}/>);
  fireEvent.click(await screen.findByRole('button',{name:'Check import status'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('This image was not imported.');
  expect(screen.getByDisplayValue('Fixture meal')).toBeEnabled();expect(screen.getByRole('button',{name:'Remove image'})).toBeEnabled();
 });

});
