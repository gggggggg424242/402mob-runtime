import {z} from 'zod';
import {USDC,NETWORK} from '../payments.js';
import {address,atomic,canonical,date,digest,faultCode,requireThat,uuid} from './common.js';
import {privateTicket,quoteHash} from './protocol.js';
import type {SellerRuntime} from './seller.js';

const transaction=z.string().regex(/^0x[0-9a-f]{64}$/);
const money=z.string().regex(/^\d+$/);
const check=z.object({status:z.enum(['confirmed','mismatch','unavailable']),reason:z.enum(['transfer_confirmed','transfer_mismatch','transaction_reverted','transaction_mismatch','chain_confirming','chain_unavailable']),checkedAt:date}).strict();
const payment=z.object({operationId:uuid,transaction,confirmedAt:date}).strict();
const record=z.object({taskId:uuid,merchantId:uuid,buyer:address,payee:address,amountAtomic:atomic,quoteTermsHash:digest,firstObservedAt:date,payment:payment.nullable(),reconciliation:check.nullable()}).strict();
export const sellerSalesFilters=z.object({from:date.optional(),to:date.optional()}).strict().refine(q=>!q.from||!q.to||Date.parse(q.from)<=Date.parse(q.to),'from must not exceed to');
export const sellerSalesInput=sellerSalesFilters.safeExtend({after:uuid.optional(),limit:z.number().int().min(1).max(100).default(20)});
const sale=record.extend({jobStatus:z.enum(['active','complete','rejected','needs_attention']),delivery:z.enum(['delivered','not_observed']),resultHash:digest.nullable(),buyerAcceptance:z.literal('not_observed')}).strict();
const meta={network:z.literal(NETWORK),asset:z.literal(USDC),decimals:z.literal(6),merchantId:uuid,payee:address,scope:z.literal('local_seller_work_tickets'),dateBasis:z.literal('first_quote_observed_at'),unrecordedJobs:z.number().int().nonnegative(),authorizesPayment:z.literal(false)};
export const sellerSalesPage=z.object({protocol:z.literal('402mob.seller-sales.v1'),...meta,items:z.array(sale),nextCursor:uuid.nullable(),hasMore:z.boolean()}).strict();
export const sellerEarnings=z.object({protocol:z.literal('402mob.seller-earnings.v1'),...meta,quotedWork:z.number().int().nonnegative(),recordedPayments:z.number().int().nonnegative(),recordedReceivedAtomic:money,unconfirmedQuotedAtomic:money,latestCheckConfirmedAtomic:money,latestCheckMismatchAtomic:money,latestCheckUnavailableAtomic:money,notReconciledAtomic:money,deliveredPaidWork:z.number().int().nonnegative(),paidDeliveryNotObserved:z.number().int().nonnegative(),evidence:z.literal('historical_local_confirmations_with_latest_explicit_chain_observations'),profit:z.null(),gasCosts:z.literal('not_recorded'),modelCosts:z.literal('not_recorded'),refunds:z.literal('not_tracked')}).strict();
export const sellerReconcileInput=z.object({id:uuid}).strict();
export const sellerReconcileResult=z.object({protocol:z.literal('402mob.seller-sale-reconciliation.v1'),sale,observation:check,authorizesPayment:z.literal(false),executesWork:z.literal(false)}).strict();

