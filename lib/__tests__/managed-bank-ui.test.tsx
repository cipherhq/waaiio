// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedPayment, ReceiptRecovery } from '@/app/order/[id]/managed-payment';
import type { ManagedReceipt, ManagedStatus } from '@/lib/shop/web-bank-service';
const id='11111111-1111-4111-8111-111111111111', offer='22222222-2222-4222-8222-222222222222';
const future=()=>new Date(Date.now()+600000).toISOString();
const status=():ManagedStatus=>({order_id:id,reference_code:'ORD',order_status:'pending',method:'bank_transfer',revision:1,state:'open',card_deadline:future(),bank_deadline:future(),offer_id:offer,offer_state:'open',accepted_proof_id:null,checkout_url:null});
const receipt=():ManagedReceipt=>({offer_id:offer,reference:'WB-REF',state:'open',currency:'NGN',amount_minor:123400,bank_name:'Test Bank',account_name:'Test Business',account_number:'0123456789',expires_at:future(),accepted_proof_id:null});
const fetchMock=vi.fn();
beforeEach(()=>{fetchMock.mockReset();vi.stubGlobal('fetch',fetchMock);});afterEach(()=>{cleanup();vi.unstubAllGlobals();});
describe('managed customer payment UI',()=>{
 it('bank instructions show exact amount/reference and both switch and cancel require explicit no-funds confirmation',async()=>{
  const onChange=vi.fn();fetchMock.mockResolvedValue(new Response('{"changed":true}',{status:200}));
  render(<ManagedPayment id={id} status={status()} receipt={receipt()} onChange={onChange}/>);
  expect(screen.getByText('Test Bank')).toBeTruthy();expect(screen.getByText('WB-REF')).toBeTruthy();expect(screen.getByText('0123456789')).toBeTruthy();expect(screen.getByText(/1,234/)).toBeTruthy();
  const sw=screen.getByRole('button',{name:'Switch to card'}) as HTMLButtonElement;const cancel=screen.getByRole('button',{name:'Cancel order'}) as HTMLButtonElement;
  expect(sw.disabled).toBe(true);expect(cancel.disabled).toBe(true);fireEvent.click(screen.getByRole('checkbox',{name:/not sent any funds/i}));expect(sw.disabled).toBe(false);
  fireEvent.click(sw);await waitFor(()=>expect(onChange).toHaveBeenCalledOnce());expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({action:'switch_to_card',revision:1,noFundsSent:true});
 });
 it('accepted proof freezes choices and exposes no old transfer instructions',()=>{
  render(<ManagedPayment id={id} status={{...status(),accepted_proof_id:'accepted'}} receipt={receipt()} onChange={()=>{}}/>);
  expect(screen.getByText(/Proof received/)).toBeTruthy();expect(screen.queryByRole('button',{name:'Switch to card'})).toBeNull();expect(screen.queryByRole('button',{name:'Cancel order'})).toBeNull();expect(screen.queryByText('0123456789')).toBeNull();
 });
 it('recovery sends number and code only, and success asks the server to reload the private order',async()=>{
  const reload=vi.fn();fetchMock.mockResolvedValueOnce(new Response('{"tokenId":"token"}',{status:200})).mockResolvedValueOnce(new Response('{"verified":true}',{status:200}));
  render(<ReceiptRecovery id={id} onVerified={reload}/>);fireEvent.change(screen.getByLabelText('WhatsApp number'),{target:{value:'+2348000000000'}});fireEvent.click(screen.getByRole('button',{name:'Send verification code'}));
  await waitFor(()=>expect(screen.getByLabelText('Verification code')).toBeTruthy());fireEvent.change(screen.getByLabelText('Verification code'),{target:{value:'123456'}});fireEvent.click(screen.getByRole('button',{name:'Open order'}));await waitFor(()=>expect(reload).toHaveBeenCalledOnce());
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({action:'check',tokenId:'token',phone:'+2348000000000',code:'123456'});
 });
});
