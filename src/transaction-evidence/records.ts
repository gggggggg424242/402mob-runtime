import {evidenceOfferTermsSchema} from './offer-schema.js';
import {hashTypedData,verifyTypedData,verifyMessage,type Address,type Hex} from 'viem';
import {evidenceCanonical,evidenceHash,type EvidenceCheck,type EvidenceVerification} from './core.js';
import {recordContentSchema,recordEvidenceSchema,protectedTermsSchema,complaintStatementSchema,type RecordContent,type RecordEvidence,type RecordExpectation} from './records-schema.js';
import {protectedEvidencePolicies} from './protected-specifications.js';
import {domain,termsTypes,actionTypes} from './protected-format.js';
export * from './records-schema.js';
export const MAX_RECORD_BYTES=1024*1024;
export function parseRecordEvidence(value:unknown):RecordEvidence {
 if(Buffer.byteLength(JSON.stringify(value)??'')>MAX_RECORD_BYTES)throw new Error('Evidence exceeds size limit');
 return recordEvidenceSchema.parse(value);
}
export function makeRecordEvidence(value:RecordContent):RecordEvidence {
 const content=recordContentSchema.parse(value);
 return parseRecordEvidence({...content,bundleHash:evidenceHash(evidenceCanonical(content))});
}
const same=(a:unknown,b:unknown)=>{if(a!==b)throw new Error('Binding mismatch');};
const address=(a:string,b:string)=>same(a.toLowerCase(),b.toLowerCase());
const line=(message:string,label:string)=>{const lines=message.split('\n').filter(l=>l.startsWith(label+': '));if(lines.length!==1)throw new Error('Ambiguous field');return lines[0]!.slice(label.length+2);};
const exact=(m:string,heading:string,labels:string[],consent:string)=>same(m,[heading,...labels.map(l=>l+': '+line(m,l)),consent].join('\n'));
function date(value:string){if(!Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value)throw new Error('Invalid date');}
export function protectedEvidenceTypedTerms(contract:string,terms:ReturnType<typeof protectedTermsSchema.parse>){
 const numeric=['amount','deliveryDeadline','evaluationPeriod','correctionPeriod','resolutionDeadline','reviewPeriod','appealPeriod'];
 const message=Object.fromEntries(Object.entries(terms).map(([k,v])=>[k,numeric.includes(k)?BigInt(v):v]));
 return {domain:domain(contract as Address),types:termsTypes,primaryType:'Terms' as const,message:message as unknown as Parameters<typeof hashTypedData<typeof termsTypes,'Terms'>>[0]['message']};
}
/** Explicit records only. No fetch, payment execution, remedy inference, or task quality assessment. */
export async function verifyRecordEvidence(value:unknown,expected:RecordExpectation):Promise<EvidenceVerification>{
 const checks:EvidenceCheck[]=[];
 const add=(code:string,status:EvidenceCheck['status'],detail:string)=>checks.push({code,status,detail});
 const finish=():EvidenceVerification=>({protocol:'402mob.transaction-evidence-report.v1',outcome:checks.some(c=>c.status==='invalid')?'invalid':checks.some(c=>c.status==='missing')?'incomplete':'checked',checks,chainVerification:'not_performed',qualityAssessment:'not_performed',snapshotAuthenticity:'not_proven'});
 const test=async(code:string,fn:()=>unknown|Promise<unknown>,detail:string)=>{try{await fn();add(code,'verified',detail);}catch{add(code,'invalid','Signature, message format, hash or record binding does not match.');}};
 let b:RecordEvidence;try{b=parseRecordEvidence(value);}catch{add('schema','invalid','Malformed or oversized evidence.');return finish();}
 const {bundleHash,...content}=b;
 await test('bundle_integrity',()=>{same(evidenceHash(evidenceCanonical(content)),bundleHash);if(expected.bundleHash!==undefined)same(bundleHash,expected.bundleHash);},'Snapshot hash matches. This is not provenance.');
 await test('expected_context',()=>{same(new URL(expected.origin).origin,expected.origin);same(b.origin,expected.origin);same(b.kind,expected.kind);if(b.kind==='operation'){if(expected.contract!==undefined)throw new Error('Contract expectation is not applicable');}else if(expected.offerTermsHash!==undefined||expected.artifactProof!==undefined)throw new Error('Offer expectations are not applicable');same('operationId' in b.subject?b.subject.operationId:b.subject.jobId,expected.id);address(b.subject.buyer,expected.buyer);address(b.subject.seller,expected.seller);if(b.kind!=='operation'){if(!expected.contract)throw new Error('Pin contract');address(b.subject.contract,expected.contract);}},'Matches independently supplied source, ID and parties. Labels alone are unsigned.');
 if(checks.some(c=>c.status==='invalid'))return finish();
 if(b.kind==='operation'){
  const op=b;
  const preparedRoute=/^\/v1\/merchants\/([a-f0-9-]{36})\/offers\/([a-f0-9-]{36})\/checkout(?:\/transfer)?$/.exec(op.subject.route);
  await test('offer_presence',()=>{if(Boolean(preparedRoute)!==Boolean(op.offer))throw new Error('Offer route requires evidence');if(expected.offerTermsHash!==undefined){if(!op.offer?.terms)throw new Error('Pinned terms missing');same(op.offer.terms.hash,expected.offerTermsHash);}if(expected.artifactProof!==undefined&&!op.offer?.terms)throw new Error('Artifact expectation without terms');},'Prepared routes retain their offer identity, and caller-pinned terms cannot be omitted.');
  if(op.offer){
   await test('offer_route',()=>same(op.subject.route,`/v1/merchants/${op.offer!.merchantId}/offers/${op.offer!.offerId}/checkout`+(op.subject.route.endsWith('/transfer')?'/transfer':'')),'Offer IDs match the recorded purchase route.');
   if(op.offer.terms)await test('offer_terms',()=>{
    const t=evidenceOfferTermsSchema.parse(JSON.parse(op.offer!.terms!.document));same(evidenceCanonical(t),op.offer!.terms!.document);same(evidenceHash(op.offer!.terms!.document),op.offer!.terms!.hash);if(expected.offerTermsHash!==undefined)same(op.offer!.terms!.hash,expected.offerTermsHash);same(t.schema,'402mob.offer-terms.v1');same(t.merchantId,op.offer!.merchantId);same(t.offerId,op.offer!.offerId);address(t.payee,op.subject.seller);same(t.amountAtomic,op.subject.amountAtomic);same(t.network,op.network);address(t.asset,op.asset);if(op.delivery.contentType!==null)same(op.delivery.contentType,t.contentType==='text/plain'?'text/plain; charset=utf-8':'application/json');
   },'Immutable terms hash and purchase labels match. Terms are server-retained seller claims, not a seller signature or buyer license consent.');
   else add('offer_terms','missing','This offer has no retained immutable decision terms.');
   if(op.offer.terms&&expected.artifactProof&&expected.resultBytes)await test('artifact_commitment',()=>{
    if(!/^[a-f0-9]{64}$/.test(expected.artifactProof!))throw new Error('Invalid proof');
    const t=JSON.parse(op.offer!.terms!.document),bytes=expected.resultBytes!;same(t.artifact.algorithm,'sha256-private-proof-v1');
    if(!Number.isSafeInteger(t.artifact.sizeUpperBound)||bytes.length>t.artifact.sizeUpperBound)throw new Error('Size bound');
    same(evidenceHash(Buffer.concat([Buffer.from('402mob.artifact-commitment.v1\n'),Buffer.from(expected.artifactProof!,'hex'),bytes])),t.artifact.commitment);
   },'Supplied private artifact proof and result bytes match the retained offer commitment. Terms provenance still requires an independently saved terms or bundle hash.');
   else add('artifact_commitment','missing','Supply retained result bytes and the private artifact proof from the paid response; this export does not disclose the private verifier before payment.');
  }else add('offer_terms','not_applicable','Operation is not a prepared-offer purchase.');
  await test('delivery_metadata',()=>{same(op.delivery.resultHash===null,op.delivery.contentType===null);},'Result hash and content type are jointly present or missing.');
  const seen=new Set<string>();
  for(const [i,r] of op.delivery.receipts.entries())await test(`receipt_${i}`,async()=>{
   const m=r.message;exact(m,'402Mob delivery receipt authorization',['Origin','Operation','Wallet','Result SHA-256','Action','Nonce','Expires'],"This signature records the payer wallet's delivery acknowledgment. It does not authorize a payment or certify work quality.");
   same(line(m,'Origin'),op.origin);same(line(m,'Operation'),op.subject.operationId);address(line(m,'Wallet'),op.subject.buyer);same(line(m,'Result SHA-256'),op.delivery.resultHash);if(!['delivery:accepted','delivery:disputed'].includes(line(m,'Action')))throw new Error('Not a receipt');
   const nonce=line(m,'Nonce');if(!/^[a-f0-9]{64}$/.test(nonce)||seen.has(nonce))throw new Error('Duplicate receipt');seen.add(nonce);date(line(m,'Expires'));
   if(!await verifyMessage({address:op.subject.buyer as Address,message:m,signature:r.signature as Hex}))throw new Error('Signature');
  },'Buyer signed this delivery judgment for this operation and result. It is not a quality verdict.');
  if(!op.delivery.receipts.length)add('buyer_receipt','missing','No retained delivery judgment; silence is not acceptance.');
  let binding:string|undefined,closed=false;
  for(const [i,event] of op.complaint.events.entries())await test(`complaint_${i}`,async()=>{
   const m=event.message;exact(m,'402Mob delivery dispute authorization',['Origin','Operation','Statement','Binding','Nonce','Expires'],'This signature authorizes only this statement or private read. It does not authorize payment, refund or adjudication. Response targets: seller 48 hours after opening; buyer 7 days after first response. Silence is not acceptance.');
   same(line(m,'Origin'),op.origin);same(line(m,'Operation'),op.subject.operationId);date(line(m,'Expires'));
   const nonce=line(m,'Nonce');if(!/^[a-f0-9]{64}$/.test(nonce)||seen.has(nonce))throw new Error('Duplicate statement');seen.add(nonce);
   const s=complaintStatementSchema.parse(JSON.parse(line(m,'Statement')));same(evidenceCanonical(s),line(m,'Statement'));same(evidenceCanonical(s.binding),line(m,'Binding'));same(s.expectedRevision,i);
   if(i===0?s.action!=='open':!['respond','close'].includes(s.action))throw new Error('Action sequence');if(s.action==='close'){if(closed||!['resolved','unresolved'].includes(s.outcome))throw new Error('Closure');closed=true;}
   address(s.wallet,s.action==='respond'?op.subject.seller:op.subject.buyer);
   const link=s.binding;const work=/^\/v1\/work-tickets\/([a-f0-9-]{36})\/checkout$/.exec(op.subject.route);same(link.workTicketId,work?.[1]??null);if(!work){same(link.quoteTermsHash,null);same(link.resultHashAtOpen,op.delivery.resultHash);}address(link.payer,op.subject.buyer);address(link.recipient,op.subject.seller);same(link.requestHash,op.subject.requestHash);same(link.amountAtomic,op.subject.amountAtomic);same(link.network,op.network);address(link.asset,op.asset);same(link.transaction,op.payment.transactionHash);
   if(binding!==undefined)same(line(m,'Binding'),binding);else binding=line(m,'Binding');
   if(!await verifyMessage({address:s.wallet as Address,message:m,signature:event.signature as Hex}))throw new Error('Signature');
  },'Participant signed an allegation, response or closure bound to this operation. Closure does not prove a refund or resolution.');
  await test('complaint_availability',()=>{if(op.complaint.availability==='retained'?op.complaint.events.length===0:op.complaint.events.length!==0)throw new Error('Availability contradiction');},'Availability label and retained records agree; history completeness is not authenticated.');
  if(op.complaint.availability==='expired')add('complaint_history','missing','Complaint retention expired. Absence does not establish no complaint.');
  await test('payment_observation',()=>{if(op.payment.settlementRecorded&&!op.payment.transactionHash)throw new Error('Missing transaction');},'Server-reported settlement only; chain confirmation requires a separate check.');
  if(expected.resultBytes)await test('result_bytes',()=>same(evidenceHash(expected.resultBytes!),op.delivery.resultHash),'Supplied bytes match the recorded response hash, not a quality assessment.');else add('result_bytes','missing','Result bytes were not supplied.');
  add('purchase_authorization','missing','Reusable payment authorizations are excluded; the bundle does not prove buyer intent, offer acceptance or a mandate.');
 }else{
  const job=b.snapshot.job;
  await test('protected_observation_consistency',()=>{
   const zero='0x'+'00'.repeat(32);
   same(job.attempt===0,job.resultHash===zero);
   if(job.state===1){same(job.attempt,0);same(job.buyerReceived,false);}
   if(job.state>=2&&job.state<=7&&job.attempt===0)throw new Error('Missing submission');
   if(job.state<7)same(job.outcome,0);
   else if(job.state===7){if(![1,2,3].includes(job.outcome))throw new Error('Payout outcome');}
   else {if(![4,5,6,7,8].includes(job.outcome))throw new Error('Refund outcome');same(job.attempt===0,job.outcome===5);}
   if(job.state<=4&&job.appealUsed)throw new Error('Appeal cannot return to execution');
   const appealRequired=job.state===5||job.state===6||[3,4,8].includes(job.outcome);
   same(job.appealUsed,appealRequired);
   if(job.appealUsed){if(job.reason<1||job.reason>4||job.evidenceHash===zero||job.appealUntil===0||job.fallbackUntil!==job.appealUntil+job.terms.appealPeriod)throw new Error('Appeal fields');}
   else {same(job.reason,0);same(job.evidenceHash,zero);same(job.appealUntil,0);same(job.fallbackUntil,0);}
  },'Reported v3 state, attempt, outcome and appeal metadata are internally consistent. This does not authenticate the observation or replay contract execution.');
  await test('protected_policy',()=>same(job.terms.verifierHash,protectedEvidencePolicies[b.kind]),'Verifier commitment matches the declared protected service kind; the policy is not executed by this verifier.');
  await test('protected_terms',()=>{address(job.terms.buyer,b.subject.buyer);address(job.terms.seller,b.subject.seller);same(hashTypedData(protectedEvidenceTypedTerms(b.subject.contract,job.terms)),b.subject.jobId);},'EIP-712 v3 terms derive this job ID. Without chain verification this does not prove funding.');
  const seen=new Set<number>();
  for(const c of b.candidates){
   await test(`candidate_${c.attempt}`,async()=>{
    if(seen.has(c.attempt))throw new Error('Duplicate attempt');seen.add(c.attempt);
    if(!await verifyTypedData({address:b.subject.seller as Address,domain:domain(b.subject.contract as Address),types:{Candidate:actionTypes.Candidate},primaryType:'Candidate',message:{jobId:b.subject.jobId as Hex,attempt:BigInt(c.attempt),resultHash:c.resultHash as Hex},signature:c.signature as Hex}))throw new Error('Signature');
    if(c.attempt===job.attempt)same(c.resultHash,job.resultHash);
   },'Seller signed this job-bound candidate commitment. A staged candidate is not proof of on-chain submission.');
   for(const [role,sig,signer] of [['appeal',c.replicaA,job.terms.appealVerifier],['fallback',c.replicaB,job.terms.fallbackVerifier]] as const){
    if(!sig){add(`replica_${c.attempt}_${role}`,'missing','No retained replica acknowledgment.');continue;}
    await test(`replica_${c.attempt}_${role}`,async()=>{if(!await verifyTypedData({address:signer as Address,domain:domain(b.subject.contract as Address),types:{Replica:actionTypes.Replica},primaryType:'Replica',message:{jobId:b.subject.jobId as Hex,attempt:BigInt(c.attempt),resultHash:c.resultHash as Hex,retainedUntil:BigInt(job.terms.resolutionDeadline+30*86400)},signature:sig as Hex}))throw new Error('Signature');},'Configured verifier signed a retention promise. It does not prove current availability or operator independence.');
   }
  }
  if(!b.candidates.length)add('candidates','missing','No candidate proof retained or submitted.');
  if(job.attempt>0&&!seen.has(job.attempt)){
   add(`candidate_${job.attempt}`,'missing','No retained seller candidate proof for the reported current attempt. Earlier or staged attempts do not establish this result.');
   for(const role of ['appeal','fallback'])add(`replica_${job.attempt}_${role}`,'missing','No retained replica acknowledgment for the reported current attempt.');
  }
  for(const name of b.unretainedProofs)add(name,'missing','Original proof is not retained by this adapter. Contract observations are not reconstructed signatures.');
  if(expected.resultBytes)await test('result_bytes',()=>same('0x'+evidenceHash(expected.resultBytes!),job.resultHash),'Supplied canonical result bytes match the reported commitment. No policy evaluation performed.');else add('result_bytes','missing','Result bytes were not supplied.');
 }
 return finish();
}
