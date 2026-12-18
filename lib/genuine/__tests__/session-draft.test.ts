import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openVerifyDraft, sealVerifyDraft, type VerifyDraftScope } from '../session-draft';

const scope: VerifyDraftScope = { kind: 'report_location', businessId:'00000000-0000-0000-0000-000000000001',sessionId:'session-one',channelId:'channel-one',from:'2348011112222',version:7,challengeId:'00000000-0000-0000-0000-000000000002',eventId:'00000000-0000-0000-0000-000000000003' };
const setup=()=>{vi.stubEnv('GENUINE_CODE_HMAC_KEY','synthetic-verify-code-key-aaaaaaaaaaaa');vi.stubEnv('GENUINE_PHONE_HMAC_KEY','synthetic-verify-phone-key-bbbbbbbbbbbb');vi.stubEnv('PROMO_HMAC_KEY','synthetic-promo-hmac-key-cccccccccccc');vi.stubEnv('TOKEN_ENCRYPTION_KEY','00'.repeat(32));};
beforeEach(setup);afterEach(()=>vi.unstubAllEnvs());
describe('Verify session draft authenticated encryption',()=>{
  it('contains no plaintext and resumes only in its original scope',()=>{
    const value={kind:'report_location' as const,place:'Private market stall'};
    const sealed=sealVerifyDraft(scope,value);
    expect(sealed).not.toContain(value.place);expect(sealVerifyDraft(scope,value)).not.toEqual(sealed);
    expect(openVerifyDraft(scope,sealed)).toEqual(value);
    expect(openVerifyDraft({...scope,from:'+2348011112222'},sealed)).toEqual(value);
  });
  it.each([
    {businessId:'00000000-0000-0000-0000-000000000004'}, {sessionId:'session-other'}, {channelId:'channel-other'},
    {eventId:'00000000-0000-0000-0000-000000000004'}, {challengeId:'00000000-0000-0000-0000-000000000004'},
    {from:'2348011112223'}, {version:8}, {kind:'report_place' as const},
  ])('rejects changed scope or consumed version %#',change=>{
    const sealed=sealVerifyDraft(scope,{kind:'report_location',place:'Private market stall'});
    expect(openVerifyDraft({...scope,...change},sealed)).toBeNull();
  });
  it('rejects tampering, missing keys and legacy plaintext, never falling back',()=>{
    const sealed=sealVerifyDraft(scope,{kind:'report_location',place:'Private market stall'});
    const tampered=sealed.slice(0,-1)+(sealed.endsWith('0')?'1':'0');
    expect(openVerifyDraft(scope,tampered)).toBeNull();expect(openVerifyDraft(scope,'Private market stall')).toBeNull();
    vi.stubEnv('GENUINE_CODE_HMAC_KEY','');expect(openVerifyDraft(scope,sealed)).toBeNull();
    expect(()=>sealVerifyDraft(scope,{kind:'report_location',place:'Private market stall'})).toThrow('Verify draft unavailable');
  });
  it('age hashes are encrypted, authenticated and strictly validated',()=>{
    const age={...scope,kind:'age' as const,eventId:undefined};
    const payload={kind:'age' as const,digests:{mode:'bare' as const,genuineHash:'a'.repeat(64),promoHash:'b'.repeat(64)}};
    const sealed=sealVerifyDraft(age,payload);expect(sealed).not.toContain(payload.digests.genuineHash);expect(sealed).not.toContain(payload.digests.promoHash);
    expect(openVerifyDraft(age,sealed)).toEqual(payload);
    expect(()=>sealVerifyDraft(age,{kind:'age',digests:{mode:'bare',genuineHash:'bad',promoHash:null}})).toThrow();
  });
});
