import {describe,expect,it} from 'vitest';
import {catalogStatus} from '../catalog-run';
type Invite=Parameters<typeof catalogStatus>[0];
const key='request',candidate={candidate_id:'image',source_image_url:'https://merchant.example/image.png'};
function invite(options:{fence?:boolean;success?:boolean;snapshot?:boolean;image?:boolean}={}):Invite{
 const row={...candidate,source_image_url:options.image===false?null:candidate.source_image_url};
 return {id:'invite',business_id:'business',target_user_id:'owner',status:'customer_action_required',
  catalog_imports:options.snapshot===false?{}:{[key]:{request_id:key,rows:[row],input:{rows:[row],review:{rows:[row],errors:[]}}}},
  catalog_import_results:{...(options.fence?{[key+'/!abandoned']:{request_id:key,abandoned_at:'fixture',actor_id:'admin'}}:{}),
   ...(options.success?{[key+'/image']:{candidate_id:'image',entity_id:'entity',kind:'product'}}:{})}} as Invite;
}
describe('authoritative catalogue recovery projection',()=>{
 it('derives actionable image completion status only after a durable fence without changing the snapshot',()=>{
  const state=invite({fence:true}),original=structuredClone(state);
  expect(catalogStatus(state,key)?.errors).toEqual([{candidate_id:'image',row:1,
   reason:'This image was not imported. Review, replace or remove it before retrying this item.'}]);
  expect(state).toEqual(original);
 });
 it.each([{fence:false},{fence:true,success:true},{fence:true,snapshot:false},{fence:true,image:false}])(
  'does not invent an image failure for %j',options=>{
   expect(catalogStatus(invite(options),key)?.errors||[]).toEqual([]);
  });
});
