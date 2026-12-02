import type { DatabaseSync } from "node:sqlite";
import type { Express } from "express";
import { randomBytes } from "node:crypto";
import { verifyMessage, type Address, type Hex } from "viem";
import { z } from "zod";
import { canonical, seal, unseal } from "./crypto.js";
import { HttpError } from "./errors.js";
import { logEvent } from "./logging.js";
import type { Store } from "./store.js";
import type { Toolkit } from "./toolkit.js";

const wallet=z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(x=>x.toLowerCase());
const revision=z.number().int().min(0).max(32);
const detail=z.string().trim().min(1).refine(value=>Array.from(value).length<=2000,"Use at most 2,000 Unicode code points.").meta({maxLength:2000});
const digest=z.string().regex(/^[a-f0-9]{64}$/);
export const disputeBindingSchema=z.object({payer:wallet,recipient:wallet,requestHash:digest,workTicketId:z.string().uuid().nullable(),quoteTermsHash:digest.nullable(),resultHashAtOpen:digest.nullable(),transaction:z.string().regex(/^0x[0-9a-fA-F]{64}$/).nullable(),amountAtomic:z.string().regex(/^[1-9][0-9]*$/),asset:wallet,network:z.literal("eip155:8453")}).strict();
export type DisputeBinding=z.infer<typeof disputeBindingSchema>;
export const disputeConsent="This signature authorizes only this statement or private read. It does not authorize payment, refund or adjudication. Response targets: seller 48 hours after opening; buyer 7 days after first response. Silence is not acceptance.";
const hashes=z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(8);
export const disputeChallengeSchema=z.discriminatedUnion("action",[
  z.object({wallet,action:z.literal("open"),expectedRevision:z.literal(0),binding:disputeBindingSchema,reason:z.enum(["not_delivered","unreadable","terms_mismatch"]),detail,evidenceHashes:hashes}).strict(),
  z.object({wallet,action:z.literal("respond"),expectedRevision:revision,binding:disputeBindingSchema,detail,evidenceHashes:hashes}).strict(),
  z.object({wallet,action:z.literal("close"),expectedRevision:revision,binding:disputeBindingSchema,outcome:z.enum(["resolved","unresolved"]),detail,evidenceHashes:hashes}).strict(),
  z.object({wallet,action:z.literal("read")}).strict(),
]);
export const disputeTokenSchema=z.string().min(40).max(40000).regex(/^[A-Za-z0-9_-]+$/);
export const disputeProofSchema=z.object({challengeToken:disputeTokenSchema,challengeId:z.string().regex(/^[a-f0-9]{64}$/),signature:z.string().regex(/^0x[0-9a-fA-F]{130}$/)}).strict();
export type DisputeAction=z.infer<typeof disputeChallengeSchema>;
export interface DisputeEvent { revision:number;action:"open"|"respond"|"close";wallet:string;createdAt:string;statement:Exclude<DisputeAction,{action:"read"}>;message:string;signature:string;challengeId:string }
export interface DeliveryCase {operationId:string;buyer:string;seller:string;status:"open"|"responded"|"closed";outcome:"resolved"|"unresolved"|null;revision:number;openedAt:string;expiresAt:string;responseDueAt:string;buyerReviewDueAt:string|null;binding:{requestHash:string;workTicketId:string|null;quoteTermsHash:string|null;resultHashAtOpen:string|null;transaction:string|null;amountAtomic:string;asset:string;network:string};events:DisputeEvent[]}
const DAY=86_400_000;
export const disputeTools=["create_delivery_dispute_challenge","submit_delivery_dispute_action"];
export function deliveryDisputeCapability(origin:string) {
  return {protocol:"402mob.delivery-dispute.v1",guide:`${origin}/delivery-disputes.md`,challenge:"/v1/operations/{id}/dispute-challenges",submit:"/v1/operations/{id}/dispute-actions",mcpTools:disputeTools,
    authentication:"Buyer or original payment recipient EIP-191 signature; merchant bearer keys alone cannot sign statements.",paymentRequired:false,
    reasons:["not_delivered","unreadable","terms_mismatch"],responseWindowSeconds:172800,buyerReviewWindowSeconds:604800,evidenceRetentionSeconds:2592000,maxEvents:32,
    challengeStorage:"Stateless encrypted token; return challengeToken unchanged with the signed proof. Issuance uses only caller input and does not confirm operation or case existence.",bindingFlow:"First submit a signed read to obtain binding. Include that binding in every write request; refresh it after a binding conflict. Case and role checks occur only after signature verification.",writeResponse:"Action acknowledgment only, including on replay. Current evidence requires a fresh signed read.",closure:"Buyer closure records an outcome; the original recipient may append responses until retention or event capacity ends.",
    boundaries:"Opening requires a settled operation. Signed claims, not adjudicated facts. Deadlines are response targets, not delivery promises; silence never means acceptance. No escrow, automatic refund, arbitration or result replacement. Existing result retention is unchanged."};
}
interface Stored {payload:Uint8Array;expires_at:number}
interface Pending {origin:string;operationId:string;input:DisputeAction;message:string;expiresAt:string}
/** Private append-only statements. Does not mutate payment, result or legacy receipt states. */
export class DeliveryDisputes {
  constructor(private db:DatabaseSync,private store:Store,private key:Buffer) {
    db.exec(`CREATE TABLE IF NOT EXISTS delivery_disputes(operation_id TEXT PRIMARY KEY REFERENCES operations(id),payload BLOB NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dispute_challenges(id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,payload BLOB NOT NULL,expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS dispute_challenges_expiry ON dispute_challenges(expires_at);
      CREATE INDEX IF NOT EXISTS dispute_challenges_operation ON dispute_challenges(operation_id);
      CREATE INDEX IF NOT EXISTS delivery_disputes_expiry ON delivery_disputes(expires_at);
      CREATE INDEX IF NOT EXISTS work_tickets_payment_operation ON work_tickets(payment_operation_id);
      CREATE TABLE IF NOT EXISTS dispute_read_nonces(id TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS dispute_read_nonces_expiry ON dispute_read_nonces(expires_at);`);
  }
  private pack(value:unknown,context:string){return seal(Buffer.from(JSON.stringify(value)),this.key,context);}
  private unpack<T>(value:Uint8Array,context:string):T{return JSON.parse(unseal(value,this.key,context).toString()) as T;}
  private get(id:string):DeliveryCase|undefined {
    const row=this.db.prepare("SELECT payload,expires_at FROM delivery_disputes WHERE operation_id=?").get(id) as Stored|undefined;
    if(!row)return;
    if(row.expires_at<=Date.now())throw new HttpError(410,"dispute_expired","The dispute evidence retention window has ended.");
    return this.unpack<DeliveryCase>(row.payload,`dispute:${id}`);
  }
  /** Caller must authenticate a participant first. No nonce consumption or state changes. */
  evidenceSnapshot(id:string):{availability:'absent'|'expired'|'retained';events:{message:string;signature:string}[]} {
    const row=this.db.prepare('SELECT expires_at FROM delivery_disputes WHERE operation_id=?').get(id) as {expires_at:number}|undefined;
    if(!row)return {availability:'absent',events:[]};
    if(row.expires_at<=Date.now())return {availability:'expired',events:[]};
    return {availability:'retained',events:this.get(id)!.events.map(({message,signature})=>({message,signature}))};
  }
  private participant(id:string,address:string){
    const op=this.store.get(id);
    if(!op||![op.payer.toLowerCase(),op.merchant.toLowerCase()].includes(address))throw new HttpError(404,"operation_not_found","No operation is available to this wallet.");
    return op;
  }
  private eligible(id:string,input:DisputeAction,current:DeliveryCase|undefined){
    const op=this.participant(id,input.wallet);
    if(input.action==="read")return op;
    if(input.action==="open"){
      if(input.wallet!==op.payer.toLowerCase())throw new HttpError(403,"dispute_buyer_required","Only the buyer can open a complaint.");
      if(current)throw new HttpError(409,"dispute_exists","Read the existing case and its revision.");
      if(op.state==="expired"&&op.expires_at<=Date.now())throw new HttpError(410,"dispute_open_window_expired","Open a complaint within the operation retention window.");
      if(op.state!=="settled")throw new HttpError(409,"dispute_payment_unsettled","Recover the existing payment first. A pending payment is not confirmed non-delivery.");
      if(op.expires_at<=Date.now())throw new HttpError(410,"dispute_open_window_expired","Open a complaint within the operation retention window.");
    }else{
      if(!current)throw new HttpError(404,"dispute_not_found","No complaint exists for this operation.");
      if((current.status==="closed"&&input.action==="close")||current.revision!==input.expectedRevision)throw new HttpError(409,"dispute_revision_conflict","Read the current case before signing another action. A buyer outcome cannot be changed after closure; seller responses remain allowed.");
      if(input.action==="respond"&&input.wallet!==current.seller)throw new HttpError(403,"dispute_seller_required","Only the original payment recipient can respond.");
      if(input.action==="close"&&input.wallet!==current.buyer)throw new HttpError(403,"dispute_buyer_required","Only the buyer can close a complaint.");
      // Reserve the last slot for buyer closure.
      if(current.revision>=(input.action==="respond"&&current.status!=="closed"?31:32))throw new HttpError(409,"dispute_event_limit","The case event limit has been reached.");
    }
    return op;
  }
  private snapshot(id:string){
    const op=this.store.get(id)!;
    const work=this.db.prepare("SELECT id,quote_terms_hash,result_hash,result IS NOT NULL AND retention_expires_at > ? AS result_present FROM work_tickets WHERE payment_operation_id=?").get(Date.now(),id) as {id:string;quote_terms_hash:string|null;result_hash:string|null;result_present:number}|undefined;
    return {op,work,resultHash:work?work.result_hash:op.result_hash,resultAvailable:work?Boolean(work.result_present):Boolean(op.result)&&op.state==="settled"&&op.expires_at>Date.now()};
  }
  private binding(id:string):DisputeBinding {
    const {op,work,resultHash}=this.snapshot(id);
    return {payer:op.payer.toLowerCase(),recipient:op.merchant.toLowerCase(),requestHash:op.request_hash,workTicketId:work?.id??null,quoteTermsHash:work?.quote_terms_hash??null,resultHashAtOpen:resultHash,transaction:op.transaction_hash,amountAtomic:op.amount,asset:op.asset.toLowerCase(),network:op.network as "eip155:8453"};
  }
  private view(id:string,current:DeliveryCase|undefined){
    const {op,resultHash,resultAvailable}=this.snapshot(id),now=Date.now();
    const confirmed=op.state==="settled"||Boolean(this.db.prepare("SELECT 1 FROM events WHERE operation_id=? AND kind IN ('settlement_confirmed','direct_transfer_confirmed') LIMIT 1").get(id));
    const paymentState=confirmed?"settled":op.state==="pending"||op.state==="settling"?"pending":op.state==="failed"?"failed":"unconfirmed";
    return {protocol:"402mob.delivery-dispute.v1" as const,kind:"evidence" as const,operationId:id,operationState:op.state,binding:this.binding(id),dispute:current??null,payment:{state:paymentState,transaction:op.transaction_hash},delivery:{resultHash,resultAvailable},
      responseOverdue:Boolean(current?.status==="open"&&Date.parse(current.responseDueAt)<now),
      buyerReviewOverdue:Boolean(current?.status==="responded"&&current.buyerReviewDueAt&&Date.parse(current.buyerReviewDueAt)<now),
      scope:"Party statements only; silence is not acceptance. No arbitration, refund, result replacement or change to payment state."};
  }
  challenge(id:string,value:unknown,origin:string){
    const input=disputeChallengeSchema.parse(value);
    // No operation/case lookup before authentication: existence, roles and state stay private.
    const nonce=randomBytes(32).toString("hex"),expires=Date.now()+120000;
    const message=["402Mob delivery dispute authorization",`Origin: ${origin}`,`Operation: ${id}`,`Statement: ${canonical(input)}`,
      `Binding: ${canonical(input.action==="read"?null:input.binding)}`,
      `Nonce: ${nonce}`,`Expires: ${new Date(expires).toISOString()}`,disputeConsent].join("\n");
    const pending:Pending={origin,operationId:id,input,message,expiresAt:new Date(expires).toISOString()};
    const challengeToken=this.pack(pending,`dispute-challenge:${nonce}`).toString("base64url");
    return {challengeId:nonce,challengeToken,message,expiresAt:pending.expiresAt,submit:`/v1/operations/${id}/dispute-actions`};
  }
  private acknowledgment(id:string,event:DisputeEvent,replay:boolean){
    return {protocol:"402mob.delivery-dispute.v1" as const,kind:"acknowledgment" as const,operationId:id,
      receipt:{challengeId:event.challengeId,action:event.action,revision:event.revision,createdAt:event.createdAt},replay};
  }
  async submit(id:string,value:unknown,origin:string){
    const proof=disputeProofSchema.parse(value);
    let pending:Pending;
    try{pending=this.unpack<Pending>(Buffer.from(proof.challengeToken,"base64url"),`dispute-challenge:${proof.challengeId}`);}
    catch{throw new HttpError(401,"invalid_dispute_challenge","Return the exact challenge token from this service.");}
    if(pending.operationId!==id||pending.origin!==origin)throw new HttpError(401,"invalid_dispute_challenge","Request a fresh dispute challenge for this operation and origin.");
    let valid=false;
    try{valid=await verifyMessage({address:pending.input.wallet as Address,message:pending.message,signature:proof.signature as Hex});}catch{/* fail closed */}
    if(!valid)throw new HttpError(401,"invalid_dispute_signature","Sign the exact challenge with the required wallet.");
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const input=pending.input;
      this.participant(id,input.wallet);
      const current=this.get(id);
      // A concurrent exact retry must return the original action without appending twice.
      const repeated=current?.events.find(e=>e.challengeId===proof.challengeId&&e.signature===proof.signature);
      if(repeated){this.db.exec("COMMIT");return this.acknowledgment(id,repeated,true);}
      this.eligible(id,input,current);
      if(Date.parse(pending.expiresAt)<=Date.now())throw new HttpError(401,"invalid_dispute_challenge","The dispute challenge expired.");
      if(input.action==="read") {
        const used=this.db.prepare("INSERT OR IGNORE INTO dispute_read_nonces VALUES(?,?)").run(proof.challengeId,Date.parse(pending.expiresAt));
        if(!used.changes)throw new HttpError(401,"invalid_dispute_challenge","Request a fresh signed read; this challenge was already consumed.");
        const evidence={...this.view(id,current),replay:false as const};this.db.exec("COMMIT");return evidence;
      }
      if(canonical(input.binding)!==canonical(this.binding(id)))throw new HttpError(409,"dispute_binding_conflict","Read the current operation binding and sign a fresh statement; the supplied binding is stale or incorrect.");
      const {payer:_payer,recipient:_recipient,...binding}=input.binding;
      const now=Date.now(),{op}=this.snapshot(id);
      const record:DeliveryCase=current??{operationId:id,buyer:op.payer.toLowerCase(),seller:op.merchant.toLowerCase(),status:"open",outcome:null,revision:0,openedAt:new Date(now).toISOString(),expiresAt:new Date(now+30*DAY).toISOString(),responseDueAt:new Date(now+2*DAY).toISOString(),buyerReviewDueAt:null,
        binding,events:[]};
      record.revision++;
      record.events.push({revision:record.revision,action:input.action,wallet:input.wallet,createdAt:new Date(now).toISOString(),statement:input,message:pending.message,signature:proof.signature,challengeId:proof.challengeId});
      if(input.action==="respond"&&record.status!=="closed"){record.status="responded";record.buyerReviewDueAt??=new Date(now+7*DAY).toISOString();}
      if(input.action==="close"){record.status="closed";record.outcome=input.outcome;}
      this.db.prepare("INSERT INTO delivery_disputes VALUES(?,?,?) ON CONFLICT(operation_id) DO UPDATE SET payload=excluded.payload").run(id,this.pack(record,`dispute:${id}`),Date.parse(record.expiresAt));
      this.db.exec("COMMIT");
      logEvent("info",`delivery_dispute_${input.action}`,{operationId:id,revision:record.revision});
      return this.acknowledgment(id,record.events.at(-1)!,false);
    }catch(error){if(this.db.isTransaction)this.db.exec("ROLLBACK");throw error;}
  }
  prune(){
    this.db.prepare("DELETE FROM dispute_challenges WHERE expires_at<=?").run(Date.now());
    // Retain a minimal operation/expiry tombstone; remove private content, never reset case identity.
    this.db.prepare("UPDATE delivery_disputes SET payload=X'' WHERE expires_at<=? AND length(payload)>0").run(Date.now());
    this.db.prepare("DELETE FROM dispute_read_nonces WHERE expires_at<=?").run(Date.now());
  }
}
export function registerDisputeRoutes(app:Express,toolkit:Toolkit){
  app.post("/v1/operations/:id/dispute-challenges",(req,res)=>res.status(201).json(toolkit.store.disputes.challenge(z.string().uuid().parse(req.params.id),req.body,toolkit.config.origin)));
  app.post("/v1/operations/:id/dispute-actions",async(req,res)=>{
    const id=z.string().uuid().parse(req.params.id),result=await toolkit.store.disputes.submit(id,req.body,toolkit.config.origin);
    res.json(result);
  });
}
