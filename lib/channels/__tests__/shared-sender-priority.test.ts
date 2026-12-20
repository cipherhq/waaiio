import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from '@/lib/__tests__/helpers/memory-db';
import { saveEnv, setStaging, designated, DESIGNATED_ID } from '@/lib/__tests__/helpers/staging-channels';
import { ChannelResolver } from '@/lib/channels/channel-resolver';

const bound: string[] = [];
const platformSends: string[] = [];
vi.mock('@/lib/channels/message-sender', () => ({ MetaCloudSender: class {
  channelId: string;
  constructor(_cloud: unknown, _db: unknown, channel: {id:string}) { this.channelId = channel.id; }
  bindBusiness(id: string) { bound.push(id); }
  enterPlatformDiscovery() {}
  async sendPlatformButtons() { platformSends.push(this.channelId); return {success:true}; }
} }));
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class {} }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const OLD = '00000000-0000-4000-8000-000000000001';
const PRIMARY = 'ffffffff-ffff-4fff-afff-ffffffffffff';
const USA = '00000000-0000-4000-8000-000000000003';
const BIZ = '00000000-0000-4000-8000-000000000004';
const DED = '00000000-0000-4000-8000-000000000005';
const GB = '00000000-0000-4000-8000-000000000006';
type Row = Record<string, unknown>;
const old = (over: Row = {}): Row => ({
  id:OLD,country_code:'NG',phone_number:'2348000000001',phone_number_id:'10001',waba_id:'20001',
  channel_type:'shared',business_id:null,is_active:true,connection_status:'active',provider:'meta_cloud',
  meta_access_token:null,meta_token_expires_at:null,created_at:'2025-01-01',shared_routing_priority:100,
  ...over,
});
const primary = (over: Row = {}): Row => old({id:PRIMARY,phone_number:'2348000000002',phone_number_id:'10002',created_at:'2026-12-20',shared_routing_priority:0,...over});
const usa = () => old({id:USA,country_code:'US',phone_number:'12025550100',phone_number_id:'10003'});
const gb = () => old({id:GB,country_code:'GB',phone_number:'447700000000',phone_number_id:'10004'});
const dedicated = (over: Row = {}): Row => old({id:DED,channel_type:'dedicated',business_id:BIZ,phone_number:'2348000000003',phone_number_id:'10005',...over});
const shop = (over: Row = {}): Row => ({id:BIZ,country_code:'NG',wa_method:null,assigned_channel_id:null,whatsapp_channel_id:null,...over});

function fixture(channels: Row[], businesses: Row[] = []) {
  const db=createMemoryDb({whatsapp_channels:channels,businesses});
  return {db,resolver:new ChannelResolver(db as never)};
}

let restoreEnv: ()=>void;
beforeEach(()=>{restoreEnv=saveEnv();setStaging(false);bound.length=0;platformSends.length=0;});
afterEach(()=>restoreEnv());