/** Local seller records. No wallet-balance inference, public aggregation or hosted sale import. */
export class SellerLedger {
 constructor(readonly runtime:SellerRuntime){}
 private owned(id:string){const j=this.runtime.core.get(id);requireThat(j&&j.profile===this.runtime.name&&j.owner===this.runtime.config.merchantId,'job_not_found');return j;}
 private read(id:string){
  this.owned(id);const row=this.runtime.store.db.prepare('SELECT body,transaction_hash,operation_id FROM seller_sales WHERE task_id=?').get(id);
  if(!row)return undefined;
  const r=record.parse(JSON.parse(String(row.body)));
  requireThat(r.taskId===id&&r.merchantId===this.runtime.config.merchantId&&r.payee.toLowerCase()===this.runtime.address.toLowerCase()&&(r.payment?.transaction??null)===row.transaction_hash&&(r.payment?.operationId??null)===row.operation_id,'sale_record_mismatch');return r;
 }
 private save(r:z.infer<typeof record>){
  const parsed=record.parse(r);
  if(parsed.payment){const used=this.runtime.store.db.prepare('SELECT task_id FROM seller_sales WHERE transaction_hash=? OR operation_id=?').get(parsed.payment.transaction,parsed.payment.operationId);requireThat(!used||used.task_id===parsed.taskId,'payment_reused_for_other_work');}
  this.runtime.store.db.prepare('INSERT INTO seller_sales(task_id,transaction_hash,operation_id,body) VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET transaction_hash=excluded.transaction_hash,operation_id=excluded.operation_id,body=excluded.body').run(parsed.taskId,parsed.payment?.transaction??null,parsed.payment?.operationId??null,canonical(parsed));
 }
 /** Called only after the runner validates quote, input and configured service terms. */
 observeQuote(input:z.infer<typeof privateTicket>){
  const t=privateTicket.parse(input);requireThat(t.merchantId===this.runtime.config.merchantId&&t.quote&&quoteHash(t)===t.quote.termsHash,'sale_terms_mismatch');
  this.runtime.store.transaction(()=>{
   this.owned(t.id);const old=this.read(t.id);
   const terms={taskId:t.id,merchantId:t.merchantId,buyer:address.parse(t.buyer).toLowerCase(),payee:this.runtime.address.toLowerCase(),amountAtomic:t.quote!.amountAtomic,quoteTermsHash:t.quote!.termsHash};
   if(old?.payment)requireThat(canonical({...terms,firstObservedAt:old.firstObservedAt,payment:old.payment,reconciliation:old.reconciliation})===canonical(old),'sale_terms_mismatch');
   this.save({...terms,firstObservedAt:old?.firstObservedAt??new Date(this.runtime.clock()).toISOString(),payment:old?.payment??null,reconciliation:old?.reconciliation??null});
  });
 }
 /** Called after Base transfer confirmation and before execution. Does not mark delivery. */
 recordFunding(input:z.infer<typeof privateTicket>){
  const t=privateTicket.parse(input);
  this.runtime.store.transaction(()=>{
   const r=this.read(t.id);requireThat(r&&t.quote&&t.merchantId===r.merchantId&&t.buyer.toLowerCase()===r.buyer.toLowerCase()&&t.quote.termsHash===r.quoteTermsHash&&quoteHash(t)===r.quoteTermsHash&&t.payment.operationId&&t.payment.transaction,'sale_terms_mismatch');
   const tx=transaction.parse(t.payment.transaction.toLowerCase());
   if(r.payment){requireThat(r.payment.transaction===tx&&r.payment.operationId===t.payment.operationId,'sale_payment_changed');return;}
   const key='seller-payment:'+tx;
   // Older runners retained the transaction spelling supplied by the service.
   for(const row of this.runtime.store.db.prepare('SELECT key FROM metadata WHERE lower(key)=?').all(key))requireThat(this.runtime.store.get(String(row.key))===t.id,'payment_reused_for_other_work');
   this.save({...r,payment:{operationId:t.payment.operationId,transaction:tx,confirmedAt:new Date(this.runtime.clock()).toISOString()}});
   this.runtime.store.put(key,t.id);
  });
 }
 private view(r:z.infer<typeof record>){
  const j=this.owned(r.taskId),s=j.state as {outputHash?:unknown};
  const delivered=j.status==='complete'&&digest.safeParse(s.outputHash).success;
  return sale.parse({...r,jobStatus:j.status,delivery:delivered?'delivered':'not_observed',resultHash:delivered?s.outputHash:null,buyerAcceptance:'not_observed'});
 }
 private all(){return this.runtime.store.db.prepare('SELECT s.task_id FROM seller_sales s JOIN jobs j ON j.id=s.task_id WHERE j.profile=? AND j.owner=? ORDER BY s.task_id').all(this.runtime.name,this.runtime.config.merchantId!).map(row=>this.read(String(row.task_id))!);}
 private metadata(){return {network:NETWORK,asset:USDC,decimals:6,merchantId:this.runtime.config.merchantId!,payee:this.runtime.address,scope:'local_seller_work_tickets',dateBasis:'first_quote_observed_at',unrecordedJobs:Number(this.runtime.store.db.prepare('SELECT COUNT(*) n FROM jobs j LEFT JOIN seller_sales s ON s.task_id=j.id WHERE j.profile=? AND j.owner=? AND s.task_id IS NULL').get(this.runtime.name,this.runtime.config.merchantId!)!.n),authorizesPayment:false} as const;}
 private filtered(q:z.infer<typeof sellerSalesFilters>){return this.all().filter(r=>(!q.from||Date.parse(r.firstObservedAt)>=Date.parse(q.from))&&(!q.to||Date.parse(r.firstObservedAt)<Date.parse(q.to)));}
 list(value:unknown){const q=sellerSalesInput.parse(value);return this.runtime.store.snapshot(()=>{const rows=this.filtered(q).filter(r=>!q.after||r.taskId>q.after),items=rows.slice(0,q.limit).map(r=>this.view(r)),hasMore=rows.length>q.limit;return sellerSalesPage.parse({protocol:'402mob.seller-sales.v1',...this.metadata(),items,nextCursor:hasMore?items.at(-1)!.taskId:null,hasMore});});}
 earnings(value:unknown){const q=sellerSalesFilters.parse(value);return this.runtime.store.snapshot(()=>{
  const rows=this.filtered(q),paid=rows.filter(r=>r.payment),sum=(rs:typeof rows)=>String(rs.reduce((n,r)=>n+BigInt(r.amountAtomic),0n)),delivered=paid.filter(r=>this.view(r).delivery==='delivered').length;
  return sellerEarnings.parse({protocol:'402mob.seller-earnings.v1',...this.metadata(),quotedWork:rows.length,recordedPayments:paid.length,recordedReceivedAtomic:sum(paid),unconfirmedQuotedAtomic:sum(rows.filter(r=>!r.payment)),latestCheckConfirmedAtomic:sum(paid.filter(r=>r.reconciliation?.status==='confirmed')),latestCheckMismatchAtomic:sum(paid.filter(r=>r.reconciliation?.status==='mismatch')),latestCheckUnavailableAtomic:sum(paid.filter(r=>r.reconciliation?.status==='unavailable')),notReconciledAtomic:sum(paid.filter(r=>!r.reconciliation)),deliveredPaidWork:delivered,paidDeliveryNotObserved:paid.length-delivered,evidence:'historical_local_confirmations_with_latest_explicit_chain_observations',profit:null,gasCosts:'not_recorded',modelCosts:'not_recorded',refunds:'not_tracked'});
 });}
 async reconcile(value:unknown){
  const {id}=sellerReconcileInput.parse(value),key='seller-sale-check:'+id;
  const start=this.runtime.store.transaction(()=>{const r=this.read(id);requireThat(r,'sale_not_recorded');requireThat(r.payment,'sale_payment_not_recorded');const seq=z.number().int().nonnegative().parse(this.runtime.store.get(key)??0)+1;this.runtime.store.put(key,seq);return {r,seq};});
  let status:z.infer<typeof check>['status']='confirmed',reason:z.infer<typeof check>['reason']='transfer_confirmed';
  try {await this.runtime.chain.confirmTransfer({transaction:start.r.payment!.transaction,from:start.r.buyer,to:start.r.payee,amount:start.r.amountAtomic});}
  catch(e){const code=faultCode(e);if(code==='transfer_mismatch'||code==='transaction_reverted'||code==='transaction_mismatch'){status='mismatch';reason=code;}else{status='unavailable';reason=code==='chain_confirming'?'chain_confirming':'chain_unavailable';}}
  const observation=check.parse({status,reason,checkedAt:new Date(this.runtime.clock()).toISOString()});
  return this.runtime.store.transaction(()=>{
   requireThat(this.runtime.store.get(key)===start.seq,'sale_reconciliation_superseded');
   const current=this.read(id);requireThat(current&&canonical({...current,reconciliation:null})===canonical({...start.r,reconciliation:null}),'sale_terms_mismatch');
   this.save({...current,reconciliation:observation});
   return sellerReconcileResult.parse({protocol:'402mob.seller-sale-reconciliation.v1',sale:this.view({...current,reconciliation:observation}),observation,authorizesPayment:false,executesWork:false});
  });
 }
}
