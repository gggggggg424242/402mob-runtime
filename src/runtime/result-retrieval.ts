import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {buyerView} from './buyer.js';
import {uuid,digest,requireThat,sha256} from './common.js';
export const purchaseResultManifest=z.object({protocol:z.literal('402mob.purchase-result.v1'),taskId:uuid,merchantId:uuid,operationId:uuid,transaction:z.string().regex(/^0x[0-9a-fA-F]{64}$/),sha256:digest,bytes:z.number().int().min(0).max(49152),contentType:z.enum(['application/json','text/plain','text/plain; charset=utf-8']),payment:z.literal('settled'),verification:z.literal('accepted'),receiptRecorded:z.literal(true),retrieval:z.object({command:z.literal('get_task_result'),arguments:z.object({id:uuid}).strict()}).strict(),authorizesPayment:z.literal(false)}).strict();
export function verifiedPurchaseBytes(value:unknown){
 const v=buyerView.parse(value);
 requireThat(v.status==='complete'&&v.payment==='settled'&&v.verdict==='accepted'&&v.receiptRecorded&&v.operationId&&v.transaction&&v.resultBase64!==null&&v.resultHash,'purchase_result_not_ready');
 requireThat(v.kind==='prepared_artifact'?Boolean(v.offerId):v.offerId===undefined,'purchase_result_identity_mismatch');
 const bytes=Buffer.from(v.resultBase64,'base64');
 requireThat(bytes.toString('base64')===v.resultBase64&&bytes.length<=49152&&sha256(bytes)===v.resultHash,'purchase_result_hash_mismatch');
 return {view:v,bytes};
}
export function resultManifest(runtime:BuyerRuntime,owner:string,id:string){
 const {view:v,bytes}=verifiedPurchaseBytes(runtime.view(id,owner));
 const job=runtime.core.get(id)!;
 const state=job.state as {terms?:{contentType?:string}};
 return purchaseResultManifest.parse({protocol:'402mob.purchase-result.v1',taskId:id,merchantId:v.merchantId,operationId:v.operationId,transaction:v.transaction,sha256:v.resultHash,bytes:bytes.length,contentType:v.kind==='prepared_artifact'?state.terms?.contentType:'application/json',payment:v.payment,verification:v.verdict,receiptRecorded:v.receiptRecorded,retrieval:{command:'get_task_result',arguments:{id}},authorizesPayment:false});
}
