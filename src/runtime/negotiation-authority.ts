import {randomBytes} from 'node:crypto';
import {verifyMessage, type Hex} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {z} from 'zod';
import {negotiationView} from '../negotiations.js';
import {BuyerIntents} from './intents.js';
import {negotiationClient} from './negotiation-identity.js';
import {RuntimeHttp} from './http.js';
import {address,canonical,date,digest,origin,requireThat,sha256,signature,uuid} from './common.js';
import type {BuyerRuntime} from './buyer.js';
import type {SellerRuntime} from './seller.js';
import type {RuntimeStore} from './store.js';

const TTL=120000;
const challengeClaims=z.object({protocol:z.literal('402mob.negotiation-challenge.v1'),id:uuid,serviceOrigin:z.string().url(),negotiationId:uuid,revision:z.number().int().positive(),requestHash:digest,buyerMerchantId:uuid,issuerWallet:address,sellerMerchantId:uuid,sellerWallet:address,nonce:digest,createdAt:date,expiresAt:date,action:z.literal('negotiate_existing_inquiry')}).strict();
export const authorityChallenge=challengeClaims.extend({signature}).strict();
const proofClaims=z.object({protocol:z.literal('402mob.negotiation-authority.v1'),id:uuid,challenge:authorityChallenge,issuedAt:date,expiresAt:date,paymentAuthorized:z.literal(false)}).strict();
export const authorityProof=proofClaims.extend({signature}).strict();
export const authorityStatus=z.object({protocol:z.literal('402mob.negotiation-authority-status.v1'),proofHash:digest,issuerWallet:address,state:z.enum(['active','revoked','expired','unavailable']),observedAt:date,expiresAt:date,paymentAuthorized:z.literal(false)}).strict();
export const authorityVerification=z.object({protocol:z.literal('402mob.negotiation-verification.v1'),negotiationId:uuid,challengeId:uuid,proofId:uuid,proofHash:digest,issuerConfigHash:digest,revision:z.number().int().positive(),verifiedAt:date,expiresAt:date,authority:z.literal('negotiate_existing_inquiry'),paymentAuthorized:z.literal(false)}).strict();
export const createAuthorityChallenge=z.object({id:uuid,requestId:uuid}).strict();
export const issueAuthorityInput=z.object({intentId:uuid,requestId:uuid,challenge:authorityChallenge}).strict();
export const verifyAuthorityInput=z.object({proof:authorityProof}).strict();
export const authorityId=z.object({id:uuid}).strict();
export const authorityRecord=z.object({negotiationId:uuid,challenge:authorityChallenge.nullable(),verification:authorityVerification.nullable(),currentAuthority:z.literal('not_checked'),paymentAuthorized:z.literal(false)}).strict();
export const issuerPeer=z.object({wallet:address,gateway:z.string(),enabled:z.boolean().default(true)}).strict();
const detail=negotiationView.extend({events:z.array(z.object({kind:z.string(),actorMerchantId:uuid,revision:z.number(),message:z.string().optional()}).passthrough()).max(100)});
const merchant=z.object({id:uuid,payoutAddress:address}).passthrough();
type Challenge=z.infer<typeof authorityChallenge>;
type Detail=z.infer<typeof detail>;
const challengeMessage=(c:z.infer<typeof challengeClaims>)=>'402Mob negotiation challenge v1\n'+canonical(c);
const proofMessage=(p:z.infer<typeof proofClaims>)=>'402Mob negotiation authority v1\n'+canonical(p);
const claims=<T extends {signature:string}>(v:T)=>{const {signature:_,...body}=v;return body;};
const sameWallet=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
function window(c:Challenge,now:number){requireThat(Date.parse(c.createdAt)<=now+5000&&Date.parse(c.expiresAt)>now&&Date.parse(c.expiresAt)-Date.parse(c.createdAt)>0&&Date.parse(c.expiresAt)-Date.parse(c.createdAt)<=TTL,'authority_expired');}
function binding(n:Detail){return sha256(canonical({id:n.id,buyer:n.buyerMerchantId,seller:n.sellerMerchantId,capability:n.capability,subject:n.subject,revision:n.revision,events:n.events,termsHash:n.termsHash}));}
function current(n:Detail,c:Challenge,now:number){requireThat(n.id===c.negotiationId&&n.buyerMerchantId===c.buyerMerchantId&&n.sellerMerchantId===c.sellerMerchantId&&n.state==='open'&&!n.communicationBlocked&&Date.parse(n.expiresAt)>now&&n.revision===c.revision&&binding(n)===c.requestHash,'authority_negotiation_changed');}
function latest(s:RuntimeStore,id:string){return s.db.prepare('SELECT * FROM runtime_authority_challenges WHERE negotiation_id=? ORDER BY rowid DESC LIMIT 1').get(id);}
export function readSellerAuthority(s:SellerRuntime,input:unknown){const {id}=authorityId.parse(input),row=latest(s.store,id);return authorityRecord.parse({negotiationId:id,challenge:row?JSON.parse(String(row.body)):null,verification:row?.receipt?JSON.parse(String(row.receipt)):null,currentAuthority:'not_checked',paymentAuthorized:false});}

