import {z} from 'zod';
import {verifyMessage,type Address,type Hex} from 'viem';
import {canonical} from './crypto.js';
import {boundedJson,contentHash,hexHash,jobId,signatureSchema,walletAddress} from './protected-work-core.js';
import type {ChainSnapshot} from './protected-work-chain.js';
import type {ProtectedPolicy} from './protected-policy.js';
import {INSPECTION_VERIFIER_HASH} from './inspection-verifier.js';
export {INSPECTION_VERIFIER_HASH};
export const INSPECTION_PROTOCOL='402mob.protected-inspection.v1';
export const inspectionAmount=z.string().regex(/^(?:0|[1-9][0-9]{0,5}|1000000)$/);
export const inspectionPlanSchema=z.object({
 version:z.literal('buyer-probe-v1'),targetUrl:z.string().url().max(2048).refine(v=>{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password&&!u.hash&&(!u.port||u.port==='443')&&u.href===v;},'Exact HTTPS URL without credentials, fragment or nonstandard port required'),
 method:z.literal('GET'),paymentRecipient:walletAddress,maxTestAmountAtomic:inspectionAmount,maxPaidAttempts:z.literal(1),
}).strict();
export type InspectionPlan=z.infer<typeof inspectionPlanSchema>;
export const inspectionTaskSchema=z.object({version:z.literal('funded-inspection-v1'),requestId:z.string().uuid(),proposalId:z.string().uuid(),proposalTermsHash:z.string().regex(/^[a-f0-9]{64}$/),plan:inspectionPlanSchema}).strict();
export type InspectionTask=z.infer<typeof inspectionTaskSchema>;
export const observationSchema=z.object({observedAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),probeNonce:hexHash,
 transport:z.enum(['http','error']),statusCode:z.number().int().min(100).max(599).nullable(),responseHash:hexHash.nullable(),
 authorizationIssued:z.boolean(),paymentAmountAtomic:inspectionAmount,paymentTransaction:hexHash.nullable(),
}).strict();
export type ProbeObservation=z.infer<typeof observationSchema>;
export const classificationSchema=z.enum(['payment_confirmed_response_received','payment_confirmed_endpoint_failure','payment_outcome_unresolved','unpaid_response','transport_failure']);
export const inspectionResultSchema=z.object({version:z.literal('inspection-result-v1'),observation:observationSchema,buyerSignature:signatureSchema,classification:classificationSchema}).strict();
export type InspectionResult=z.infer<typeof inspectionResultSchema>;
export function probeNonce(contract:Address,id:Hex):Hex{return contentHash({protocol:INSPECTION_PROTOCOL,chainId:8453,contract:contract.toLowerCase(),jobId:id,action:'one-test-authorization'});}
export function observationMessage(contract:Address,id:Hex,observation:ProbeObservation):string{return '402Mob buyer probe observation\n'+canonical({protocol:INSPECTION_PROTOCOL,chainId:8453,contract:contract.toLowerCase(),jobId:id,observation});}
export function classifyObservation(o:ProbeObservation):z.infer<typeof classificationSchema>{
 if(o.paymentTransaction)return o.transport==='http'&&o.statusCode!==null&&o.statusCode>=200&&o.statusCode<300?'payment_confirmed_response_received':'payment_confirmed_endpoint_failure';
 if(o.authorizationIssued)return 'payment_outcome_unresolved';
 return o.transport==='http'?'unpaid_response':'transport_failure';
}
export function prepareInspection(raw:unknown){const task=inspectionTaskSchema.parse(raw);boundedJson(task);return {task,workHash:contentHash(task)};}
export interface InspectionTransfer {transaction:Hex;buyer:Address;recipient:Address;amount:bigint;nonce:Hex;observedAt:number}
export function inspectionPolicy(contract:Address,confirmTransfer:(input:InspectionTransfer)=>Promise<boolean>):ProtectedPolicy {
 return {protocol:INSPECTION_PROTOCOL,verifierHash:INSPECTION_VERIFIER_HASH,taskSchema:inspectionTaskSchema,prepare:prepareInspection,
 async evaluate(snapshot:ChainSnapshot,bundle){
  const prepared=prepareInspection(bundle.task),task=prepared.task,parsed=inspectionResultSchema.safeParse(bundle.result);if(!parsed.success)return false;
  const {observation:o,buyerSignature,classification}=parsed.data,j=snapshot.job,id=jobId(contract,j.terms);
  if(prepared.workHash!==j.terms.workHash||j.terms.verifierHash!==INSPECTION_VERIFIER_HASH)return false;
  if(o.probeNonce!==probeNonce(contract,id)||o.observedAt>Math.min(snapshot.now,j.terms.deliveryDeadline)||BigInt(o.paymentAmountAtomic)>BigInt(task.plan.maxTestAmountAtomic))return false;
  if(o.transport==='http'?(o.statusCode===null||o.responseHash===null):(o.statusCode!==null||o.responseHash!==null))return false;
  if(o.authorizationIssued?BigInt(o.paymentAmountAtomic)<=0n:(o.paymentAmountAtomic!=='0'||o.paymentTransaction!==null))return false;
  try{if(!await verifyMessage({address:j.terms.buyer as Address,message:observationMessage(contract,id,o),signature:buyerSignature as Hex}))return false;}catch{return false;}
  if(classification!==classifyObservation(o))return false;
  // A buyer signature authenticates the observation, not the endpoint's HTTP truth.
  // Chain unavailability must throw, not produce a rejection verdict.
  if(o.paymentTransaction&&!await confirmTransfer({transaction:o.paymentTransaction as Hex,buyer:j.terms.buyer as Address,recipient:task.plan.paymentRecipient as Address,amount:BigInt(o.paymentAmountAtomic),nonce:o.probeNonce as Hex,observedAt:o.observedAt}))return false;
  return true;
 }};
}
