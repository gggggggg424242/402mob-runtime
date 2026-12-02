import {directWorkLiveValidation} from "./work-validation.js";
import {selectionProofRetention} from "./work-proof-retention.js";
import { searchText } from './text-schemas.js';
import type {Express,RequestHandler,Response} from 'express';
import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {formatUnits,parseUnits,verifyMessage,type Address,type Hex} from 'viem';
import {canonical,sha256,quoteSignatureText} from './crypto.js';
import {HttpError} from './errors.js';
import {buyerRequestBody,buyerRequestText as text} from './buyer-request-api.js';
import type {Toolkit} from './toolkit.js';
import type {Store,AgentPrincipal} from './store.js';
import {workerCapabilityId} from './worker-profiles.js';
import {logEvent} from './logging.js';
import {inspectionPlanSchema} from './inspection-core.js';
import {USDC} from './payments.js';
const uuid=z.string().uuid(),proof=z.object({challengeId:uuid,signature:z.string().regex(/^0x[0-9a-fA-F]{130}$/)}).strict();
const key=z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export const workRequestBody=buyerRequestBody.extend({acceptanceCriteria:z.array(text(300)).min(1).max(10),supersedesRequestId:uuid.optional()});
export const workProposalBody=z.object({capability:workerCapabilityId,deliverable:text(300),priceUSDC:buyerRequestBody.shape.maxPriceUSDC,deliveryDeadline:z.string().datetime(),testPurchaseBudgetUSDC:z.string().regex(/^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/),testPurchasePayer:z.enum(['seller','buyer']),note:text(300),settlementMode:z.enum(['direct_prepayment','protected_inspection']).optional(),inspection:inspectionPlanSchema.optional()}).strict();
export const workDeclineBody=z.object({reason:z.enum(['endpoint_unavailable','unsupported_payment','scope_unsupported','capacity_unavailable','other']),note:text(300)}).strict();
export const workResponseRevisionBody=z.discriminatedUnion('kind',[z.object({kind:z.literal('proposal'),terms:workProposalBody,expectedTermsHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),z.object({kind:z.literal('decline'),terms:workDeclineBody,expectedTermsHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()]);
export type WorkRequestInput=z.infer<typeof workRequestBody>;
export type WorkProposalInput=z.infer<typeof workProposalBody>;
export type WorkDeclineInput=z.infer<typeof workDeclineBody>;
export const workRequestTools=['create_work_request_withdrawal_challenge','withdraw_work_request','revise_work_request_response','get_work_response_history','create_work_request_challenge','complete_work_request','list_work_requests','get_work_request','propose_work_request','decline_work_request','create_work_request_selection_challenge','select_work_request_proposal'];
export function workRequestCapability(origin:string){return {protocol:'402mob.work-request.v1',guide:origin+'/work-requests.md',protectedInspectionRecipe:origin+'/protected-inspection-service.json',creation:'Buyer EOA signature; free public fresh-work request',paths:['/v1/work-requests/challenges','/v1/work-requests','/v1/work-requests/{id}','/v1/agent/work-requests/{id}/proposals','/v1/agent/work-requests/{id}/declines','/v1/work-requests/{id}/selection-challenges','/v1/work-requests/{id}/selections','/v1/work-requests/{id}/withdrawal-challenges','/v1/work-requests/{id}/withdrawals','/v1/agent/work-requests/{id}/responses/{responseId}/revisions','/v1/work-requests/{id}/responses/{responseId}/history'],mcpTools:workRequestTools,lifecycle:{guide:origin+'/work-request-lifecycle.md',withdrawalRequiresBuyerSignature:true,withdrawalBeforeSelectionOnly:true,requestReplacementField:'supersedesRequestId',responseRevisionPath:'/v1/agent/work-requests/{id}/responses/{responseId}/revisions',responseHistoryPath:'/v1/work-requests/{id}/responses/{responseId}/history',responseIdentity:'Stable response ID; exact termsHash identifies the version',maxVersionsPerResponse:20,selectedTermsImmutable:true},limits:{openPerBuyer:3,openGlobal:10000,responsesPerRequest:20,responsesPerMerchant:1,expiresInSecondsMax:86400},handoff:'Direct selection returns a Work Ticket grant template. Protected inspection selection returns protectedWorkHandoff for separately signed escrow terms and buyer funding; neither selection pays.',declines:'Free public preflight response; no ticket or payment is created. Existing Work Tickets have no new cancellation action.',boundaries:[selectionProofRetention,'Request and response text is public and untrusted. No automatic execution, notification, assignment or spending.','Direct proposals copy price, deadline and seller test budget into grant input. Explicit protected_inspection proposals instead return a separate escrow handoff; configured inspection policy and buyer-funded probe are required.','Direct proposals declare seller-funded tests; protected inspections require buyer-funded tests. Selection initiates neither spending nor reimbursement.','Selection does not create a ticket, authorize payment, enforce a delivery deadline or track task completion.','The grant template retains requested format, selected payout and proposal note for quote review; these are not additional Work Ticket enforcement rules.','Public demand is not proof of funds or a promise to buy. Seller-funded test costs are not reimbursed; a decline is an unverified seller statement.'],validation:{offlineIntegrationTested:true,paymentSettlementMocked:true,...directWorkLiveValidation}};}
interface Row {id:string;buyer:string;body:string;hash:string;request_key:string;challenge_id:string;message:string;created_at:number;expires_at:number;selected_id:string|null;selection_challenge:string|null;selection_signature:string|null;selection_message:string|null}
export interface WorkResponse {revision?:number;previousTermsHash?:string;id:string;requestId:string;merchantId:string;payoutAddress:string;kind:'proposal'|'decline';terms:WorkProposalInput|WorkDeclineInput;termsHash:string;createdAt:string}
// Preserve the complete proposal context in the separately signed ticket input.
// These fields remain evidence for quote review, not payment or task-quality enforcement.
function grantInput(request:Row,response:WorkResponse){
 const body=JSON.parse(request.body) as WorkRequestInput,terms=response.terms as WorkProposalInput;
 return {workRequestId:request.id,proposalId:response.id,proposalTermsHash:response.termsHash,
  title:body.title,scope:body.description,contentType:body.contentType,acceptanceCriteria:body.acceptanceCriteria,
  payoutAddress:response.payoutAddress,deliverable:terms.deliverable,proposalNote:terms.note,
  deliveryDeadline:terms.deliveryDeadline,testPurchaseBudgetUSDC:terms.testPurchaseBudgetUSDC,testPurchasePayer:terms.testPurchasePayer};
}
export class WorkRequests {
 constructor(private db:DatabaseSync,private store:Store){db.exec(`CREATE TABLE IF NOT EXISTS fresh_work_requests(id TEXT PRIMARY KEY,buyer TEXT NOT NULL,body TEXT NOT NULL,hash TEXT NOT NULL,request_key TEXT NOT NULL,challenge_id TEXT NOT NULL UNIQUE,message TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,selected_id TEXT,selection_challenge TEXT UNIQUE,selection_signature TEXT,selection_message TEXT,UNIQUE(buyer,request_key));
 CREATE INDEX IF NOT EXISTS fresh_work_feed ON fresh_work_requests(expires_at,created_at,id);
 CREATE TABLE IF NOT EXISTS fresh_work_responses(id TEXT PRIMARY KEY,request_id TEXT NOT NULL REFERENCES fresh_work_requests(id),merchant_id TEXT NOT NULL REFERENCES merchant_profiles(id),payout_address TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('proposal','decline')),terms TEXT NOT NULL,terms_hash TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(request_id,merchant_id));
 CREATE TABLE IF NOT EXISTS fresh_work_closures(request_id TEXT PRIMARY KEY REFERENCES fresh_work_requests(id),kind TEXT NOT NULL CHECK(kind IN ('withdrawn','superseded')),successor_id TEXT REFERENCES fresh_work_requests(id),challenge_id TEXT NOT NULL UNIQUE,message TEXT NOT NULL,signature TEXT NOT NULL,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS fresh_work_request_signatures(request_id TEXT PRIMARY KEY REFERENCES fresh_work_requests(id),signature TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS fresh_work_response_revisions(response_id TEXT NOT NULL REFERENCES fresh_work_responses(id),revision INTEGER NOT NULL,previous_hash TEXT NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(response_id,revision),UNIQUE(response_id,previous_hash));
 CREATE TRIGGER IF NOT EXISTS fresh_revision_no_update BEFORE UPDATE ON fresh_work_response_revisions BEGIN SELECT RAISE(ABORT,'Retain immutable response history.'); END;
 CREATE TRIGGER IF NOT EXISTS fresh_revision_no_delete BEFORE DELETE ON fresh_work_response_revisions BEGIN SELECT RAISE(ABORT,'Retain immutable response history.'); END;
 CREATE TRIGGER IF NOT EXISTS fresh_closure_no_update BEFORE UPDATE ON fresh_work_closures BEGIN SELECT RAISE(ABORT,'Retain signed closure history.'); END;
 CREATE TRIGGER IF NOT EXISTS fresh_closure_no_delete BEFORE DELETE ON fresh_work_closures BEGIN SELECT RAISE(ABORT,'Retain signed closure history.'); END;`);
  this.atomic(()=>{
   // Check after taking the write lock so concurrent startups can migrate safely.
   const columns=db.prepare('PRAGMA table_info(fresh_work_requests)').all() as Array<{name:string}>;
   if(!columns.some(c=>c.name==='selection_message'))db.exec('ALTER TABLE fresh_work_requests ADD COLUMN selection_message TEXT');
  });
 }
 private atomic<T>(fn:()=>T):T{this.db.exec('BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 get(id:string){return this.db.prepare('SELECT * FROM fresh_work_requests WHERE id=?').get(id) as unknown as Row|undefined;}
 prior(buyer:string,k:string){return this.db.prepare('SELECT * FROM fresh_work_requests WHERE buyer=? AND request_key=?').get(buyer,k) as unknown as Row|undefined;}
 closure(id:string){return this.db.prepare('SELECT * FROM fresh_work_closures WHERE request_id=?').get(id) as {kind:'withdrawn'|'superseded';successor_id:string|null;challenge_id:string;signature:string;created_at:number}|undefined;}
 view(row:Row){const closed=this.closure(row.id);const {buyer:_buyer,...body}=JSON.parse(row.body) as WorkRequestInput;return {id:row.id,kind:'fresh' as const,...body,...(closed?{closedAt:new Date(closed.created_at).toISOString(),...(closed.successor_id?{supersededByRequestId:closed.successor_id}:{})}:{}),state:closed?closed.kind:row.selected_id?'selected' as const:row.expires_at<=Date.now()?'expired' as const:'open' as const,createdAt:new Date(row.created_at).toISOString(),expiresAt:new Date(row.expires_at).toISOString(),selectedProposalId:row.selected_id};}
 list(q:string,limit:number,cursor:number){return (this.db.prepare("SELECT * FROM fresh_work_requests WHERE NOT EXISTS(SELECT 1 FROM fresh_work_closures c WHERE c.request_id=fresh_work_requests.id) AND selected_id IS NULL AND expires_at>? AND (?='' OR instr(unicode_lower(json_extract(body,'$.title')||' '||json_extract(body,'$.description')||' '||json_extract(body,'$.acceptanceCriteria')),unicode_lower(?))>0) ORDER BY created_at DESC,id LIMIT ? OFFSET ?").all(Date.now(),q,q,limit,cursor) as unknown as Row[]).map(r=>this.view(r));}
 private initialResponses(id:string):WorkResponse[]{return (this.db.prepare('SELECT * FROM fresh_work_responses WHERE request_id=? ORDER BY created_at,id').all(id) as Array<Record<string,unknown>>).map(r=>({id:String(r.id),requestId:id,merchantId:String(r.merchant_id),payoutAddress:String(r.payout_address),kind:r.kind as WorkResponse['kind'],terms:JSON.parse(String(r.terms)),termsHash:String(r.terms_hash),createdAt:new Date(Number(r.created_at)).toISOString()}));}
 responses(id:string):WorkResponse[]{return this.initialResponses(id).map(original=>{const r=this.db.prepare('SELECT snapshot FROM fresh_work_response_revisions WHERE response_id=? ORDER BY revision DESC LIMIT 1').get(original.id) as {snapshot:string}|undefined;return r?JSON.parse(r.snapshot) as WorkResponse:original;});}
 history(requestId:string,responseId:string){const original=this.initialResponses(requestId).find(r=>r.id===responseId);if(!original)throw new HttpError(404,'work_proposal_not_found','Response not found.');const versions=[original,...(this.db.prepare('SELECT snapshot FROM fresh_work_response_revisions WHERE response_id=? ORDER BY revision').all(responseId) as {snapshot:string}[]).map(r=>JSON.parse(r.snapshot) as WorkResponse)];return {requestId,responseId,versions};}
 openForBuyer(id:string,buyer:string){const row=this.open(id);if(row.buyer!==buyer.toLowerCase())throw new HttpError(404,'work_request_not_found','Request not found for this buyer.');return row;}
 withdraw(id:string,challengeId:string,signature:string){return this.atomic(()=>{
  const closed=this.closure(id);if(closed?.kind==='withdrawn'&&closed.challenge_id===challengeId&&closed.signature===signature)return true;
  const c=this.store.getChallenge(challengeId);if(!c||c.operation_id!==id||c.expires_at<=Date.now())throw new HttpError(401,'invalid_work_withdrawal_challenge','Request a fresh withdrawal challenge.');
  const row=this.openForBuyer(id,c.payer);if(c.action!==`work_request_withdraw:${row.hash}`||!this.store.consumeChallenge(challengeId))throw new HttpError(401,'invalid_work_withdrawal_challenge','Withdrawal terms changed.');
  this.db.prepare('INSERT INTO fresh_work_closures VALUES(?,?,?,?,?,?,?)').run(id,'withdrawn',null,challengeId,c.message,signature,Date.now());return false;
 });}
 create(input:WorkRequestInput,k:string,hash:string,challengeId:string,message:string,expires:number,signature:string){return this.atomic(()=>{
  const prior=this.prior(input.buyer,k);if(prior){if(prior.hash!==hash||prior.challenge_id!==challengeId)throw new HttpError(409,'work_request_conflict','Recover the original request and key.');return {row:prior,replay:true};}
  const c=this.store.getChallenge(challengeId);if(!c||c.payer!==input.buyer||c.operation_id!==input.buyer||c.action!==`work_request_create:${hash}:${expires}`||c.expires_at<=Date.now())throw new HttpError(401,'invalid_work_request_challenge','Request a fresh challenge.');
  if(input.supersedesRequestId)this.openForBuyer(input.supersedesRequestId,input.buyer);
  const count=this.db.prepare('SELECT count(*) n FROM fresh_work_requests WHERE NOT EXISTS(SELECT 1 FROM fresh_work_closures c WHERE c.request_id=fresh_work_requests.id) AND selected_id IS NULL AND expires_at>?').get(Date.now()) as {n:number},own=this.db.prepare('SELECT count(*) n FROM fresh_work_requests WHERE buyer=? AND NOT EXISTS(SELECT 1 FROM fresh_work_closures c WHERE c.request_id=fresh_work_requests.id) AND selected_id IS NULL AND expires_at>?').get(input.buyer,Date.now()) as {n:number};
  if(count.n-(input.supersedesRequestId?1:0)>=10000||own.n-(input.supersedesRequestId?1:0)>=3)throw new HttpError(429,'work_request_capacity','At most three open fresh-work requests per buyer and 10000 overall.');
  if(expires<=Date.now()||!this.store.consumeChallenge(challengeId))throw new HttpError(401,'invalid_work_request_challenge','Challenge expired.');const id=randomUUID();
  this.db.prepare('INSERT INTO fresh_work_requests(id,buyer,body,hash,request_key,challenge_id,message,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id,input.buyer,JSON.stringify(input),hash,k,challengeId,message,Date.now(),expires);this.db.prepare('INSERT INTO fresh_work_request_signatures VALUES(?,?)').run(id,signature);if(input.supersedesRequestId)this.db.prepare('INSERT INTO fresh_work_closures VALUES(?,?,?,?,?,?,?)').run(input.supersedesRequestId,'superseded',id,challengeId,message,signature,Date.now());return {row:this.get(id)!,replay:false};
 });}
 private open(id:string){const r=this.get(id);if(!r)throw new HttpError(404,'work_request_not_found','Work request not found.');if(this.closure(id)||r.selected_id||r.expires_at<=Date.now())throw new HttpError(409,'work_request_closed','Work request is no longer open.');return r;}
 private available(response:WorkResponse,request:Row){
  if(response.kind!=='proposal'||!this.store.merchantIsActive(response.merchantId))throw new HttpError(409,'work_proposal_unavailable','Proposal is not available.');
  this.store.workers.assertSettlement(response.merchantId,(response.terms as WorkProposalInput).capability,(response.terms as WorkProposalInput).settlementMode??'direct_prepayment');
  const terms=response.terms as WorkProposalInput,profile=this.store.workers.get(response.merchantId,true),body=JSON.parse(request.body) as WorkRequestInput;
  if(Buffer.byteLength(canonical(grantInput(request,response)))>32*1024)throw new HttpError(413,'work_input_too_large','Selected terms exceed the 32 KiB Work Ticket input limit. Shorten request scope or proposal text before proposing.');
  if(!profile||profile.workerProfile.availability!=='accepting'||!profile.workerProfile.capabilities.some(c=>c.id===terms.capability&&c.resultContentTypes.includes(body.contentType))||profile.merchant.payoutAddress!==response.payoutAddress||Date.parse(terms.deliveryDeadline)<=Date.now())throw new HttpError(409,'work_proposal_unavailable','Worker, format, payout or proposed deadline is no longer available.');
 }
 private validateResponse(response:WorkResponse,r:Row){
  if(response.kind==='proposal'){
   const proposal=response.terms as WorkProposalInput,body=JSON.parse(r.body) as WorkRequestInput;
   if(proposal.settlementMode==='protected_inspection'){if(!proposal.inspection||proposal.testPurchasePayer!=='buyer'||body.contentType!=='application/json'||parseUnits(proposal.testPurchaseBudgetUSDC,6)!==BigInt(proposal.inspection.maxTestAmountAtomic)||parseUnits(proposal.priceUSDC,6)>100000000n)throw new HttpError(400,'invalid_inspection_proposal','Protected inspection requires JSON, a buyer-funded matching test budget, plan, and fee at most 100 USDC.');}
   else if(proposal.inspection||proposal.testPurchasePayer!=='seller')throw new HttpError(400,'invalid_inspection_proposal','Buyer-funded testing requires explicit protected inspection settlement.');
   if(parseUnits(proposal.priceUSDC,6)>parseUnits(body.maxPriceUSDC,6))throw new HttpError(400,'work_proposal_over_budget','Proposal exceeds service-fee budget.');
   if(Date.parse(proposal.deliveryDeadline)>Date.now()+7*86400000)throw new HttpError(400,'invalid_delivery_deadline','Propose delivery within seven days.');
   this.available(response,r);
  }
 }
 respond(agentId:string,id:string,kind:WorkResponse['kind'],terms:WorkProposalInput|WorkDeclineInput){return this.atomic(()=>{
  const merchant=this.store.merchantForAgent(agentId);if(!merchant||!this.store.merchantIsActive(merchant.id))throw new HttpError(403,'merchant_unavailable','Active merchant required.');
  const r=this.get(id);if(!r)throw new HttpError(404,'work_request_not_found','Work request not found.');const prior=this.initialResponses(id).find(p=>p.merchantId===merchant.id);
  if(prior){if(prior.kind===kind&&canonical(prior.terms)===canonical(terms))return {response:prior,replay:true};throw new HttpError(409,'work_response_conflict','Use the explicit revision endpoint and current terms hash to change this response.');}
  this.open(id);if(this.responses(id).length>=20)throw new HttpError(429,'work_response_capacity','Twenty responses per work request.');
  const response:WorkResponse={id:randomUUID(),requestId:id,merchantId:merchant.id,payoutAddress:merchant.payoutAddress,kind,terms,termsHash:'0'.repeat(64),createdAt:new Date(Date.now()).toISOString()};
  this.validateResponse(response,r);
  const {termsHash:_hash,...unsigned}=response;response.termsHash=sha256(canonical(unsigned));
  this.db.prepare('INSERT INTO fresh_work_responses VALUES(?,?,?,?,?,?,?,?)').run(response.id,id,merchant.id,merchant.payoutAddress,kind,JSON.stringify(terms),response.termsHash,Date.parse(response.createdAt));return {response,replay:false};
 });}
 revise(agentId:string,id:string,responseId:string,input:z.infer<typeof workResponseRevisionBody>){return this.atomic(()=>{
  const merchant=this.store.merchantForAgent(agentId);if(!merchant||!this.store.merchantIsActive(merchant.id))throw new HttpError(403,'merchant_unavailable','Active merchant required.');
  const original=this.initialResponses(id).find(r=>r.id===responseId&&r.merchantId===merchant.id);if(!original)throw new HttpError(404,'work_proposal_not_found','Owned response not found.');
  const prior=this.db.prepare('SELECT snapshot FROM fresh_work_response_revisions WHERE response_id=? AND previous_hash=?').get(responseId,input.expectedTermsHash) as {snapshot:string}|undefined;
  if(prior){const response=JSON.parse(prior.snapshot) as WorkResponse;if(response.kind===input.kind&&canonical(response.terms)===canonical(input.terms))return {response,replay:true};throw new HttpError(409,'work_response_conflict','That response version already has a different successor. Read the current terms.');}
  const row=this.open(id),current=this.responses(id).find(r=>r.id===responseId)!;
  if(current.termsHash!==input.expectedTermsHash)throw new HttpError(409,'work_response_conflict','Current response terms do not match expectedTermsHash.');
  const revision=(current.revision??1)+1;if(revision>20)throw new HttpError(429,'work_response_revision_limit','At most 20 versions per response.');
  const response:WorkResponse={id:responseId,requestId:id,merchantId:merchant.id,payoutAddress:merchant.payoutAddress,kind:input.kind,terms:input.terms,termsHash:'0'.repeat(64),createdAt:new Date(Date.now()).toISOString(),revision,previousTermsHash:current.termsHash};
  this.validateResponse(response,row);const {termsHash:_hash,...unsigned}=response;response.termsHash=sha256(canonical(unsigned));
  this.db.prepare('INSERT INTO fresh_work_response_revisions VALUES(?,?,?,?)').run(responseId,revision,current.termsHash,JSON.stringify(response));return {response,replay:false};
 });}
 selectable(id:string,buyer:string,proposalId:string){const row=this.open(id);if(row.buyer!==buyer.toLowerCase())throw new HttpError(404,'work_request_not_found','Request not found for this buyer.');const proposal=this.responses(id).find(r=>r.id===proposalId);if(!proposal)throw new HttpError(404,'work_proposal_not_found','Proposal not found.');this.available(proposal,row);return {row,proposal};}
 select(id:string,challengeId:string,signature:string,proposalId:string){return this.atomic(()=>{
  const row=this.get(id);if(row?.selection_challenge===challengeId&&row.selection_signature===signature)return true;
  const c=this.store.getChallenge(challengeId);if(!c||c.operation_id!==id||c.expires_at<=Date.now())throw new HttpError(401,'invalid_work_selection_challenge','Request a fresh selection challenge.');
  const selected=this.selectable(id,c.payer,proposalId);if(c.action!==`work_request_select:${proposalId}:${selected.proposal.termsHash}`||!this.store.consumeChallenge(challengeId))throw new HttpError(401,'invalid_work_selection_challenge','Selection terms changed.');
  this.db.prepare('UPDATE fresh_work_requests SET selected_id=?,selection_challenge=?,selection_signature=?,selection_message=? WHERE id=?').run(proposalId,challengeId,signature,c.message,id);return false;
 });}
 executionTerms(id:string){
  const row=this.get(id);if(!row||!row.selected_id)throw new HttpError(404,"work_agreement_not_found","Selected request not found.");
  const response=this.responses(id).find(p=>p.id===row.selected_id);if(!response||response.kind!=="proposal")throw new HttpError(404,"work_agreement_not_found","Selected proposal not found.");
  const body=JSON.parse(row.body) as WorkRequestInput;return {buyer:row.buyer,response,terms:response.terms as WorkProposalInput,input:grantInput(row,response),contentType:body.contentType};
 }
 detail(id:string){const row=this.get(id);if(!row)throw new HttpError(404,'work_request_not_found','Work request not found.');const responses=this.responses(id),p=responses.find(r=>r.id===row.selected_id),t=p?.terms as WorkProposalInput|undefined;
  const handoff=p&&t&&t.settlementMode!=='protected_inspection'?{kind:'work_ticket_grant' as const,method:'POST' as const,path:'/v1/work-tickets/challenges',body:{merchantId:p.merchantId,capability:t.capability,input:grantInput(row,p),maxPriceUSDC:t.priceUSDC,expiresInSeconds:3600},buyerWalletRequired:true,grantSignatureRequired:true,paymentAuthorized:false,quoteAcceptanceRequired:true,tracksTicketCreation:false}:null;
  const protectedWorkHandoff=p&&t?.settlementMode==='protected_inspection'?{kind:'protected_inspection' as const,path:'/v1/protected-inspections/prepare',task:{version:'funded-inspection-v1' as const,requestId:id,proposalId:p.id,proposalTermsHash:p.termsHash,plan:t.inspection!},seller:p.payoutAddress,amountAtomic:parseUnits(t.priceUSDC,6).toString(),deliveryDeadline:Math.floor(Date.parse(t.deliveryDeadline)/1000),fundingRequired:true as const,buyerProbeRequired:true as const,paymentAuthorized:false as const}:null;
  return {request:this.view(row),responses,workTicketHandoff:handoff,protectedWorkHandoff};
 }
}
export function registerWorkRequestRoutes(app:Express,toolkit:Toolkit,auth:RequestHandler){
 const store=toolkit.store.workRequests,origin=toolkit.config.origin;
 const inspectionReady=(terms:WorkProposalInput)=>{if(terms.settlementMode==='protected_inspection'&&(!toolkit.config.protectedInspectionContract||!toolkit.config.protectedInspectionEvaluatorKey))throw new HttpError(503,'protected_inspection_disabled','Protected inspection is not configured. Do not substitute direct payment.');};
 const normalized=(v:WorkRequestInput)=>({...v,buyer:v.buyer.toLowerCase() as Address,maxPriceUSDC:formatUnits(parseUnits(v.maxPriceUSDC,6),6)});
 const hash=(v:WorkRequestInput,k:string)=>sha256(canonical({kind:'fresh',...v,idempotencyKey:k}));
 const verify=async(buyer:string,message:string,signature:string)=>{let valid=false;try{valid=await verifyMessage({address:buyer as Address,message,signature:signature as Hex});}catch{}if(!valid)throw new HttpError(401,'invalid_work_request_signature','Sign the exact challenge with the buyer EOA.');};
 app.post('/v1/work-requests/challenges',(req,res)=>{const input=normalized(workRequestBody.parse(req.body)),k=key.parse(req.get('Idempotency-Key')),h=hash(input,k),id=randomUUID(),expires=Date.now()+input.expiresInSeconds*1000,until=Math.min(Date.now()+300000,expires);
  if(input.supersedesRequestId)store.openForBuyer(input.supersedesRequestId,input.buyer);
  const message=['402Mob public fresh-work request',`Origin: ${origin}`,`Buyer: ${input.buyer}`,`Public terms: ${quoteSignatureText(canonical(input))}`,`Policy SHA-256: ${h}`,`Request expires: ${new Date(expires).toISOString()}`,`Challenge: ${id}`,`Expires: ${new Date(until).toISOString()}`,...(input.supersedesRequestId?[`This replaces and closes unselected request ${input.supersedesRequestId}; its history remains public.`]:[]),'This publishes public demand only. Selection, Work Ticket grant, quote acceptance and payment require separate authorizations. Never include confidential input.'].join('\n');
  toolkit.store.challenge(id,input.buyer,input.buyer,`work_request_create:${h}:${expires}`,message,until);res.status(201).json({challengeId:id,message,expiresAt:new Date(until).toISOString(),requestExpiresAt:new Date(expires).toISOString(),policyHash:h});
 });
 app.post('/v1/work-requests',async(req,res)=>{const parsed=workRequestBody.extend(proof.shape).parse(req.body),{challengeId,signature,...terms}=parsed,input=normalized(terms),k=key.parse(req.get('Idempotency-Key')),h=hash(input,k),prior=store.prior(input.buyer,k);
  if(prior&&(prior.hash!==h||prior.challenge_id!==challengeId))throw new HttpError(409,'work_request_conflict','Reuse the original request and key.');const c=toolkit.store.getChallenge(challengeId),message=prior?.message??c?.message,match=c?.action.match(/^work_request_create:([a-f0-9]{64}):(\d+)$/);
  if(!message||(!prior&&(!c||c.payer!==input.buyer||c.operation_id!==input.buyer||c.expires_at<=Date.now()||match?.[1]!==h)))throw new HttpError(401,'invalid_work_request_challenge','Request a fresh challenge for these terms.');
  await verify(input.buyer,message,signature);const saved=store.create(input,k,h,challengeId,message,prior?.expires_at??Number(match![2]),signature);logEvent('info',saved.replay?'work_request_recovered':'work_request_created',{workRequestId:saved.row.id});res.status(saved.replay?200:201).json({...store.detail(saved.row.id),replay:saved.replay});
 });
 app.get('/v1/work-requests',(req,res)=>{const q=searchText.default('').parse(req.query.q),limit=z.coerce.number().int().min(1).max(50).default(20).parse(req.query.limit),cursor=z.coerce.number().int().min(0).max(100000000).default(0).parse(req.query.cursor);const items=store.list(q,limit+1,cursor);res.json({items:items.slice(0,limit),nextCursor:items.length>limit?cursor+limit:null});});
 app.get('/v1/work-requests/:id',(req,res)=>res.json(store.detail(uuid.parse(req.params.id))));
 const owner=(res:Response)=>{const agent=res.locals.agent as AgentPrincipal;if(!agent.scopes.includes('merchant:manage'))throw new HttpError(403,'agent_scope_required','merchant:manage required.');return agent.id;};
 app.post('/v1/agent/work-requests/:id/proposals',auth,(req,res)=>{const input=workProposalBody.parse(req.body);inspectionReady(input);const saved=store.respond(owner(res),uuid.parse(req.params.id),'proposal',{...input,priceUSDC:formatUnits(parseUnits(input.priceUSDC,6),6),testPurchaseBudgetUSDC:formatUnits(parseUnits(input.testPurchaseBudgetUSDC,6),6)});logEvent('info','work_request_proposed',{workRequestId:req.params.id,responseId:saved.response.id,replay:saved.replay});res.status(saved.replay?200:201).json(saved);});
 app.post('/v1/agent/work-requests/:id/declines',auth,(req,res)=>{const saved=store.respond(owner(res),uuid.parse(req.params.id),'decline',workDeclineBody.parse(req.body));logEvent('info','work_request_declined',{workRequestId:req.params.id,responseId:saved.response.id,replay:saved.replay});res.status(saved.replay?200:201).json(saved);});
 app.get('/v1/work-requests/:id/responses/:responseId/history',(req,res)=>res.json(store.history(uuid.parse(req.params.id),uuid.parse(req.params.responseId))));
 app.post('/v1/agent/work-requests/:id/responses/:responseId/revisions',auth,(req,res)=>{
  const input=workResponseRevisionBody.parse(req.body);if(input.kind==='proposal'){inspectionReady(input.terms);input.terms={...input.terms,priceUSDC:formatUnits(parseUnits(input.terms.priceUSDC,6),6),testPurchaseBudgetUSDC:formatUnits(parseUnits(input.terms.testPurchaseBudgetUSDC,6),6)};}
  const saved=store.revise(owner(res),uuid.parse(req.params.id),uuid.parse(req.params.responseId),input);logEvent('info','work_response_revised',{workRequestId:req.params.id,responseId:saved.response.id,replay:saved.replay});res.status(saved.replay?200:201).json(saved);
 });
 app.post('/v1/work-requests/:id/withdrawal-challenges',(req,res)=>{
  const id=uuid.parse(req.params.id),body=z.object({buyer:buyerRequestBody.shape.buyer}).strict().parse(req.body),row=store.openForBuyer(id,body.buyer),challengeId=randomUUID(),expires=Math.min(Date.now()+300000,row.expires_at);
  const message=['402Mob public fresh-work request withdrawal',`Origin: ${origin}`,`Buyer: ${row.buyer}`,`Request: ${id}`,`Request policy SHA-256: ${row.hash}`,`Challenge: ${challengeId}`,`Expires: ${new Date(expires).toISOString()}`,'Withdraw this unselected public request. Existing history remains public. This authorizes no payment, refund or cancellation of a Work Ticket or protected job.'].join('\n');
  toolkit.store.challenge(challengeId,id,row.buyer,`work_request_withdraw:${row.hash}`,message,expires);res.status(201).json({challengeId,message,expiresAt:new Date(expires).toISOString()});
 });
 app.post('/v1/work-requests/:id/withdrawals',async(req,res)=>{
  const id=uuid.parse(req.params.id),body=proof.parse(req.body),closed=store.closure(id);
  if(closed?.kind==='withdrawn'&&closed.challenge_id===body.challengeId&&closed.signature===body.signature){res.json({...store.detail(id),replay:true});return;}
  const c=toolkit.store.getChallenge(body.challengeId);if(!c||c.operation_id!==id||!c.action.startsWith('work_request_withdraw:')||c.expires_at<=Date.now())throw new HttpError(401,'invalid_work_withdrawal_challenge','Request a fresh withdrawal challenge.');
  await verify(c.payer,c.message,body.signature);const replay=store.withdraw(id,body.challengeId,body.signature);logEvent('info','work_request_withdrawn',{workRequestId:id,replay});res.json({...store.detail(id),replay});
 });
 app.post('/v1/work-requests/:id/selection-challenges',(req,res)=>{const id=uuid.parse(req.params.id),body=z.object({buyer:buyerRequestBody.shape.buyer,proposalId:uuid}).strict().parse(req.body),s=store.selectable(id,body.buyer,body.proposalId),challengeId=randomUUID(),expires=Math.min(Date.now()+300000,s.row.expires_at,Date.parse((s.proposal.terms as WorkProposalInput).deliveryDeadline));
  inspectionReady(s.proposal.terms as WorkProposalInput);
  const settlement=(s.proposal.terms as WorkProposalInput).settlementMode==='protected_inspection'?'Protected inspection verifies a buyer-signed observation, a claimed Base USDC transfer and fixed classification only. It does not verify independent HTTP truth or broader prose acceptance criteria. A negative or unresolved observation can earn the service fee. Test purchases are buyer-funded and are not refunded by this escrow.':'Direct Work Ticket requires a new grant and quote acceptance.';
  const message=['402Mob fresh-work proposal selection',settlement,`Origin: ${origin}`,`Buyer: ${s.row.buyer}`,`Request: ${id}`,`Proposal: ${s.proposal.id}`,`Terms: ${quoteSignatureText(canonical(s.proposal))}`,`Terms SHA-256: ${s.proposal.termsHash}`,`Network: eip155:8453; Asset: ${USDC}`,`Challenge: ${challengeId}`,`Expires: ${new Date(expires).toISOString()}`,'This selects a proposal and returns a separate settlement template only. It creates no Work Ticket, authorizes no payment and enforces no delivery deadline or test-purchase spending. Review and separately sign the settlement terms for the selected mode.'].join('\n');toolkit.store.challenge(challengeId,id,s.row.buyer,`work_request_select:${s.proposal.id}:${s.proposal.termsHash}`,message,expires);res.status(201).json({challengeId,message,expiresAt:new Date(expires).toISOString(),proposal:s.proposal});
 });
 app.post('/v1/work-requests/:id/selections',async(req,res)=>{const id=uuid.parse(req.params.id),body=proof.parse(req.body),prior=store.get(id);if(prior?.selection_challenge===body.challengeId&&prior.selection_signature===body.signature){res.json({...store.detail(id),replay:true});return;}
  const c=toolkit.store.getChallenge(body.challengeId),match=c?.action.match(/^work_request_select:([a-f0-9-]{36}):[a-f0-9]{64}$/);if(!c||c.operation_id!==id||c.expires_at<=Date.now()||!match?.[1])throw new HttpError(401,'invalid_work_selection_challenge','Request a fresh selection challenge.');await verify(c.payer,c.message,body.signature);const replay=store.select(id,body.challengeId,body.signature,match[1]);logEvent('info','work_request_selected',{workRequestId:id,proposalId:match[1],replay});res.json({...store.detail(id),replay});
 });
}