describe('ranked regional shared sender',()=>{
  it('selects the eligible lower rank despite older creation and lower UUID of the other row',async()=>{
    const f=fixture([old(),primary(),usa()]);
    expect((await f.resolver.getSharedChannelForCountry('NG'))?.channel.id).toBe(PRIMARY);
    expect((await f.resolver.getSharedChannelForCountry('NG'))?.channel.id).toBe(PRIMARY);
    expect((await f.resolver.getSharedChannelForCountry('US'))?.channel.id).toBe(USA);
  });
  it.each([
    ['inactive',{is_active:false}],['disconnected',{connection_status:'disconnected'}],
    ['owned',{business_id:BIZ}],['wrong provider',{provider:'other'}],
    ['malformed phone',{phone_number:'bad'}],['missing phone ID',{phone_number_id:null}],
    ['zero phone ID',{phone_number_id:'0'}],['invalid phone ID',{phone_number_id:'pnid'}],
    ['invalid WABA',{waba_id:'abc'}],['zero WABA',{waba_id:'0'}],
  ] as const)('chooses old only if the primary is %s',async(_label,over)=>{
    expect((await fixture([primary(over),old()]).resolver.getSharedChannelForCountry('NG'))?.channel.id).toBe(OLD);
  });
  it('fails closed if both rows are unavailable, despite other-country shared sender',async()=>{
    const f=fixture([primary({is_active:false}),old({connection_status:'disconnected'}),usa()],[shop()]);
    expect(await f.resolver.getSharedChannelForCountry('NG')).toBeNull();
    expect(await f.resolver.resolveByBusinessId(BIZ)).toBeNull();
  });
  it('throws on strict lookup errors and otherwise returns no sender',async()=>{
    const f=fixture([old(),primary()]);
    f.db.failReads.add('whatsapp_channels');
    await expect(f.resolver.getSharedChannelForCountry('NG',true)).rejects.toThrow('Shared channel lookup unavailable');
    expect(await f.resolver.getSharedChannelForCountry('NG')).toBeNull();
  });
  it('uses independent legacy cache for rider prompt and completion',async()=>{
    const f=fixture([primary(),old()]);
    expect((await f.resolver.getSharedChannelForCountry('NG'))?.channel.id).toBe(PRIMARY);
    expect((await f.resolver.getSharedChannelForCountry('NG',false,true))?.channel.id).toBe(OLD);
    const oldDown=fixture([primary(),old({is_active:false})]);
    expect(await oldDown.resolver.getSharedChannelForCountry('NG',false,true)).toBeNull();
    expect((await oldDown.resolver.getSharedChannelForCountry('NG'))?.channel.id).toBe(PRIMARY);
    expect(await fixture([primary(),old({connection_status:'disconnected'})]).resolver.getSharedChannelForCountry('NG',false,true)).toBeNull();
  });
  it('keeps staging designated number for ranked and legacy requests',async()=>{
    setStaging(true);
    const f=fixture([primary(),old(),designated()]);
    expect((await f.resolver.getSharedChannelForCountry('NG'))?.channel.id).toBe(DESIGNATED_ID);
    expect((await f.resolver.getSharedChannelForCountry('NG',false,true))?.channel.id).toBe(DESIGNATED_ID);
  });
});