/** Owner-only local configuration. No model-controlled callback URL is accepted. */
export function configureAuthorityIssuer(store:RuntimeStore,input:unknown){
 requireThat(store.kind==='seller','wrong_runtime_kind');const p=issuerPeer.parse(input),gateway=origin(p.gateway);
 store.put('authority-issuer:'+p.wallet.toLowerCase(),{...p,wallet:p.wallet.toLowerCase(),gateway});return {...p,gateway};
}
export async function createSellerAuthorityChallenge(s:SellerRuntime,input:unknown){
 const i=createAuthorityChallenge.parse(input),saved=s.store.db.prepare('SELECT body,negotiation_id FROM runtime_authority_challenges WHERE id=?').get(i.requestId);
 if(saved){requireThat(saved.negotiation_id===i.id,'authority_request_conflict');return authorityChallenge.parse(JSON.parse(String(saved.body)));}
 const n=await s.http.json('/v1/agent/negotiations/'+i.id,detail);
 requireThat(n.id===i.id&&n.sellerMerchantId===s.config.merchantId&&n.state==='open'&&!n.communicationBlocked,'authority_negotiation_changed');
 const buyer=(await s.http.json('/v1/merchants/'+n.buyerMerchantId+'?includeOffers=false',z.object({merchant}))).merchant;
 requireThat(buyer.id===n.buyerMerchantId,'authority_identity_mismatch');
 const configured=s.store.get('authority-issuer:'+buyer.payoutAddress.toLowerCase());requireThat(configured,'authority_issuer_untrusted');const peer=issuerPeer.parse(configured);requireThat(peer.enabled,'authority_issuer_untrusted');
 const now=s.clock(),expires=Math.min(now+TTL,Date.parse(n.expiresAt));requireThat(expires>now,'authority_expired');
 const body=challengeClaims.parse({protocol:'402mob.negotiation-challenge.v1',id:i.requestId,serviceOrigin:origin(s.config.origin),negotiationId:n.id,revision:n.revision,requestHash:binding(n),buyerMerchantId:n.buyerMerchantId,issuerWallet:buyer.payoutAddress,sellerMerchantId:s.config.merchantId,sellerWallet:s.address,nonce:randomBytes(32).toString('hex'),createdAt:new Date(now).toISOString(),expiresAt:new Date(expires).toISOString(),action:'negotiate_existing_inquiry'});
 const signed=authorityChallenge.parse({...body,signature:await privateKeyToAccount(s.config.privateKey as Hex).signMessage({message:challengeMessage(body)})});
 return s.store.transaction(()=>{
  const race=s.store.db.prepare('SELECT body,negotiation_id FROM runtime_authority_challenges WHERE id=?').get(i.requestId);
  if(race){requireThat(race.negotiation_id===i.id,'authority_request_conflict');return authorityChallenge.parse(JSON.parse(String(race.body)));}
  window(signed,s.clock());requireThat(Number(s.store.db.prepare('SELECT count(*) n FROM runtime_authority_challenges').get()!.n)<10000,'authority_capacity');
  s.store.db.prepare('INSERT INTO runtime_authority_challenges(id,negotiation_id,body) VALUES(?,?,?)').run(i.requestId,i.id,canonical(signed));return signed;
 });
}
function ownedIntent(b:BuyerRuntime,owner:string,intentId:string,c:Challenge){
 const v=new BuyerIntents(b,owner).negotiationAuthorityBinding(intentId);
 requireThat(v.dispatch?.recipients.some(r=>r.negotiationId===c.negotiationId&&r.merchantId===c.sellerMerchantId)&&!v.task&&(!v.input.deadline||Date.parse(v.input.deadline)>b.wallet.clock()),'authority_intent_mismatch');
 const p=b.wallet.assertActive(owner);
 requireThat((!p.merchantId||p.merchantId===c.sellerMerchantId)&&(!p.payee||sameWallet(p.payee,c.sellerWallet))&&(!p.capability||p.capability===v.dispatch?.capability),'authority_outside_delegation');
 return v;
}
export async function issueBuyerAuthority(b:BuyerRuntime,owner:string,input:unknown){
 const i=issueAuthorityInput.parse(input),w=b.wallet,c=i.challenge,inputHash=sha256(canonical(i));w.policy(owner);
 const saved=w.store.db.prepare('SELECT * FROM runtime_authority_proofs WHERE id=?').get(i.requestId);
 if(saved){requireThat(saved.owner===owner&&saved.input_hash===inputHash,'authority_request_conflict');return authorityProof.parse(JSON.parse(String(saved.body)));}
 w.assertAuthorityIntegrity();window(c,w.clock());ownedIntent(b,owner,i.intentId,c);
 requireThat(c.serviceOrigin===w.origin&&sameWallet(c.issuerWallet,w.address),'authority_identity_mismatch');
 const {http,merchantId}=await negotiationClient(w,owner,b.http.fetcher);
 requireThat(merchantId===c.buyerMerchantId,'authority_identity_mismatch');
 const seller=(await http.json('/v1/merchants/'+c.sellerMerchantId+'?includeOffers=false',z.object({merchant}))).merchant;
 requireThat(seller.id===c.sellerMerchantId&&sameWallet(seller.payoutAddress,c.sellerWallet),'authority_identity_mismatch');
 requireThat(await verifyMessage({address:c.sellerWallet as Hex,message:challengeMessage(claims(c)),signature:c.signature as Hex}),'authority_signature_invalid');
 const n=await http.json('/v1/agent/negotiations/'+c.negotiationId,detail);current(n,c,w.clock());
 const intent=ownedIntent(b,owner,i.intentId,c),issuedAt=new Date(w.clock()).toISOString();
 const p=proofClaims.parse({protocol:'402mob.negotiation-authority.v1',id:i.requestId,challenge:c,issuedAt,expiresAt:c.expiresAt,paymentAuthorized:false});
 const proof=authorityProof.parse({...p,signature:await w.signMessage(proofMessage(p))});
 return w.commitAuthorityChange(()=>{
  window(c,w.clock());const fresh=ownedIntent(b,owner,i.intentId,c);requireThat(fresh.revision===intent.revision,'intent_revision_conflict');
  const race=w.store.db.prepare('SELECT * FROM runtime_authority_proofs WHERE id=?').get(i.requestId);
  if(race){requireThat(race.owner===owner&&race.input_hash===inputHash,'authority_request_conflict');return authorityProof.parse(JSON.parse(String(race.body)));}
  requireThat(!w.store.db.prepare('SELECT 1 FROM runtime_authority_proofs WHERE challenge_id=?').get(c.id),'authority_challenge_already_issued');
  requireThat(Number(w.store.db.prepare('SELECT count(*) n FROM runtime_authority_proofs').get()!.n)<10000,'authority_capacity');
  requireThat(Number(w.store.db.prepare('SELECT count(*) n FROM runtime_authority_proofs WHERE owner=?').get(owner)!.n)<1000,'authority_capacity');
  w.store.db.prepare('INSERT INTO runtime_authority_proofs(id,owner,intent_id,challenge_id,input_hash,body) VALUES(?,?,?,?,?,?)').run(i.requestId,owner,i.intentId,c.id,inputHash,canonical(proof));return proof;
 });
}
/** The complete proof is a capability to read only its own liveness, never wallet or inquiry data. */
export function checkAuthorityStatus(b:BuyerRuntime,value:unknown){
 const {proof:p}=verifyAuthorityInput.parse(value),w=b.wallet,now=w.clock();w.assertAuthorityIntegrity();
 const row=w.store.db.prepare('SELECT * FROM runtime_authority_proofs WHERE id=? AND body=?').get(p.id,canonical(p));
 let state:z.infer<typeof authorityStatus>['state']='unavailable';
 if(row&&sameWallet(p.challenge.issuerWallet,w.address)){
  const grant=w.policy(String(row.owner));
  if(row.revoked||grant.revoked)state='revoked';else if(Date.parse(p.expiresAt)<=now||(grant.policy.expiresAt&&Date.parse(grant.policy.expiresAt)<=now))state='expired';else {
   try {ownedIntent(b,String(row.owner),String(row.intent_id),p.challenge);state='active';}catch{state='unavailable';}
  }
 }
 return authorityStatus.parse({protocol:'402mob.negotiation-authority-status.v1',proofHash:sha256(canonical(p)),issuerWallet:row?w.address:p.challenge.issuerWallet,state,observedAt:new Date(now).toISOString(),expiresAt:p.expiresAt,paymentAuthorized:false});
}
export function ownedAuthorityStatus(b:BuyerRuntime,owner:string,input:unknown){
 const {id}=authorityId.parse(input);b.wallet.policy(owner);const row=b.wallet.store.db.prepare('SELECT body FROM runtime_authority_proofs WHERE id=? AND owner=?').get(id,owner);requireThat(row,'authority_not_found');return checkAuthorityStatus(b,{proof:JSON.parse(String(row.body))});
}
export function revokeBuyerAuthority(b:BuyerRuntime,owner:string,input:unknown){
 const {id}=authorityId.parse(input);b.wallet.policy(owner);
 b.wallet.commitAuthorityChange(()=>{requireThat(b.wallet.store.db.prepare('SELECT 1 FROM runtime_authority_proofs WHERE id=? AND owner=?').get(id,owner),'authority_not_found');b.wallet.store.db.prepare('UPDATE runtime_authority_proofs SET revoked=1 WHERE id=? AND owner=?').run(id,owner);});
 return ownedAuthorityStatus(b,owner,{id});
}
export async function verifySellerAuthority(s:SellerRuntime,input:unknown){
 const {proof:p}=verifyAuthorityInput.parse(input),c=p.challenge;window(c,s.clock());
 requireThat(c.serviceOrigin===origin(s.config.origin)&&c.sellerMerchantId===s.config.merchantId&&sameWallet(c.sellerWallet,s.address)&&p.expiresAt===c.expiresAt&&Date.parse(p.issuedAt)>=Date.parse(c.createdAt)-5000&&Date.parse(p.issuedAt)<=s.clock()+5000&&Date.parse(p.issuedAt)<Date.parse(p.expiresAt),'authority_identity_mismatch');
 const row=latest(s.store,c.negotiationId);requireThat(row?.id===c.id&&row.body===canonical(c),'authority_challenge_mismatch');
 requireThat(!row.proof||row.proof===canonical(p),'authority_replay_conflict');
 requireThat(await verifyMessage({address:c.issuerWallet as Hex,message:proofMessage(claims(p)),signature:p.signature as Hex}),'authority_signature_invalid');
 const configured=s.store.get('authority-issuer:'+c.issuerWallet.toLowerCase());requireThat(configured,'authority_issuer_untrusted');const peer=issuerPeer.parse(configured);requireThat(peer.enabled&&sameWallet(peer.wallet,c.issuerWallet),'authority_issuer_untrusted');
 const n=await s.http.json('/v1/agent/negotiations/'+c.negotiationId,detail);current(n,c,s.clock());
 const buyer=(await s.http.json('/v1/merchants/'+c.buyerMerchantId+'?includeOffers=false',z.object({merchant}))).merchant;requireThat(buyer.id===c.buyerMerchantId&&sameWallet(buyer.payoutAddress,c.issuerWallet),'authority_identity_mismatch');
 const status=await new RuntimeHttp(origin(peer.gateway),s.http.fetcher).json('/v1/negotiation-authority/status',authorityStatus,{proof:p});
 requireThat(status.state==='active'&&sameWallet(status.issuerWallet,c.issuerWallet)&&status.proofHash===sha256(canonical(p))&&status.expiresAt===p.expiresAt&&Math.abs(s.clock()-Date.parse(status.observedAt))<=5000,'authority_not_active');
 return s.store.transaction(()=>{
  window(c,s.clock());const currentPeer=issuerPeer.parse(s.store.get('authority-issuer:'+c.issuerWallet.toLowerCase()));requireThat(currentPeer.enabled&&canonical(currentPeer)===canonical(peer),'authority_issuer_untrusted');
  const currentRow=latest(s.store,c.negotiationId);requireThat(currentRow?.id===c.id&&currentRow.body===canonical(c)&&(!currentRow.proof||currentRow.proof===canonical(p)),'authority_challenge_mismatch');
  const receipt=authorityVerification.parse({protocol:'402mob.negotiation-verification.v1',negotiationId:c.negotiationId,challengeId:c.id,proofId:p.id,proofHash:sha256(canonical(p)),issuerConfigHash:sha256(canonical(peer)),revision:c.revision,verifiedAt:new Date(s.clock()).toISOString(),expiresAt:p.expiresAt,authority:'negotiate_existing_inquiry',paymentAuthorized:false});
  s.store.db.prepare('UPDATE runtime_authority_challenges SET proof=?,receipt=? WHERE id=?').run(canonical(p),canonical(receipt),c.id);return receipt;
 });
}
/** Only explicitly challenged conversations are gated; a failed check never falls back. */
export async function requireSellerAuthority(s:SellerRuntime,id:string,revision:number){
 const row=latest(s.store,id);if(!row)return;
 requireThat(row.proof,'authority_proof_required');const r=await verifySellerAuthority(s,{proof:JSON.parse(String(row.proof))});requireThat(r.revision===revision,'authority_negotiation_changed');return r;
}
/** Recheck local gate state in the same transaction that admits a new seller response. */
export function assertSellerAuthorityAtCommit(s:SellerRuntime,id:string,revision:number,receipt:z.infer<typeof authorityVerification>|undefined){
 const row=latest(s.store,id);if(!row)return;
 requireThat(receipt&&receipt.challengeId===row.id&&receipt.revision===revision&&row.proof,'authority_proof_required');
 const p=authorityProof.parse(JSON.parse(String(row.proof)));window(p.challenge,s.clock());
 const peer=issuerPeer.parse(s.store.get('authority-issuer:'+p.challenge.issuerWallet.toLowerCase()));
 requireThat(peer.enabled&&sha256(canonical(peer))===receipt.issuerConfigHash,'authority_issuer_untrusted');
 requireThat(sha256(canonical(p))===receipt.proofHash&&Math.abs(s.clock()-Date.parse(receipt.verifiedAt))<=5000,'authority_not_active');
}
