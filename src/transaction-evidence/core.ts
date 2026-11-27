import {createHash} from 'node:crypto';
import {z} from 'zod';
import {verifyMessage,parseUnits,type Address,type Hex} from 'viem';
import {transactionEvidenceSchema,transactionEvidenceContentSchema,MAX_BUNDLE_BYTES,EVIDENCE_ASSET,type TransactionEvidence,type EvidenceContent,type EvidenceProof} from './schema.js';
export * from './schema.js';

/** The existing 402Mob sorted-key JSON convention; not RFC 8785. */
export function evidenceCanonical(value:unknown):string {
 if(value===null||typeof value!=='object'){const text=JSON.stringify(value);if(text===undefined)throw new Error('Non-JSON value');return text;}
 if(Array.isArray(value))return '['+value.map(evidenceCanonical).join(',')+']';
 return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+evidenceCanonical((value as Record<string,unknown>)[k])).join(',')+'}';
}
export const evidenceHash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
export function makeEvidenceBundle(content:EvidenceContent):TransactionEvidence {
 const parsed=transactionEvidenceContentSchema.parse(content),bundle={...parsed,bundleHash:evidenceHash(evidenceCanonical(parsed))};
 if(Buffer.byteLength(JSON.stringify(bundle))>MAX_BUNDLE_BYTES)throw new Error('Evidence bundle exceeds size limit');
 return bundle;
}
export function parseEvidenceBundle(value:unknown):TransactionEvidence {
 // Bound serialized input before recursive schema processing. Client transport also bounds raw bytes.
 const serialized=JSON.stringify(value);if(!serialized||Buffer.byteLength(serialized)>MAX_BUNDLE_BYTES)throw new Error('Invalid evidence size');
 return transactionEvidenceSchema.parse(value);
}
export interface EvidenceExpectation {origin:string;ticketId:string;buyer:string;bundleHash?:string|undefined;inputBytes?:Uint8Array;resultBytes?:Uint8Array}
export interface EvidenceCheck {code:string;status:'verified'|'invalid'|'missing'|'not_applicable';detail:string}
export interface EvidenceVerification {
 protocol:'402mob.transaction-evidence-report.v1';
 outcome:'invalid'|'incomplete'|'checked';checks:EvidenceCheck[];
 chainVerification:'not_performed';qualityAssessment:'not_performed';snapshotAuthenticity:'not_proven';
}
/** Exactly one labeled line. Never accept substring matches or duplicate fields. */
function field(message:string,label:string):string {
 const lines=message.split('\n').filter(l=>l.startsWith(label+': '));
 if(lines.length!==1)throw new Error('Missing or duplicated '+label);
 return lines[0]!.slice(label.length+2);
}
function same(actual:unknown,expected:unknown):void {if(actual!==expected)throw new Error('Binding mismatch');}
function exactMessage(message:string,heading:string,labels:string[],ending:string,secondLine?:string):void {
 same(message,[heading,...(secondLine?[secondLine]:[]),...labels.map(label=>label+': '+field(message,label)),ending].join('\n'));
}
function iso(value:string):number {const ms=Date.parse(value);if(!Number.isFinite(ms)||new Date(ms).toISOString()!==value)throw new Error('Invalid time');return ms;}
// Proposal deadlines use the public API's datetime grammar, not the server's
// fixed millisecond serialization. Validate without rewriting signed text.
const proposalDeadlineSchema=z.string().datetime();
function proposalDeadline(value:unknown):number {return Date.parse(proposalDeadlineSchema.parse(value));}
const quoted=(s:string)=>JSON.stringify(s).replace(/[\u2028\u2029]/g,c=>'\\u'+c.charCodeAt(0).toString(16));

