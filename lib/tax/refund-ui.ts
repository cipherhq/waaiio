import { parseTaxRefundSelection } from './refund-selection';
export interface RefundLineChoice { id: string; label: string; remainingMinor: number; zeroValue?: boolean; quantity?: number }
interface RefundReadQuery extends PromiseLike<{data:any;error:unknown}> {
  eq(column:string,value:unknown):RefundReadQuery;
  neq(column:string,value:unknown):RefundReadQuery;
  single():PromiseLike<{data:any;error:unknown}>;
}
interface RefundReadClient {from(table:string):{select(columns:string):RefundReadQuery}}
interface RefundSnapshotLine { id: string; description?: string; grossAmount: number; quantity?: number }

/** Identify duplicate display names using the original sale, including lines outside this payment. */
function refundLabels(originals: RefundSnapshotLine[], allocation: { id: string }[]): Map<string, string> {
  const byId = new Map(originals.map(line => [line.id, line]));
  const counts = new Map<string, number>();
  for (const { description } of originals) {
    if (description) counts.set(description, (counts.get(description) || 0) + 1);
  }

  const occurrences = new Map<string, number>();
  const baseLabels = new Map<string, string>();
  for (const { id, description } of originals) {
    if (!description) continue;
    const occurrence = (occurrences.get(description) || 0) + 1;
    occurrences.set(description, occurrence);
    baseLabels.set(id, (counts.get(description) || 0) > 1 ? `${description} — item ${occurrence}` : description);
  }

  // Both the historical and repeated order tax IDs carry the complete parent ID.
  // Only use a relationship when the exact parent is also in the sale snapshot.
  const parentIds = new Map<string, string>();
  const addOnNames = new Map<string, string[]>();
  for (const { id, description } of originals) {
    if (!description || !id.startsWith('addon:')) continue;
    const lastColon = id.lastIndexOf(':');
    const parentId = id.slice('addon:'.length, lastColon);
    const addOnId = id.slice(lastColon + 1);
    if (!parentId.startsWith('product:') || !baseLabels.has(parentId)
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(addOnId)) continue;
    parentIds.set(id, parentId);
    addOnNames.set(parentId, [...(addOnNames.get(parentId) || []), description]);
  }

  const candidates = new Map<string, string>();
  for (const [id, base] of baseLabels) {
    const parentId = parentIds.get(id);
    const duplicate = (counts.get(byId.get(id)?.description || '') || 0) > 1;
    const duplicateParent = parentId && (counts.get(byId.get(parentId)?.description || '') || 0) > 1;
    const addOns = addOnNames.get(id);
    if (parentId && (duplicate || duplicateParent)) {
      candidates.set(id, `${base} — for ${baseLabels.get(parentId)}`);
    } else {
      candidates.set(id, duplicate && addOns?.length ? `${base} — with ${addOns.join(', ')}` : base);
    }
  }

  // Preserve unique merchant-entered names and the existing fallback labels.
  // A merchant name may itself equal one of our generated occurrence labels.
  const used = new Set(allocation.flatMap((line, index) => byId.get(line.id)?.description ? [] : [`Item ${index + 1}`]));
  const labels = new Map<string, string>();
  for (const [id, candidate] of candidates) {
    if (candidate === byId.get(id)?.description && !used.has(candidate)) {
      labels.set(id, candidate);
      used.add(candidate);
    }
  }
  for (const [id, candidate] of candidates) {
    if (labels.has(id)) continue;
    let label = candidate;
    let suffix = 1;
    while (used.has(label)) label = `${candidate} (${suffix++})`;
    labels.set(id, label);
    used.add(label);
  }
  return labels;
}

/** Display data only: the SQL authority repeats all money/hold checks at submit. */
export async function loadTaxRefundLines(db: RefundReadClient,paymentId:string,businessId:string):Promise<RefundLineChoice[]|null> {
  const {data:payment,error}=await db.from('payments').select('tax_allocation,order_id,booking_id,invoice_id')
    .eq('id',paymentId).eq('business_id',businessId).single();
  if(error||!payment) throw new Error('Payment details unavailable');
  if(!payment.tax_allocation) return null;
  const table=payment.order_id?'orders':payment.booking_id?'bookings':'invoices';
  const {data:sale,error:saleError}=await db.from(table).select('tax_snapshot')
    .eq('id',payment.order_id||payment.booking_id||payment.invoice_id).eq('business_id',businessId).single();
  const {data:refunds,error:refundError}=await db.from('refunds').select('tax_allocation')
    .eq('payment_id',paymentId).eq('business_id',businessId).neq('status','failed').neq('status','declined'); // a declined refund (M573) frees its items, as failed does
  if(saleError||refundError||!sale?.tax_snapshot||!Array.isArray(refunds)) throw new Error('Refund details unavailable');
  const originals: RefundSnapshotLine[] = sale.tax_snapshot.lines;
  const labels = refundLabels(originals, payment.tax_allocation.lines);
  return payment.tax_allocation.lines.map((line:{id:string;grossAmount:number},index:number)=>{
    const used=refunds.reduce((sum:number,refund:{tax_allocation:any})=>{
      if(!refund.tax_allocation) throw new Error('Refund allocation unavailable');
      return sum+Number(refund.tax_allocation.lines.find((r:{id:string})=>r.id===line.id)?.grossAmount||0);
    },0);
    const remainingMinor=line.grossAmount-used;
    if(!Number.isSafeInteger(remainingMinor)||remainingMinor<0) throw new Error('Refund balance unavailable');
    const original=originals.find(item=>item.id===line.id);
    return {id:line.id,label:labels.get(line.id)||`Item ${index+1}`,remainingMinor,zeroValue:original?.grossAmount===0,quantity:original?.quantity};
  });
}
export function refundLineSelection(lines:RefundLineChoice[],values:Record<string,string>) {
  const selected=lines.flatMap(line=>{
    const text=values[line.id]?.trim(); if(!text) return [];
    if(!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Use amounts with at most two decimal places');
    const grossAmount=Math.round(Number(text)*100);
    if(!Number.isSafeInteger(grossAmount)||grossAmount<0||grossAmount>line.remainingMinor) throw new Error('Refund exceeds an item’s available amount');
    return grossAmount>0?[{id:line.id,grossAmount}]:[];
  });
  const selection=parseTaxRefundSelection({mode:'lines',lines:selected})!;
  return {taxSelection:selection,amount:selected.reduce((sum,line)=>sum+line.grossAmount,0)/100};
}

export function zeroValueReturnSelection(lines:RefundLineChoice[],values:Record<string,string>){
 const items=lines.filter(line=>line.zeroValue).flatMap(line=>{
  const text=values[line.id]?.trim();if(!text)return [];
  const quantity=Number(text);
  if(!/^\d+$/.test(text)||!Number.isSafeInteger(quantity)||quantity<0||quantity>(line.quantity||0))throw new Error('Enter a valid item quantity');
  return quantity>0?[{id:line.id,quantity}]:[];
 });
 return {taxSelection:parseTaxRefundSelection({mode:'items',items})!,amount:0};
}
