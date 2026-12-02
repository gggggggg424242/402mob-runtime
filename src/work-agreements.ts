import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {parseUnits,verifyMessage,type Address,type Hex} from 'viem';
import type {DatabaseSync} from 'node:sqlite';
import type {Express,RequestHandler} from 'express';
import type {Store,AgentPrincipal} from './store.js';
import type {Toolkit} from './toolkit.js';
import {canonical} from './crypto.js';
import {HttpError} from './errors.js';

export const agreementReferenceSchema=z.object({protocol:z.literal('402mob.work-agreement.v1'),requestId:z.string().uuid(),proposalId:z.string().uuid(),proposalTermsHash:z.string().regex(/^[a-f0-9]{64}$/),settlementMode:z.literal('direct_prepayment')}).strict();
export type AgreementReference=z.infer<typeof agreementReferenceSchema>;
export const agreementReaderSchema=z.object({buyer:z.string().regex(/^0x[0-9a-fA-F]{40}$/)}).strict();
export const agreementReadProofSchema=z.object({challengeId:z.string().uuid(),signature:z.string().regex(/^0x[0-9a-fA-F]{130}$/)}).strict();
export const workEventQuerySchema=z.object({after:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
export interface AgreementRecord extends AgreementReference {ticketId:string;buyer:string;merchantId:string;payTo:string;amountAtomic:string;deliverable:string;contentType:string;deliveryDeadline:string;createdAt:string}
export const workAgreementTools=['get_work_agreement_template','create_work_execution_read_challenge','read_work_execution','read_merchant_work_execution','list_work_events'];
export function workAgreementCapability(origin:string){return {protocol:'402mob.work-agreement.v1',guide:origin+'/work-agreements.md',template:'/v1/work-requests/{id}/agreement-template',buyerReadChallenge:'/v1/work-requests/{id}/execution-challenges',buyerRead:'/v1/work-requests/{id}/execution',sellerRead:'/v1/agent/work-requests/{id}/execution',events:'/v1/agent/work-events',mcpTools:workAgreementTools,settlementMode:'direct_prepayment',selectionAuthorizesPayment:false,oneExecutionPerSelection:true,legacyGrantsUnchanged:true,protectedInspectionSupported:false,validation:'One linked request-to-delivery flow passed with a real Base payment on an isolated local service using controlled wallets; production validation remains pending. See /transaction-evidence-validation.json.'};}

/** Linkage and immutable event rows share the ticket database and its transactions. */
export class WorkAgreements {
  constructor(private db:DatabaseSync,private store:Store){
    db.exec(`CREATE TABLE IF NOT EXISTS work_agreements(
      request_id TEXT PRIMARY KEY REFERENCES fresh_work_requests(id),
      proposal_id TEXT NOT NULL UNIQUE REFERENCES fresh_work_responses(id),
      ticket_id TEXT NOT NULL UNIQUE REFERENCES work_tickets(id), record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,merchant_id TEXT NOT NULL,ticket_id TEXT NOT NULL,
      state TEXT NOT NULL,created_at INTEGER NOT NULL
    );CREATE INDEX IF NOT EXISTS work_events_owner_cursor ON work_events(merchant_id,seq);`);
    db.exec('BEGIN IMMEDIATE');
    try {
      if(!db.prepare("SELECT 1 FROM metadata WHERE key='work_events_initialized'").get()){
        db.prepare("INSERT INTO work_events(merchant_id,ticket_id,state,created_at) SELECT merchant_id,id,state,? FROM work_tickets ORDER BY created_at,id").run(Date.now());
        db.exec("INSERT INTO metadata(key,value) VALUES('work_events_initialized','1');");
      }
      db.exec(`CREATE TRIGGER IF NOT EXISTS work_event_insert AFTER INSERT ON work_tickets BEGIN
        INSERT INTO work_events(merchant_id,ticket_id,state,created_at) VALUES(NEW.merchant_id,NEW.id,NEW.state,CAST(unixepoch('subsec')*1000 AS INTEGER)); END;
        CREATE TRIGGER IF NOT EXISTS work_event_update AFTER UPDATE ON work_tickets
        WHEN OLD.state<>NEW.state OR OLD.quote_id IS NOT NEW.quote_id OR OLD.payment_operation_id IS NOT NEW.payment_operation_id OR OLD.claim_expires_at IS NOT NEW.claim_expires_at
        BEGIN INSERT INTO work_events(merchant_id,ticket_id,state,created_at) VALUES(NEW.merchant_id,NEW.id,NEW.state,CAST(unixepoch('subsec')*1000 AS INTEGER)); END;`);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  template(requestId:string){
    const selected=this.store.workRequests.executionTerms(requestId);
    if(selected.terms.settlementMode==='protected_inspection')throw new HttpError(409,'agreement_settlement_unsupported','Use protectedWorkHandoff for inspection; never substitute a direct grant.');
    const agreement:AgreementReference={protocol:'402mob.work-agreement.v1',requestId,proposalId:selected.response.id,proposalTermsHash:selected.response.termsHash,settlementMode:'direct_prepayment'};
    return {agreement,grant:{merchantId:selected.response.merchantId,capability:selected.terms.capability,input:selected.input,maxPriceUSDC:selected.terms.priceUSDC,expiresInSeconds:3600,agreement},tracksTicketCreation:true,paymentAuthorized:false,grantSignatureRequired:true,quoteAcceptanceRequired:true};
  }
  byRequest(requestId:string):AgreementRecord|undefined {
    const row=this.db.prepare('SELECT record FROM work_agreements WHERE request_id=?').get(requestId) as {record:string}|undefined;
    return row?JSON.parse(row.record) as AgreementRecord:undefined;
  }
  byTicket(ticketId:string):AgreementRecord|undefined {
    const row=this.db.prepare('SELECT record FROM work_agreements WHERE ticket_id=?').get(ticketId) as {record:string}|undefined;
    return row?JSON.parse(row.record) as AgreementRecord:undefined;
  }
  validateGrant(ref:AgreementReference,grant:{buyer:string;merchantId:string;capability:string;input:unknown;maxAmount:string}){
    const reference=agreementReferenceSchema.parse(ref),selected=this.store.workRequests.executionTerms(reference.requestId);
    const expected=this.template(reference.requestId);
    if(canonical(expected.agreement)!==canonical(reference)||selected.buyer!==grant.buyer.toLowerCase()||expected.grant.merchantId!==grant.merchantId||expected.grant.capability!==grant.capability||parseUnits(expected.grant.maxPriceUSDC,6).toString()!==grant.maxAmount||canonical(expected.grant.input)!==canonical(grant.input))throw new HttpError(409,'agreement_terms_mismatch','Grant must bind the selected buyer, merchant, direct settlement and exact proposal terms.');
    if(this.byRequest(reference.requestId))throw new HttpError(409,'agreement_execution_exists','This selection already has an execution. Use the signed execution read to recover it; do not create another grant.');
    if(Date.parse(selected.terms.deliveryDeadline)<=Date.now())throw new HttpError(409,'agreement_deadline_passed','The agreed delivery deadline has passed. Do not begin another execution.');
    const merchant=this.store.merchantById(grant.merchantId);
    if(!merchant||!this.store.merchantIsActive(merchant.id)||merchant.payoutAddress.toLowerCase()!==selected.response.payoutAddress.toLowerCase())throw new HttpError(409,'agreement_terms_mismatch','Selected seller is no longer available at the agreed payout wallet.');
    return {...reference,buyer:selected.buyer,merchantId:grant.merchantId,payTo:selected.response.payoutAddress,amountAtomic:grant.maxAmount,deliverable:selected.terms.deliverable,contentType:selected.contentType,deliveryDeadline:selected.terms.deliveryDeadline};
  }
  /** Called only in createWorkTicket's transaction. */
  bind(record:Omit<AgreementRecord,'ticketId'|'createdAt'>,ticketId:string){
    const saved:AgreementRecord={...record,ticketId,createdAt:new Date(Date.now()).toISOString()};
    this.db.prepare('INSERT INTO work_agreements(request_id,proposal_id,ticket_id,record) VALUES(?,?,?,?)').run(record.requestId,record.proposalId,ticketId,JSON.stringify(saved));
  }
  assertPayable(ticketId:string){
    const a=this.byTicket(ticketId);if(!a)return;
    if(Date.parse(a.deliveryDeadline)<=Date.now())throw new HttpError(409,'agreement_deadline_passed','No new payment may start after the linked delivery deadline. Recover an existing payment with its original authorization.');
    const seller=this.store.merchantById(a.merchantId);
    if(!seller||seller.payoutAddress.toLowerCase()!==a.payTo.toLowerCase())throw new HttpError(409,'agreement_terms_mismatch','Payout wallet differs from the accepted agreement.');
  }
  assertQuote(ticketId:string,quote:{amount:string;deliverable:string;contentType:string}){
    const a=this.byTicket(ticketId);if(!a)return;
    this.assertPayable(ticketId);
    if(quote.amount!==a.amountAtomic||quote.deliverable!==a.deliverable||quote.contentType!==a.contentType)throw new HttpError(409,'agreement_terms_mismatch','Linked quotes must preserve the selected fee, deliverable and content type.');
  }
  execution(requestId:string,identity:{buyer:string}|{merchantId:string}){
    const selected=this.store.workRequests.executionTerms(requestId);
    if('buyer' in identity?selected.buyer!==identity.buyer.toLowerCase():selected.response.merchantId!==identity.merchantId)throw new HttpError(404,'work_agreement_not_found','Agreement not found for this caller.');
    const a=this.byRequest(requestId);if(!a)return {agreement:null,execution:null};
    let t=this.store.getWorkTicket(a.ticketId);if(!t)throw new HttpError(503,'agreement_execution_unavailable','Linked ticket is unavailable. Preserve references and contact the operator.');
    if(t.paymentOperationId){const op=this.store.get(t.paymentOperationId);if(op)this.store.finalizeWorkTicketPayment(t.id,op.id,op.state);t=this.store.getWorkTicket(t.id)!;}
    const op=t.paymentOperationId?this.store.get(t.paymentOperationId):undefined;
    if(t.paymentOperationId&&!op)throw new HttpError(503,'agreement_execution_unavailable','Linked payment record is unavailable. Preserve references and contact the operator.');
    return {agreement:a,execution:{ticketId:t.id,state:t.state,paymentOperationId:t.paymentOperationId,paymentState:op?(op.settlement&&op.transaction_hash?'settled':op.state):null,resultAvailable:t.result!==null,resultHash:t.resultHash,buyerVerdict:t.buyerVerdict,deliveryDeadline:a.deliveryDeadline,deadlinePassed:Date.parse(a.deliveryDeadline)<=Date.now(),retentionExpiresAt:this.store.workTicketRetentionExpiry(t.id)}};
  }
  events(merchantId:string,after:number,limit:number){
    const rows=this.db.prepare('SELECT seq,ticket_id,state,created_at FROM work_events WHERE merchant_id=? AND seq>? ORDER BY seq LIMIT ?').all(merchantId,after,limit+1) as Array<{seq:number;ticket_id:string;state:string;created_at:number}>;
    const items=rows.slice(0,limit).map(r=>({sequence:r.seq,ticketId:r.ticket_id,state:r.state,occurredAt:new Date(r.created_at).toISOString()}));
    return {merchantId,items,nextCursor:items.at(-1)?.sequence??after,hasMore:rows.length>limit};
  }
}

export function registerWorkAgreementRoutes(app:Express,toolkit:Toolkit,auth:RequestHandler){
  const uuid=z.string().uuid(),agreements=toolkit.store.agreements;
  const owner=(principal:AgentPrincipal)=>{if(!principal.scopes.includes('merchant:work'))throw new HttpError(403,'agent_scope_required','merchant:work required.');const m=toolkit.store.merchantForAgent(principal.id);if(!m)throw new HttpError(404,'merchant_not_found','Merchant not found.');return m;};
  app.get('/v1/work-requests/:id/agreement-template',(req,res)=>res.json(agreements.template(uuid.parse(req.params.id))));
  app.post('/v1/work-requests/:id/execution-challenges',(req,res)=>{
    const id=uuid.parse(req.params.id),buyer=agreementReaderSchema.parse(req.body).buyer.toLowerCase(),challengeId=randomUUID(),expires=Date.now()+300000;
    const message=['402Mob private work execution read',`Origin: ${toolkit.config.origin}`,`Request: ${id}`,`Buyer: ${buyer}`,`Challenge: ${challengeId}`,`Expires: ${new Date(expires).toISOString()}`,'Read the linked execution only. This authorizes no grant, payment or result acceptance.'].join('\n');
    // Issue before looking up ownership, so the challenge is not a buyer-address oracle.
    toolkit.store.challenge(challengeId,id,buyer,'work_agreement_read',message,expires);res.set('Cache-Control','no-store').status(201).json({challengeId,message,expiresAt:new Date(expires).toISOString()});
  });
  app.post('/v1/work-requests/:id/execution',async(req,res)=>{
    const id=uuid.parse(req.params.id),proof=agreementReadProofSchema.parse(req.body),c=toolkit.store.getChallenge(proof.challengeId);
    if(!c||c.operation_id!==id||c.action!=='work_agreement_read'||c.expires_at<=Date.now())throw new HttpError(401,'invalid_agreement_read','Request a fresh private-read challenge.');
    let valid=false;try{valid=await verifyMessage({address:c.payer as Address,message:c.message,signature:proof.signature as Hex});}catch{}
    if(!valid)throw new HttpError(401,'invalid_agreement_read','Sign the exact read challenge with the buyer wallet.');
    // Read-only proofs may be retried until expiry; no payment or write is authorized.
    res.set('Cache-Control','no-store').json(agreements.execution(id,{buyer:c.payer}));
  });
  app.get('/v1/agent/work-requests/:id/execution',auth,(req,res)=>res.set('Cache-Control','no-store').json(agreements.execution(uuid.parse(req.params.id),{merchantId:owner(res.locals.agent as AgentPrincipal).id})));
  app.get('/v1/agent/work-events',auth,(req,res)=>{const merchant=owner(res.locals.agent as AgentPrincipal),q=workEventQuerySchema.parse(req.query);res.set('Cache-Control','no-store').json(agreements.events(merchant.id,q.after,q.limit));});
}