/** Offline checks require independently chosen expectations; they never query a chain or URL. */
export async function verifyEvidenceBundle(value:unknown,expected:EvidenceExpectation):Promise<EvidenceVerification> {
 const checks:EvidenceCheck[]=[];
 const add=(code:string,status:EvidenceCheck['status'],detail:string)=>checks.push({code,status,detail});
 const finish=():EvidenceVerification=>({protocol:'402mob.transaction-evidence-report.v1',outcome:checks.some(c=>c.status==='invalid')?'invalid':checks.some(c=>c.status==='missing')?'incomplete':'checked',checks,chainVerification:'not_performed',qualityAssessment:'not_performed',snapshotAuthenticity:'not_proven'});
 let b:TransactionEvidence;
 try {b=parseEvidenceBundle(value);}catch{add('schema','invalid','Malformed or oversized evidence bundle.');return finish();}
 const {bundleHash,...content}=b;
 const test=(code:string,fn:()=>void,detail:string)=>{try{fn();add(code,'verified',detail);return true;}catch{add(code,'invalid','Signature, hash or binding does not match.');return false;}};
 test('bundle_integrity',()=>{same(evidenceHash(evidenceCanonical(content)),bundleHash);if(expected.bundleHash!==undefined)same(bundleHash,expected.bundleHash);},'Canonical snapshot hash matches. Without a previously trusted hash this is not provenance.');
 const context=test('expected_context',()=>{
  if(!expected.origin||!expected.ticketId||!/^0x[0-9a-fA-F]{40}$/.test(expected.buyer))throw new Error('Expectations required');
  same(new URL(expected.origin).origin,expected.origin);same(b.origin,expected.origin);same(b.subject.ticketId,expected.ticketId);same(b.subject.buyer.toLowerCase(),expected.buyer.toLowerCase());
 },'Bundle labels match caller-supplied origin, ticket and buyer; labels alone are not signed.');
 if(!context)return finish();
 const t=b.subject;
 const proof=async(code:string,p:EvidenceProof|null,heading:string,bindings:(message:string)=>void)=>{
  if(!p?.message||!p.signature||!p.challengeId){add(code,'missing','Exact message, signature or challenge ID was not retained or the action has not occurred.');return false;}
  try {
   same(p.message.split('\n')[0],heading);same(field(p.message,'Origin'),expected.origin);same(field(p.message,'Challenge'),p.challengeId);iso(field(p.message,'Expires'));
   bindings(p.message);
   if(!await verifyMessage({address:expected.buyer as Address,message:p.message,signature:p.signature as Hex}))throw new Error('Signature');
   add(code,'verified','Buyer EIP-191 signature and the recorded action bindings match. This is not payment authority or quality certification.');return true;
  }catch{add(code,'invalid','Signature, message format or action bindings do not match.');return false;}
 };
 const grantVerified=await proof('grant',b.grant,'402Mob agent work ticket grant',m=>{
  exactMessage(m,'402Mob agent work ticket grant',[...(b.negotiation?['Negotiation']:[]),...(b.agreement?['Agreement']:[]),'Origin','Buyer wallet','Worker merchant','Capability','Input SHA-256','Maximum USDC atomic','Network','Asset','Issued','Ticket expires','Idempotency key','Policy SHA-256','Challenge','Expires'],'This EIP-191 signature grants this ticket policy up to its maximum budget. It does not authorize payment. Accepting a seller quote and x402 payment each require separate authorization.');
  same(field(m,'Buyer wallet').toLowerCase(),t.buyer.toLowerCase());same(field(m,'Worker merchant'),t.merchantId);same(field(m,'Capability'),quoted(t.capability));same(field(m,'Input SHA-256'),t.inputHash);same(field(m,'Maximum USDC atomic'),t.maxAmountAtomic);same(field(m,'Network'),b.network);same(field(m,'Asset').toLowerCase(),EVIDENCE_ASSET);same(field(m,'Ticket expires'),t.expiresAt);same(field(m,'Idempotency key'),t.idempotencyKey);
  const issued=iso(field(m,'Issued')),expires=iso(t.expiresAt),until=iso(field(m,'Expires')),duration=(expires-issued)/1000;
  if(!Number.isInteger(duration)||duration<60||duration>86400||until<=issued||until>Math.min(expires,issued+300000))throw new Error('Grant time');
  if(b.negotiation){same(field(m,'Negotiation'),evidenceCanonical(b.negotiation.reference));if(b.agreement)throw new Error('Conflicting bindings');}
  const agreementLines=m.split('\n').filter(l=>l.startsWith('Agreement: '));
  if(b.agreement)same(field(m,'Agreement'),evidenceCanonical(b.agreement));else same(agreementLines.length,0);
  const policy={buyer:t.buyer.toLowerCase(),merchantId:t.merchantId,capability:t.capability,inputHash:t.inputHash,maxAmount:t.maxAmountAtomic,expiresInSeconds:duration,idempotencyKey:t.idempotencyKey,...(b.negotiation?{negotiation:b.negotiation.reference}:{}),...(b.agreement?{agreement:b.agreement}:{})};
  same(field(m,'Policy SHA-256'),evidenceHash(evidenceCanonical(policy)));
 });
 if(b.agreement){
  const a=b.agreement,s=b.selection;
  if(!s){add('selection','missing','Linked agreement has no retained selection proof.');}
  else await proof('selection',s.proof,'402Mob fresh-work proposal selection',m=>{
   exactMessage(m,'402Mob fresh-work proposal selection',['Origin','Buyer','Request','Proposal','Terms','Terms SHA-256','Network','Challenge','Expires'],'This selects a proposal and returns a separate settlement template only. It creates no Work Ticket, authorizes no payment and enforces no delivery deadline or test-purchase spending. Review and separately sign the settlement terms for the selected mode.','Direct Work Ticket requires a new grant and quote acceptance.');
   same(s.requestId,a.requestId);same(s.proposalId,a.proposalId);same(s.termsHash,a.proposalTermsHash);
   same(field(m,'Buyer').toLowerCase(),t.buyer.toLowerCase());same(field(m,'Request'),s.requestId);same(field(m,'Proposal'),s.proposalId);same(field(m,'Terms SHA-256'),s.termsHash);same(field(m,'Network').toLowerCase(),`eip155:8453; asset: ${EVIDENCE_ASSET}`);
   const serialized=JSON.parse(field(m,'Terms'));if(typeof serialized!=='string')throw new Error('Terms');const proposal=JSON.parse(serialized);
   same(evidenceCanonical(proposal),serialized);const {termsHash,...unsigned}=proposal;same(termsHash,s.termsHash);same(evidenceHash(evidenceCanonical(unsigned)),s.termsHash);same(proposal.id,s.proposalId);same(proposal.requestId,s.requestId);same(proposal.merchantId,t.merchantId);same(proposal.kind,'proposal');same(proposal.terms.capability,t.capability);
   if((proposal.terms.settlementMode??'direct_prepayment')!=='direct_prepayment')throw new Error('Wrong settlement mode');
   if(typeof proposal.terms.priceUSDC!=='string'||! /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/.test(proposal.terms.priceUSDC))throw new Error('Invalid price');same(parseUnits(proposal.terms.priceUSDC,6).toString(),t.maxAmountAtomic);
   if(iso(field(m,'Expires'))>proposalDeadline(proposal.terms.deliveryDeadline))throw new Error('Selection deadline');
   if(b.quote){same(proposal.payoutAddress.toLowerCase(),b.quote.payTo.toLowerCase());same(proposal.terms.deliverable,b.quote.deliverable);same(b.quote.amountAtomic,t.maxAmountAtomic);}
  });
 }else {add('selection',b.selection?'invalid':'not_applicable',b.selection?'Selection supplied without a signed agreement reference.':'Unlinked ticket; no verified selection linkage claimed.');}
 if(b.negotiation)test('negotiation_binding',()=>{
  const n=b.negotiation!;
  same(n.reference.termsHash,evidenceHash(evidenceCanonical({negotiationId:n.reference.negotiationId,buyerMerchantId:n.buyerMerchantId,sellerMerchantId:n.sellerMerchantId,terms:n.terms})));
  same(n.buyer.toLowerCase(),t.buyer.toLowerCase());same(n.sellerMerchantId,t.merchantId);same(n.terms.capability,t.capability);same(n.terms.paymentTerms,'direct_prepayment');same(parseUnits(n.terms.priceUSDC,6).toString(),t.maxAmountAtomic);
  same(iso(n.deliveryDeadline)-iso(b.observations.createdAt),n.terms.deliverySeconds*1000);
  if(iso(t.expiresAt)>Math.min(iso(n.expiresAt),iso(n.deliveryDeadline)))throw new Error('Negotiation expiry');
  if(b.quote){same(b.quote.amountAtomic,t.maxAmountAtomic);same(b.quote.payTo.toLowerCase(),n.payTo.toLowerCase());same(b.quote.deliverable,n.terms.deliverable);same(b.quote.contentType,n.terms.contentType);}
 },'Negotiated terms match the grant and quote. API acceptance history and task quality are not independently proven.');
 let ticketBound=false,grantBound=false;
 if(b.quote){
  const q=b.quote;
  test('quote_terms_hash',()=>{same(evidenceHash(evidenceCanonical({...(b.negotiation?{negotiation:b.negotiation}:{}),ticketId:t.ticketId,merchantId:t.merchantId,quoteId:q.id,amount:q.amountAtomic,deliverable:q.deliverable,contentType:q.contentType,expiresAt:q.expiresAt})),q.termsHash);if(BigInt(q.amountAtomic)>BigInt(t.maxAmountAtomic)||iso(q.expiresAt)>iso(t.expiresAt))throw new Error('Quote exceeds grant');},'Quote hash matches the recorded terms; this is not a seller signature.');
  const hasGrantBinding=q.acceptance?.message?.split('\n').some(l=>l.startsWith('Grant challenge: ')||l.startsWith('Grant message SHA-256: '))??false;
  ticketBound=await proof('quote_acceptance',q.acceptance,'402Mob work quote acceptance',m=>{
   const detailed=m.split('\n').some(l=>l.startsWith('Deliverable: ')||l.startsWith('Result content type: '));
   if(hasGrantBinding&&!detailed)throw new Error('Unknown acceptance format');
   exactMessage(m,'402Mob work quote acceptance',['Origin','Ticket',...(hasGrantBinding?['Grant challenge','Grant message SHA-256']:[]),...(b.negotiation?['Negotiation','Negotiated terms SHA-256']:[]),'Buyer wallet','Worker merchant','Worker payout wallet','Quote',...(detailed?['Deliverable','Result content type']:[]),'Quote terms SHA-256','Amount atomic USDC','Network','Asset','Quote expires','Challenge','Expires'],'This signature accepts these exact work terms and the exact amount. It does not authorize a payment; payment requires a separate x402 authorization.');
   if(b.negotiation){same(field(m,'Negotiation'),evidenceCanonical(b.negotiation.reference));same(field(m,'Negotiated terms SHA-256'),evidenceHash(evidenceCanonical(b.negotiation)));}
   if(hasGrantBinding){if(!b.grant.message||!b.grant.challengeId)throw new Error('Missing bound grant');same(field(m,'Grant challenge'),b.grant.challengeId);same(field(m,'Grant message SHA-256'),evidenceHash(b.grant.message));}
   same(field(m,'Ticket'),t.ticketId);same(field(m,'Buyer wallet').toLowerCase(),t.buyer.toLowerCase());same(field(m,'Worker merchant'),t.merchantId);same(field(m,'Worker payout wallet').toLowerCase(),q.payTo.toLowerCase());same(field(m,'Quote'),q.id);same(field(m,'Quote terms SHA-256'),q.termsHash);same(field(m,'Amount atomic USDC'),q.amountAtomic);same(field(m,'Network'),b.network);same(field(m,'Asset').toLowerCase(),b.asset);same(field(m,'Quote expires'),q.expiresAt);
   // Original acceptance messages bind the terms hash without the two human-readable lines.
   if(m.split('\n').some(l=>l.startsWith('Deliverable: ')||l.startsWith('Result content type: '))){same(field(m,'Deliverable'),JSON.stringify(q.deliverable));same(field(m,'Result content type'),q.contentType);}
   if(iso(field(m,'Expires'))>Math.min(iso(q.expiresAt),iso(t.expiresAt)))throw new Error('Acceptance time');
  });
  grantBound=ticketBound&&hasGrantBinding&&grantVerified;
 }else add('quote_acceptance','missing','No quote and acceptance are recorded.');
 const receipt=b.delivery.receipt;
 if(receipt){
  const receiptBound=await proof('buyer_receipt',receipt.proof,'402Mob work result receipt',m=>{exactMessage(m,'402Mob work result receipt',['Origin','Ticket','Buyer wallet','Result SHA-256','Verdict','Challenge','Expires'],"This records the buyer wallet's judgment of the result. It is not arbitration, a refund, or a certification of work quality.");same(field(m,'Ticket'),t.ticketId);same(field(m,'Buyer wallet').toLowerCase(),t.buyer.toLowerCase());same(field(m,'Result SHA-256'),b.delivery.resultHash);same(field(m,'Verdict'),receipt.verdict);});ticketBound=ticketBound||receiptBound;
 }else add('buyer_receipt','missing','No buyer judgment was recorded; silence is not acceptance.');
 test('delivery_record_consistency',()=>{
  if((b.delivery.resultHash===null)!==(b.delivery.contentType===null))throw new Error('Partial delivery metadata');
  if(b.observations.resultAvailable&&!b.delivery.resultHash)throw new Error('Missing result hash');
  if(b.delivery.resultHash){if(!b.quote)throw new Error('Missing quote');same(b.delivery.contentType,b.quote.contentType);}
 },'Recorded delivery metadata is consistent with the quote; availability is an unsigned server observation.');
 add('ticket_id_binding',ticketBound?'verified':'missing',ticketBound?'A verified quote acceptance or receipt includes this ticket ID.':'The grant predates ticket allocation; the ticket ID remains a server association.');
 add('grant_ticket_binding',grantBound?'verified':'missing',grantBound?'Verified quote acceptance binds this ticket ID to the exact verified grant message and challenge.':'No verified acceptance binds this ticket to its grant. Historical acceptance/receipt signatures on the ticket ID alone do not establish that relationship.');
 const payment=b.observations.payment;
 if(payment)test('payment_record_consistency',()=>{
  if(!b.quote)throw new Error('Missing quote');same(payment.payer.toLowerCase(),t.buyer.toLowerCase());same(payment.recipient.toLowerCase(),b.quote.payTo.toLowerCase());same(payment.amountAtomic,b.quote.amountAtomic);if(payment.settlementRecorded&&!payment.transactionHash)throw new Error('Missing transaction');
 },'Unsigned payment record matches the recorded quote. Settlement has NOT been verified on-chain.');
 else add('payment_record_consistency','missing','No payment record is available.');
 for(const [code,bytes,hash] of [['input_bytes',expected.inputBytes,t.inputHash],['result_bytes',expected.resultBytes,b.delivery.resultHash]] as const){
  if(bytes===undefined)add(code,'missing','Bytes were not supplied for offline hash comparison.');
  else test(code,()=>{same(evidenceHash(bytes),hash);},'Supplied bytes match the recorded hash; this does not assess correctness.');
 }
 return finish();
}
