import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { canonical, sha256 } from "./crypto.js";
import { HttpError } from "./errors.js";
import { NETWORK, USDC } from "./payments.js";
import type { Store, MerchantOffer } from "./store.js";

export interface BuyerRequest {
  id:string; buyer:string; title:string; description:string; maxAmount:string;
  contentType:MerchantOffer["contentType"]; state:"open"|"selected"|"expired";
  createdAt:string; expiresAt:string; selectedProposalId:string|null;
}
export interface BuyerProposal {
  id:string; requestId:string; merchantId:string; offerId:string; note:string;
  title:string; version:string; amountAtomic:string; contentType:MerchantOffer["contentType"];
  payoutAddress:string; termsHash:string; createdAt:string;
}
interface RequestRecord extends BuyerRequest {
  requestKey:string; requestHash:string; challengeId:string; grantMessage:string;
  selectionChallengeId:string|null; selectionSignature:string|null;
}

/** Public demand and explicit offer selection. Checkout stays in the prepared-offer protocol. */
export class BuyerRequests {
  constructor(private db:DatabaseSync,private store:Store) {
    db.exec(`CREATE TABLE IF NOT EXISTS buyer_requests (
      id TEXT PRIMARY KEY,buyer TEXT NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,
      max_amount TEXT NOT NULL,content_type TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('open','selected','expired')),
      request_key TEXT NOT NULL,request_hash TEXT NOT NULL,challenge_id TEXT NOT NULL UNIQUE,grant_message TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,selected_proposal_id TEXT,
      selection_challenge_id TEXT UNIQUE,selection_signature TEXT,UNIQUE(buyer,request_key)
    );
    CREATE INDEX IF NOT EXISTS buyer_requests_feed ON buyer_requests(state,created_at,id);
    CREATE TABLE IF NOT EXISTS buyer_request_proposals (
      id TEXT PRIMARY KEY,request_id TEXT NOT NULL REFERENCES buyer_requests(id),
      merchant_id TEXT NOT NULL REFERENCES merchant_profiles(id),offer_id TEXT NOT NULL REFERENCES merchant_offers(id),
      note TEXT NOT NULL,snapshot TEXT NOT NULL,terms_hash TEXT NOT NULL,created_at INTEGER NOT NULL,
      UNIQUE(request_id,merchant_id)
    );`);
  }
  private atomic<T>(fn:()=>T):T {
    this.db.exec("BEGIN IMMEDIATE");
    try {const result=fn();this.db.exec("COMMIT");return result;}
    catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  get(id:string):RequestRecord|undefined {
    const row=this.db.prepare("SELECT * FROM buyer_requests WHERE id=?").get(id) as Record<string,unknown>|undefined;
    if(!row)return;
    return {id:String(row.id),buyer:String(row.buyer),title:String(row.title),description:String(row.description),maxAmount:String(row.max_amount),contentType:row.content_type as BuyerRequest["contentType"],
      state:row.state==="open"&&Number(row.expires_at)<=Date.now()?"expired":row.state as BuyerRequest["state"],
      createdAt:new Date(Number(row.created_at)).toISOString(),expiresAt:new Date(Number(row.expires_at)).toISOString(),
      selectedProposalId:row.selected_proposal_id===null?null:String(row.selected_proposal_id),requestKey:String(row.request_key),requestHash:String(row.request_hash),challengeId:String(row.challenge_id),grantMessage:String(row.grant_message),
      selectionChallengeId:row.selection_challenge_id===null?null:String(row.selection_challenge_id),selectionSignature:row.selection_signature===null?null:String(row.selection_signature)};
  }
  byRequest(buyer:string,key:string):RequestRecord|undefined {
    const row=this.db.prepare("SELECT id FROM buyer_requests WHERE buyer=? AND request_key=?").get(buyer.toLowerCase(),key) as {id:string}|undefined;
    return row?this.get(row.id):undefined;
  }
  list(q:string,limit:number,offset:number):BuyerRequest[] {
    return (this.db.prepare(`SELECT id FROM buyer_requests WHERE state='open' AND expires_at>?
      AND (?='' OR instr(unicode_lower(title||' '||description),unicode_lower(?))>0)
      ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(Date.now(),q,q,limit,offset) as {id:string}[]).map(row=>this.get(row.id)!);
  }
  create(input:{buyer:string;title:string;description:string;maxAmount:string;contentType:BuyerRequest["contentType"];requestKey:string;requestHash:string;challengeId:string;message:string;expiresAt:number}):{request:BuyerRequest;created:boolean} {
    return this.atomic(()=>{
      const existing=this.byRequest(input.buyer,input.requestKey);
      if(existing){
        if(existing.requestHash!==input.requestHash||existing.challengeId!==input.challengeId)throw new HttpError(409,"buyer_request_conflict","Reuse the original request, challenge and idempotency key.");
        return {request:existing,created:false};
      }
      const now=Date.now(),challenge=this.store.getChallenge(input.challengeId);
      if(!challenge||challenge.payer!==input.buyer||challenge.operation_id!==input.buyer||challenge.action!==`buyer_request_create:${input.requestHash}`||challenge.message!==input.message||challenge.expires_at<=now||input.expiresAt<=now)
        throw new HttpError(401,"invalid_buyer_request_challenge","Request and sign a fresh challenge for these exact public terms.");
      const count=this.db.prepare("SELECT COUNT(*) AS n FROM buyer_requests WHERE state='open' AND expires_at>?").get(now) as {n:number};
      const own=this.db.prepare("SELECT COUNT(*) AS n FROM buyer_requests WHERE buyer=? AND state='open' AND expires_at>?").get(input.buyer,now) as {n:number};
      if(count.n>=10000||own.n>=3)throw new HttpError(429,"buyer_request_capacity","At most three open requests per wallet and 10000 overall are allowed. Wait for an existing request to expire or select an offer.");
      if(!this.store.consumeChallenge(input.challengeId))throw new HttpError(401,"invalid_buyer_request_challenge","The request challenge expired.");
      const id=randomUUID();
      this.db.prepare("INSERT INTO buyer_requests(id,buyer,title,description,max_amount,content_type,state,request_key,request_hash,challenge_id,grant_message,created_at,expires_at) VALUES(?,?,?,?,?,?,'open',?,?,?,?,?,?)")
        .run(id,input.buyer,input.title,input.description,input.maxAmount,input.contentType,input.requestKey,input.requestHash,input.challengeId,input.message,now,input.expiresAt);
      return {request:this.get(id)!,created:true};
    });
  }
  proposals(id:string):BuyerProposal[] {
    return (this.db.prepare("SELECT id,request_id,merchant_id,offer_id,note,snapshot,terms_hash,created_at FROM buyer_request_proposals WHERE request_id=? ORDER BY created_at,id").all(id) as Array<{id:string;request_id:string;merchant_id:string;offer_id:string;note:string;snapshot:string;terms_hash:string;created_at:number}>).map(row=>({
      ...JSON.parse(row.snapshot),id:row.id,requestId:row.request_id,merchantId:row.merchant_id,offerId:row.offer_id,note:row.note,termsHash:row.terms_hash,createdAt:new Date(row.created_at).toISOString(),
    }));
  }
  propose(agentId:string,id:string,offerId:string,note:string):{proposal:BuyerProposal;created:boolean} {
    return this.atomic(()=>{
      const merchant=this.store.merchantForAgent(agentId);
      if(!merchant||!this.store.merchantIsActive(merchant.id))throw new HttpError(403,"merchant_unavailable","An active merchant is required.");
      const request=this.get(id);if(!request)throw new HttpError(404,"buyer_request_not_found","Buyer request not found.");
      const prior=this.proposals(id).find(p=>p.merchantId===merchant.id);
      if(prior){if(prior.offerId===offerId&&prior.note===note)return {proposal:prior,created:false};throw new HttpError(409,"buyer_proposal_conflict","Each merchant can submit one immutable proposal per request.");}
      if(request.state!=="open")throw new HttpError(409,"buyer_request_closed","This request is no longer open.");
      if(this.proposals(id).length>=20)throw new HttpError(429,"buyer_proposal_capacity","This request already has twenty proposals.");
      const checkout=this.store.offerForCheckout(merchant.id,offerId);
      if(!checkout?.offer.active)throw new HttpError(404,"offer_not_found","Propose an active prepared offer owned by this merchant.");
      if(BigInt(checkout.offer.amount)>BigInt(request.maxAmount))throw new HttpError(400,"buyer_proposal_over_budget","The prepared offer exceeds the buyer's maximum price.");
      if(checkout.offer.contentType!==request.contentType)throw new HttpError(400,"buyer_proposal_type_mismatch","The prepared offer must match the requested content type.");
      const proposalId=randomUUID(),createdAt=Date.now(),snapshot={title:checkout.offer.title,version:checkout.offer.version,amountAtomic:checkout.offer.amount,contentType:checkout.offer.contentType,payoutAddress:merchant.payoutAddress};
      const termsHash=sha256(canonical({requestId:id,proposalId,merchantId:merchant.id,offerId,note,...snapshot}));
      this.db.prepare("INSERT INTO buyer_request_proposals VALUES(?,?,?,?,?,?,?,?)").run(proposalId,id,merchant.id,offerId,note,JSON.stringify(snapshot),termsHash,createdAt);
      return {proposal:this.proposals(id).find(p=>p.id===proposalId)!,created:true};
    });
  }
  selectable(id:string,buyer:string,proposalId:string):{request:BuyerRequest;proposal:BuyerProposal} {
    const request=this.get(id);if(!request||request.buyer!==buyer.toLowerCase())throw new HttpError(404,"buyer_request_not_found","Buyer request not found for this wallet.");
    if(request.state!=="open")throw new HttpError(409,"buyer_request_closed","This request is no longer open.");
    const proposal=this.proposals(id).find(p=>p.id===proposalId);
    if(!proposal)throw new HttpError(404,"buyer_proposal_not_found","Proposal not found for this request.");
    const checkout=this.store.offerForCheckout(proposal.merchantId,proposal.offerId);
    if(!checkout?.offer.active||!this.store.merchantIsActive(proposal.merchantId))throw new HttpError(409,"buyer_proposal_unavailable","The proposed prepared offer is no longer active. No payment was authorized.");
    if(checkout.offer.amount!==proposal.amountAtomic||checkout.offer.contentType!==proposal.contentType||checkout.merchant.payoutAddress!==proposal.payoutAddress||BigInt(proposal.amountAtomic)>BigInt(request.maxAmount))
      throw new HttpError(409,"buyer_proposal_changed","The proposal no longer matches its checkout terms.");
    return {request,proposal};
  }
  select(id:string,challengeId:string,signature:string,message:string,proposalId:string):{request:BuyerRequest;created:boolean} {
    return this.atomic(()=>{
      const prior=this.get(id);
      if(prior?.selectionChallengeId===challengeId&&prior.selectionSignature===signature)return {request:prior,created:false};
      const challenge=this.store.getChallenge(challengeId);
      if(!challenge||challenge.operation_id!==id||challenge.expires_at<=Date.now()||challenge.message!==message)throw new HttpError(401,"invalid_buyer_selection_challenge","Request and sign a fresh proposal selection challenge.");
      const selected=this.selectable(id,challenge.payer,proposalId);
      if(challenge.action!==`buyer_request_select:${selected.proposal.id}:${selected.proposal.termsHash}`||!this.store.consumeChallenge(challengeId))throw new HttpError(401,"invalid_buyer_selection_challenge","The selection challenge does not match this proposal.");
      this.db.prepare("UPDATE buyer_requests SET state='selected',selected_proposal_id=?,selection_challenge_id=?,selection_signature=? WHERE id=? AND state='open'").run(proposalId,challengeId,signature,id);
      return {request:this.get(id)!,created:true};
    });
  }
}

export function buyerRequestView(request:BuyerRequest) {
  return {id:request.id,title:request.title,description:request.description,maxPriceAtomic:request.maxAmount,contentType:request.contentType,state:request.state,createdAt:request.createdAt,expiresAt:request.expiresAt,selectedProposalId:request.selectedProposalId};
}
export function buyerCheckoutHandoff(proposal:BuyerProposal) {
  const path=`/v1/merchants/${proposal.merchantId}/offers/${proposal.offerId}/checkout`;
  return {merchantId:proposal.merchantId,offerId:proposal.offerId,amountAtomic:proposal.amountAtomic,payTo:proposal.payoutAddress,network:NETWORK,asset:USDC,contentType:proposal.contentType,
    method:"POST" as const,path,body:{},directTransferChallenge:path+"/transfer-challenges",mcpTool:"buy_prepared_artifact",paymentRequired:true as const,paymentStatus:"not_observed" as const};
}