describe('merchant-bound and legacy sender continuity',()=>{
  it.each([OLD,PRIMARY])('an assigned merchant keeps exact %s even when the other row is present',async assigned=>{
    const f=fixture([old(),primary()],[shop({assigned_channel_id:assigned,wa_method:'shared'})]);
    expect((await f.resolver.resolveByBusinessId(BIZ))?.channel.id).toBe(assigned);
    expect(bound).toContain(BIZ);
  });
  it('an already assigned alternate stays exact after preference rollback and refuses unready transport', async () => {
    const business = shop({ assigned_channel_id: PRIMARY, wa_method: 'shared' });
    const ranked = primary({ shared_routing_priority: 101 });
    expect((await fixture([old(), ranked], [business]).resolver.resolveByBusinessId(BIZ))?.channel.id).toBe(PRIMARY);
    const unready = primary({ shared_routing_priority: 101, connection_status: 'disconnected' });
    expect(await fixture([old(), unready], [business]).resolver.resolveByBusinessId(BIZ)).toBeNull();
  });
  it('keeps a shop-owned dedicated number independent of NG priority',async()=>{
    const f=fixture([dedicated(),primary(),old()],[shop({assigned_channel_id:DED,wa_method:'transfer'})]);
    expect((await f.resolver.resolveByBusinessId(BIZ))?.channel.id).toBe(DED);
  });
  it.each([
    shop({assigned_channel_id:OLD}),shop({whatsapp_channel_id:OLD}),shop({wa_method:'transfer'}),shop({wa_method:'shared'}),shop({wa_method:'dedicated'}),shop({assigned_channel_id:DED,wa_method:'dedicated'}),
  ])('failed existing channel authority never uses the new ranked primary',async business=>{
    const f=fixture([old({is_active:false}),primary(),dedicated({is_active:false}),usa()],[business]);
    expect(await f.resolver.resolveByBusinessId(BIZ)).toBeNull();
    expect(await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG')).toBeNull();
  });
  it('assigned-channel read error is fail-closed in normal and strict resolution',async()=>{
    const f=fixture([old(),primary()],[shop({assigned_channel_id:OLD})]);
    f.db.failReads.add('whatsapp_channels');
    expect(await f.resolver.resolveByBusinessId(BIZ)).toBeNull();
    await expect(f.resolver.resolveByBusinessId(BIZ,true)).rejects.toThrow('Assigned channel lookup unavailable');
    expect(await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG')).toBeNull();
  });
  it('owned dedicated history forbids ranked fallback even without an assignment',async()=>{
    const f=fixture([old(),primary(),dedicated({is_active:false})],[shop()]);
    expect(await f.resolver.resolveByBusinessId(BIZ)).toBeNull();
    expect(await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG')).toBeNull();
  });
  it('unassigned legacy Nigerian merchant can choose the new regional sender; security OTP explicit legacy stays old',async()=>{
    const f=fixture([primary(),old()],[shop()]);
    expect((await f.resolver.resolveByBusinessId(BIZ))?.channel.id).toBe(PRIMARY);
    expect((await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG'))?.channel.id).toBe(PRIMARY);
    expect((await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG',true))?.channel.id).toBe(OLD);
  });
  it('independent fallback refuses unreadable business or owned-channel lookup',async()=>{
    const f=fixture([primary(),old()],[shop()]);
    f.db.failReads.add('businesses');
    expect(await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG')).toBeNull();
    f.db.failReads.delete('businesses');
    f.db.failReads.add('whatsapp_channels');
    expect(await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG')).toBeNull();
  });
  it('an unrelated or no-country legacy fallback never picks the newly ranked NG number',async()=>{
    const f=fixture([primary(),gb(),old()],[shop({country_code:null})]);
    expect((await f.resolver.resolveByBusinessId(BIZ))?.channel.id).toBe(GB);
    expect((await f.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG'))?.channel.id).toBe(OLD);
    const foreign=fixture([primary(),gb(),old()],[shop({country_code:'GB'})]);
    expect((await foreign.resolver.getSharedChannelForUnassignedBusiness(BIZ,'NG'))?.channel.id).toBe(OLD);
  });
});


describe('own-number leave summary', () => {
  it('requires at least one candidate that the ranked database selector can use', async () => {
    const { leaveSummary } = await import('@/lib/channels/own-number-leave');
    const own = dedicated({ connection_method: 'embedded_signup' });
    const invalid = primary({ waba_id: 'invalid' });
    const business = shop({ assigned_channel_id: DED, wa_method: 'transfer' });
    const db = createMemoryDb({ whatsapp_channels: [own, invalid], businesses: [business], business_broadcasts: [] });
    expect(await leaveSummary(db as never, BIZ)).toMatchObject({ shared_available: false });
    db.tables.whatsapp_channels.push(old());
    expect(await leaveSummary(db as never, BIZ)).toMatchObject({ shared_available: true });
  });
});

describe('existing rider web sign-in completion', () => {
  it('sends the actual outbox notice only on the existing NG sender', async () => {
    const {processRow}=await import('@/lib/rider-dispatch/outbox');
    const row={id:1,business_id:null,order_id:null,job_id:null,kind:'rider_web_signed_in',recipient_phone:'2348012345678',step:'session-id',payload:{},attempts:1};
    const f=fixture([primary(),old()]);
    expect(await processRow(f.db as never,f.resolver,row)).toMatchObject({done:true});
    expect(platformSends).toEqual([OLD]);
    platformSends.length=0;
    const failed=fixture([primary(),old({is_active:false})]);
    expect(await processRow(failed.db as never,failed.resolver,row)).toMatchObject({done:false,error:'no_shared_number'});
    expect(platformSends).toHaveLength(0);
  });
});
