import {attributedLabels,workflowLabels,workflowLabel} from './workflow-attribution.js';
import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {uuid,address,requireThat} from './common.js';
import {NETWORK,USDC} from '../payments.js';
const money=z.string().regex(/^\d+$/);
export const ledgerFilters=z.object({workflowId:workflowLabel.optional(),runId:workflowLabel.optional(),stepId:workflowLabel.optional(),merchantId:uuid.optional(),state:z.enum(['reserved','signed','settled']).optional(),from:z.string().datetime().optional(),to:z.string().datetime().optional()}).strict().refine(q=>!q.from||!q.to||Date.parse(q.from)<=Date.parse(q.to),'from must not exceed to');
export const ledgerInput=ledgerFilters.safeExtend({after:uuid.optional(),limit:z.number().int().min(1).max(100).default(20)});
const item=z.object({taskId:uuid,attribution:workflowLabels.nullable(),operationId:uuid.nullable(),resultHash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),receiptRecorded:z.boolean(),recurringAgreementId:uuid.nullable(),recurringSlot:z.number().int().nonnegative().nullable(),intentId:uuid.nullable(),merchantId:uuid.nullable(),payee:address,amountAtomic:money,state:z.enum(['reserved','signed','settled']),transaction:z.string().nullable(),reservationCreatedAt:z.string().datetime().nullable(),delivery:z.enum(['delivered','not_observed']),verification:z.enum(['accepted','disputed','not_observed']),usefulness:z.enum(['useful','not_useful','uncertain','not_reported']),gasCostWei:z.null(),gasObservation:z.literal('not_recorded')}).strict();
const meta={network:z.literal(NETWORK),asset:z.literal(USDC),decimals:z.literal(6),scope:z.enum(['owned_local_reservations','observer_selected_reservations']),settlementEvidence:z.literal('local_runtime_record_not_fresh_chain_verification'),authorizesPayment:z.literal(false)};
export const ledgerPage=z.object({protocol:z.literal('402mob.purchase-ledger.v1'),...meta,items:z.array(item),nextCursor:uuid.nullable(),hasMore:z.boolean(),dateBasis:z.literal('reservation_created_at'),pagination:z.literal('task_id_ascending_current_snapshot')}).strict();
const totals=z.object({purchases:z.number().int().nonnegative(),settledAtomic:money,unresolvedAtomic:money,delivered:z.number().int(),accepted:z.number().int(),disputed:z.number().int(),useful:z.number().int(),notUseful:z.number().int(),uncertain:z.number().int(),notReported:z.number().int(),gasCostWei:z.null(),gasObservation:z.literal('not_recorded')}).strict();
export const purchaseCosts=z.object({protocol:z.literal('402mob.purchase-costs.v1'),...meta,totals,unknownReservationDates:z.number().int(),dateBasis:z.literal('reservation_created_at')}).strict();
export const sellerOutcomes=z.object({protocol:z.literal('402mob.seller-outcomes.v1'),...meta,sellers:z.array(z.object({merchantId:uuid.nullable(),payee:address,totals}).strict()),ranking:z.literal('none')}).strict();
export const workflowCostInput=ledgerFilters.safeExtend({workflowId:workflowLabel,runId:workflowLabel});
export const workflowCosts=z.object({protocol:z.literal('402mob.workflow-costs.v1'),...meta,workflowId:workflowLabel,runId:workflowLabel,stepId:workflowLabel.nullable(),totals,attributionSource:z.literal('private_agent_labels'),modelCosts:z.literal('not_recorded'),revenue:z.literal('not_recorded'),dateBasis:z.literal('reservation_created_at')}).strict();
function summarize(rows:z.infer<typeof item>[]){
 let settled=0n,held=0n;for(const r of rows){if(r.state==='settled')settled+=BigInt(r.amountAtomic);else held+=BigInt(r.amountAtomic);}
 const count=(f:(r:z.infer<typeof item>)=>boolean)=>rows.filter(f).length;
 return {purchases:rows.length,settledAtomic:String(settled),unresolvedAtomic:String(held),delivered:count(r=>r.delivery==='delivered'),accepted:count(r=>r.verification==='accepted'),disputed:count(r=>r.verification==='disputed'),useful:count(r=>r.usefulness==='useful'),notUseful:count(r=>r.usefulness==='not_useful'),uncertain:count(r=>r.usefulness==='uncertain'),notReported:count(r=>r.usefulness==='not_reported'),gasCostWei:null,gasObservation:'not_recorded' as const};
}
const context={network:NETWORK,asset:USDC,decimals:6,scope:'owned_local_reservations',settlementEvidence:'local_runtime_record_not_fresh_chain_verification',authorizesPayment:false} as const;
export class PurchaseLedger{
 constructor(readonly runtime:BuyerRuntime,readonly owner:string,readonly allowedTaskIds?:ReadonlySet<string>){}
 private rows(filters:z.infer<typeof ledgerFilters>){
  this.runtime.wallet.policy(this.owner);
  const store=this.runtime.wallet.store;
  return store.snapshot(()=>{
   const result:z.infer<typeof item>[]=[];
   for(const row of store.db.prepare('SELECT job FROM reservations WHERE delegation=? ORDER BY job').all(this.owner)){
    const id=String(row.job);if(this.allowedTaskIds&&!this.allowedTaskIds.has(id))continue;const r=this.runtime.wallet.reservation(id)!;requireThat(r.delegation===this.owner,'ledger_owner_mismatch');
    const job=this.runtime.core.get(id);requireThat(!job||job.owner===this.owner,'ledger_owner_mismatch');
    const view=job?this.runtime.view(id,this.owner):null;
    const intent=store.db.prepare('SELECT id FROM buyer_intents WHERE task_id=? AND owner=?').get(id,this.owner);
    const feedback=intent?store.db.prepare('SELECT body FROM purchase_session_feedback WHERE intent_id=? AND owner=?').get(String(intent.id),this.owner):null;
    const recurring=store.db.prepare('SELECT agreement_id,slot FROM recurring_occurrences WHERE task_id=? AND owner=?').get(id,this.owner);
    const date=store.db.prepare('SELECT created_at FROM purchase_ledger_times WHERE job=?').get(id);
    const time=date?new Date(Number(date.created_at)).toISOString():null;
    const attribution=attributedLabels(this.runtime,this.owner,id,intent?String(intent.id):null);
    if(filters.workflowId&&attribution?.workflowId!==filters.workflowId||filters.runId&&attribution?.runId!==filters.runId||filters.stepId&&attribution?.stepId!==filters.stepId)continue;
    const entry=item.parse({taskId:id,attribution,operationId:view?.operationId??null,resultHash:view?.resultHash??null,receiptRecorded:view?.receiptRecorded??false,recurringAgreementId:recurring?String(recurring.agreement_id):null,recurringSlot:recurring?Number(recurring.slot):null,intentId:intent?String(intent.id):null,merchantId:view?.merchantId??null,payee:r.authorization.to.toLowerCase(),amountAtomic:r.amount,state:r.status,transaction:r.transaction,reservationCreatedAt:time,delivery:view?.resultBase64?'delivered':'not_observed',verification:view?.verdict??'not_observed',usefulness:feedback?JSON.parse(String(feedback.body)).usefulness:'not_reported',gasCostWei:null,gasObservation:'not_recorded'});
    if(filters.merchantId&&entry.merchantId!==filters.merchantId||filters.state&&entry.state!==filters.state)continue;
    if((filters.from||filters.to)&&(!time||(filters.from&&Date.parse(time)<Date.parse(filters.from))||(filters.to&&Date.parse(time)>=Date.parse(filters.to))))continue;
    result.push(entry);
   }return result;
  });
 }
 workflow(value:unknown){const q=workflowCostInput.parse(value),rows=this.rows(q);return workflowCosts.parse({protocol:'402mob.workflow-costs.v1',...context,...(this.allowedTaskIds?{scope:'observer_selected_reservations'}:{}),workflowId:q.workflowId,runId:q.runId,stepId:q.stepId??null,totals:summarize(rows),attributionSource:'private_agent_labels',modelCosts:'not_recorded',revenue:'not_recorded',dateBasis:'reservation_created_at'});}
 list(value:unknown){const q=ledgerInput.parse(value),rows=this.rows(q).filter(r=>!q.after||r.taskId>q.after),items=rows.slice(0,q.limit),hasMore=rows.length>q.limit;return ledgerPage.parse({protocol:'402mob.purchase-ledger.v1',...context,...(this.allowedTaskIds?{scope:'observer_selected_reservations'}:{}),items,nextCursor:hasMore?items.at(-1)!.taskId:null,hasMore,dateBasis:'reservation_created_at',pagination:'task_id_ascending_current_snapshot'});}
 costs(value:unknown){const rows=this.rows(ledgerFilters.parse(value));return purchaseCosts.parse({protocol:'402mob.purchase-costs.v1',...context,...(this.allowedTaskIds?{scope:'observer_selected_reservations'}:{}),totals:summarize(rows),unknownReservationDates:rows.filter(r=>!r.reservationCreatedAt).length,dateBasis:'reservation_created_at'});}
 sellers(value:unknown){const rows=this.rows(ledgerFilters.parse(value)),groups=new Map<string,z.infer<typeof item>[]>();for(const r of rows){const key=(r.merchantId??'unknown')+':'+r.payee;groups.set(key,[...(groups.get(key)??[]),r]);}return sellerOutcomes.parse({protocol:'402mob.seller-outcomes.v1',...context,...(this.allowedTaskIds?{scope:'observer_selected_reservations'}:{}),sellers:[...groups.values()].map(r=>({merchantId:r[0]!.merchantId,payee:r[0]!.payee,totals:summarize(r)})),ranking:'none'});}
}
