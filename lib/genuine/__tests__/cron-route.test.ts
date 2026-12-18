import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h=vi.hoisted(()=>({ service:vi.fn(), batch:vi.fn(), voidJob:vi.fn(), exportJob:vi.fn(), orphan:vi.fn(), importOrphan:vi.fn() }));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:h.service}));
vi.mock('../storage',()=>({createVerifyStorage:()=>({})}));
vi.mock('../worker',()=>({runBatchJob:h.batch,runVoidJob:h.voidJob,runExportJob:h.exportJob,runOrphanExportJob:h.orphan,runOrphanImportJob:h.importOrphan}));
import { GET } from '@/app/api/cron/genuine-jobs/route';
beforeEach(()=>{
  vi.stubEnv('CRON_SECRET','mock-cron-secret'); vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');
  h.service.mockReset().mockReturnValue({});
  for(const worker of [h.batch,h.voidJob,h.exportJob,h.orphan,h.importOrphan]) worker.mockReset().mockResolvedValue('idle');
});
afterEach(()=>vi.unstubAllEnvs());
const request=(secret?:string)=>new NextRequest('https://local.test/api/cron/genuine-jobs',secret?{headers:{authorization:'Bearer '+secret}}:undefined);
describe('Verify cron actual handler',()=>{
  it('requires cron authorization and leaves storage/DB untouched when rollout off',async()=>{
    expect((await GET(request('wrong'))).status).toBe(401);
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');
    expect(await (await GET(request('mock-cron-secret'))).json()).toEqual({ok:true,enabled:false});
    expect(h.service).not.toHaveBeenCalled();
    expect(h.batch).not.toHaveBeenCalled();
  });
  it('runs four fenced workers and returns generic retry labels without raw exception detail',async()=>{
    h.exportJob.mockRejectedValueOnce(new Error('RAW_PROVIDER_RESPONSE_OR_CODE'));
    const response=await GET(request('mock-cron-secret'));
    expect(await response.json()).toEqual({ok:false,outcomes:['idle','idle','retry_pending','idle','idle']});
    expect(h.service).toHaveBeenCalledWith({requestTimeoutMs:15000});
    expect(h.orphan).toHaveBeenCalledTimes(1);
    expect(h.importOrphan).toHaveBeenCalledTimes(1);
  });
});
