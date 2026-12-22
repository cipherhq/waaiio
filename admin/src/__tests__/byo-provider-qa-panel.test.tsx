import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const h=vi.hoisted(()=>({role:'admin',identity:{verified:true,logicalEnvironment:'staging',apiOrigin:'https://staging.waaiio.com'},get:vi.fn(),base:'https://staging.waaiio.com'}));
vi.mock('@/components/AdminLayout',()=>({useAdminSession:()=>({role:h.role})}));
vi.mock('@/lib/buildIdentity',()=>({ADMIN_BUILD_IDENTITY:h.identity}));
vi.mock('@/lib/adminApi',()=>({getAdminApiBase:()=>h.base,adminApiGet:h.get}));
import { ByoProviderQaPanel } from '@/components/ByoProviderQaPanel';
beforeEach(()=>{h.role='admin';h.identity.verified=true;h.identity.logicalEnvironment='staging';h.identity.apiOrigin='https://staging.waaiio.com';h.base='https://staging.waaiio.com';h.get.mockReset();});
describe('stage connected provider QA UI',()=>{
  it('only runs manual read and suppresses duplicate while pending; shows safe split',async()=>{
    let finish:any;h.get.mockReturnValue(new Promise(resolve=>finish=resolve));render(<ByoProviderQaPanel/>);expect(h.get).not.toHaveBeenCalled();
    const button=screen.getByRole('button',{name:'Check provider allocation'});fireEvent.click(button);expect(button).toBeDisabled();fireEvent.click(button);expect(h.get).toHaveBeenCalledTimes(1);
    await act(async()=>finish({ok:true,json:async()=>({status:'confirmed',testMode:true,reference:'fixture-reference',amountMinor:100000,currency:'NGN',providerStatus:'success',gatewayFeeMinor:1500,merchantMinor:97500,waaiioMinor:1000,subaccountMatches:true,extra:'do not render'})}));
    expect(await screen.findByText('Sandbox allocation confirmed')).toBeInTheDocument();expect(screen.getByText('Gross: ₦1000.00')).toBeInTheDocument();expect(screen.getByText('Reference: fixture-reference')).toBeInTheDocument();expect(screen.getByText('Provider status: Success')).toBeInTheDocument();expect(screen.getByText('Merchant allocation: ₦975.00')).toBeInTheDocument();expect(screen.queryByText('do not render')).not.toBeInTheDocument();
  });
  it.each(['production','unverified','staff','wrong api'])('hides for %s',mode=>{if(mode==='production')h.identity.logicalEnvironment='production';if(mode==='unverified')h.identity.verified=false;if(mode==='staff')h.role='finance';if(mode==='wrong api')h.base='https://www.waaiio.com';render(<ByoProviderQaPanel/>);expect(screen.queryByRole('button')).not.toBeInTheDocument();expect(h.get).not.toHaveBeenCalled();});
  it('missing evidence is not confirmation',async()=>{h.get.mockResolvedValue({ok:true,json:async()=>({status:'unavailable',testMode:true,gatewayFeeMinor:1500})});render(<ByoProviderQaPanel/>);fireEvent.click(screen.getByRole('button'));await waitFor(()=>expect(screen.getByText('Provider split evidence unavailable')).toBeInTheDocument());expect(screen.queryByText('Sandbox allocation confirmed')).not.toBeInTheDocument();});
});
