import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h=vi.hoisted(()=>({ service:vi.fn(), rpc:vi.fn(), batch:vi.fn(), voidJob:vi.fn(), exportJob:vi.fn(), orphan:vi.fn(), importOrphan:vi.fn(), retention:vi.fn(), digest:vi.fn(), ceiling:vi.fn(), ceilingCleanup:vi.fn() }));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:h.service}));
vi.mock('../storage',()=>({createVerifyStorage:()=>({})}));
vi.mock('../dashboard-jobs',()=>({runVerifyRetention:h.retention,runVerifyDigest:h.digest,runVerifyCeilingAlerts:h.ceiling,runVerifyCeilingCleanup:h.ceilingCleanup}));
vi.mock('../worker',()=>({runBatchJob:h.batch,runVoidJob:h.voidJob,runExportJob:h.exportJob,runOrphanExportJob:h.orphan,runOrphanImportJob:h.importOrphan}));
import { GET } from '@/app/api/cron/genuine-jobs/route';
beforeEach(()=>{
  vi.stubEnv('CRON_SECRET','mock-cron-secret'); vi.stubEnv('WAAIIO_VERIFY_ENABLED','true'); vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');
  h.rpc.mockReset().mockResolvedValue({data:true,error:null});
  h.service.mockReset().mockReturnValue({rpc:h.rpc});
  for(const worker of [h.batch,h.voidJob,h.exportJob,h.orphan,h.importOrphan,h.retention,h.digest,h.ceiling,h.ceilingCleanup]) worker.mockReset().mockResolvedValue('idle');
});
afterEach(()=>vi.unstubAllEnvs());
const request=(secret?:string)=>new NextRequest('https://local.test/api/cron/genuine-jobs',secret?{headers:{authorization:'Bearer '+secret}}:undefined);
describe('Verify cron actual handler',()=>{
  it('requires cron authorization and leaves storage/DB untouched when rollout off',async()=>{
    expect((await GET(request('wrong'))).status).toBe(401);
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');
    vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','false');
    expect(await (await GET(request('mock-cron-secret'))).json()).toEqual({ok:true,enabled:false});
    expect(h.service).not.toHaveBeenCalled();
    expect(h.batch).not.toHaveBeenCalled();
    expect(h.retention).not.toHaveBeenCalled();
    expect(h.digest).not.toHaveBeenCalled();
    expect(h.ceiling).not.toHaveBeenCalled();
  });
  it('selects maintenance only for a paused deployment or durable rollout',async()=>{
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');
    const response=await GET(request('mock-cron-secret'));
    expect(await response.json()).toMatchObject({ok:true,maintenance_only:true});
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.batch.mock.lastCall?.[3]).toBe(true);
    expect(h.exportJob.mock.lastCall?.[3]).toBe(true);
    expect(h.voidJob).toHaveBeenCalled();
    expect(h.importOrphan).toHaveBeenCalled();
    expect(h.orphan).toHaveBeenCalled();
    expect(h.retention).toHaveBeenCalled();
    expect(h.digest).not.toHaveBeenCalled();
    expect(h.ceiling).not.toHaveBeenCalled();
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');
    h.rpc.mockResolvedValueOnce({data:false,error:null});
    expect(await (await GET(request('mock-cron-secret'))).json()).toMatchObject({maintenance_only:true});
    expect(h.batch.mock.lastCall?.[3]).toBe(true);
  });
  it('runs the fenced workers and returns generic retry labels without raw exception detail',async()=>{
    h.exportJob.mockRejectedValueOnce(new Error('RAW_PROVIDER_RESPONSE_OR_CODE'));
    const response=await GET(request('mock-cron-secret'));
    expect(await response.json()).toEqual({ok:false,maintenance_only:false,outcomes:['idle','idle','retry_pending','idle','idle','idle','idle','idle','idle']});
    expect(h.service).toHaveBeenCalledWith({requestTimeoutMs:15000});
    expect(h.orphan).toHaveBeenCalledTimes(1);
    expect(h.importOrphan).toHaveBeenCalledTimes(1);
    expect(h.retention).toHaveBeenCalledTimes(1);
    expect(h.digest).toHaveBeenCalledTimes(1);
    expect(h.ceiling).toHaveBeenCalledTimes(1);
    expect(h.ceilingCleanup).toHaveBeenCalledTimes(1);
  });
});
