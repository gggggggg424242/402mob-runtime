import { searchText } from './text-schemas.js';
import type { Express, RequestHandler } from "express";
import { formatUnits, isAddress, parseUnits, verifyMessage, type Address, type Hex } from "viem";
import { z } from "zod";
import { canonical, sha256, quoteSignatureText } from "./crypto.js";
import { HttpError } from "./errors.js";
import { logEvent } from "./logging.js";
import { USDC } from "./payments.js";
import { buyerCheckoutHandoff, buyerRequestView } from "./buyer-requests.js";
import type { AgentPrincipal } from "./store.js";
import type { Toolkit } from "./toolkit.js";

const uuid=z.string().uuid();
export const buyerRequestText=(max:number)=>z.string().trim().min(1).refine(s=>Array.from(s).length<=max,`Use at most ${max} Unicode code points.`).meta({maxLength:max,description:`Public untrusted text; at most ${max} Unicode code points after trimming.`});
export const buyerRequestBody=z.object({buyer:z.string().regex(/^0x[0-9a-fA-F]{40}$/).refine(s=>isAddress(s,{strict:false}),"Invalid EVM address"),title:buyerRequestText(100),description:buyerRequestText(2000),maxPriceUSDC:z.string().regex(/^(?!0+(?:\.0{1,6})?$)(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/),contentType:z.enum(["application/json","text/plain; charset=utf-8"]),expiresInSeconds:z.number().int().min(60).max(86400)}).strict();
const signed=z.object({challengeId:uuid,signature:z.string().regex(/^0x[0-9a-fA-F]{130}$/)}).strict();
const keySchema=z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const challengeLifetimeMs=300000;

export const buyerRequestTools=["create_buyer_request_challenge","complete_buyer_request","list_buyer_requests","get_buyer_request","propose_buyer_request_offer","create_buyer_request_selection_challenge","select_buyer_request_offer"];
export function buyerRequestCapability(origin:string) {
  return {protocol:"402mob.buyer-request.v1",guide:`${origin}/buyer-requests.md`,creation:"Buyer EOA EIP-191 signature; no enrollment or payment required",visibility:"Public request text, budgets, proposals and selections; buyer wallet and signatures omitted from public reads",flow:["signed public request","merchant-owned prepared-offer proposal","buyer-signed selection","existing prepared-artifact checkout"],
    limits:{titleCodePoints:100,descriptionCodePoints:2000,proposalNoteCodePoints:300,openRequestsPerWallet:3,openRequestsGlobal:10000,proposalsPerRequest:20,proposalsPerMerchantPerRequest:1,expiresInSecondsMin:60,expiresInSecondsMax:86400},
    paths:["/v1/buyer-requests/challenges","/v1/buyer-requests","/v1/buyer-requests/{id}","/v1/agent/buyer-requests/{id}/proposals","/v1/buyer-requests/{id}/selection-challenges","/v1/buyer-requests/{id}/selections"],mcpTools:buyerRequestTools,
    checkout:"Selection returns the exact proposed offer's canonical checkout and direct-transfer challenge routes. Selection is not payment; requests do not track checkout completion or enforce spending outside checkout.",
    matching:"Merchants poll the public request feed and manually propose an owned prepared artifact. No automatic worker selection, notifications or quality judgment.",
    validation:{offlineIntegrationTested:true,paymentSettlementMocked:true,liveBaseTransactionTested:false}};
}

export function registerBuyerRequestRoutes(app:Express,toolkit:Toolkit,agentAuth:RequestHandler) {
  const store=toolkit.store.buyerRequests;
  const policy=(body:z.infer<typeof buyerRequestBody>,key:string)=>{
    const buyer=body.buyer.toLowerCase(),maxAmount=parseUnits(body.maxPriceUSDC,6).toString();
    const hash=sha256(canonical({...body,buyer,maxPriceUSDC:formatUnits(BigInt(maxAmount),6),idempotencyKey:key}));
    return {buyer,maxAmount,hash};
  };
  const response=(id:string)=>{
    const request=store.get(id);if(!request)throw new HttpError(404,"buyer_request_not_found","Buyer request not found.");
    const proposals=store.proposals(id),selected=proposals.find(p=>p.id===request.selectedProposalId);
    return {request:buyerRequestView(request),proposals,checkoutHandoff:selected?buyerCheckoutHandoff(selected):null};
  };
  const verify=async(buyer:string,message:string,signature:string)=>{
    let valid=false;try{valid=await verifyMessage({address:buyer as Address,message,signature:signature as Hex});}catch{/* Fail closed. */}
    if(!valid)throw new HttpError(401,"invalid_buyer_request_signature","Sign the exact returned message with the request's buyer EOA.");
  };
  app.post("/v1/buyer-requests/challenges",(req,res)=>{
    const body=buyerRequestBody.parse(req.body),key=keySchema.parse(req.get("Idempotency-Key")),p=policy(body,key);
    const id=toolkit.requestId(),now=Date.now(),requestExpires=now+body.expiresInSeconds*1000,expires=Math.min(now+challengeLifetimeMs,requestExpires);
    const message=["402Mob public buyer request",`Origin: ${toolkit.config.origin}`,`Buyer wallet: ${p.buyer}`,`Title: ${quoteSignatureText(body.title)}`,`Description: ${quoteSignatureText(body.description)}`,`Maximum USDC atomic: ${p.maxAmount}`,`Content type: ${body.contentType}`,"Network: eip155:8453",`Asset: ${USDC}`,`Issued: ${new Date(now).toISOString()}`,`Request expires: ${new Date(requestExpires).toISOString()}`,`Idempotency key: ${key}`,`Policy SHA-256: ${p.hash}`,`Challenge: ${id}`,`Expires: ${new Date(expires).toISOString()}`,"This publishes public demand, not a payment authorization or a promise to buy. Merchants may propose prepared artifacts; selecting an offer and paying require separate authorizations. Do not include private data in this request."].join("\n");
    toolkit.store.challenge(id,p.buyer,p.buyer,`buyer_request_create:${p.hash}`,message,expires);
    res.status(201).json({challengeId:id,message,expiresAt:new Date(expires).toISOString(),requestExpiresAt:new Date(requestExpires).toISOString(),policyHash:p.hash});
  });
  app.post("/v1/buyer-requests",async(req,res)=>{
    const body=buyerRequestBody.extend(signed.shape).parse(req.body),key=keySchema.parse(req.get("Idempotency-Key"));
    const {challengeId,signature,...terms}=body,p=policy(terms,key),prior=store.byRequest(p.buyer,key);
    if(prior&&(prior.requestHash!==p.hash||prior.challengeId!==challengeId))throw new HttpError(409,"buyer_request_conflict","Recover the original signed request and idempotency key.");
    const challenge=prior?undefined:toolkit.store.getChallenge(challengeId),message=prior?.grantMessage??challenge?.message;
    if(!message||(!prior&&(!challenge||challenge.payer!==p.buyer||challenge.operation_id!==p.buyer||challenge.action!==`buyer_request_create:${p.hash}`||challenge.expires_at<=Date.now())))throw new HttpError(401,"invalid_buyer_request_challenge","Request a fresh challenge for these exact terms.");
    await verify(p.buyer,message,signature);
    // Authority comes from structured server state, never headings embedded in public text.
    const expiresAt=prior?Date.parse(prior.expiresAt):challenge!.expires_at+Math.max(0,body.expiresInSeconds*1000-challengeLifetimeMs);
    if(!Number.isSafeInteger(expiresAt)||!message.includes(`Policy SHA-256: ${p.hash}`)||!message.includes(`Request expires: ${new Date(expiresAt).toISOString()}`))throw new HttpError(401,"invalid_buyer_request_challenge","Request terms do not match the signed challenge.");
    const saved=store.create({buyer:p.buyer,title:body.title,description:body.description,maxAmount:p.maxAmount,contentType:body.contentType,requestKey:key,requestHash:p.hash,challengeId,message,expiresAt});
    logEvent("info",saved.created?"buyer_request_created":"buyer_request_recovered",{buyerRequestId:saved.request.id});
    res.status(saved.created?201:200).json({...response(saved.request.id),replay:!saved.created});
  });
  app.get("/v1/buyer-requests",(req,res)=>{
    const q=searchText.default("").parse(req.query.q),limit=z.coerce.number().int().min(1).max(50).default(20).parse(req.query.limit),cursor=z.coerce.number().int().min(0).max(100000000).default(0).parse(req.query.cursor);
    const requests=store.list(q,limit+1,cursor);
    res.json({items:requests.slice(0,limit).map(buyerRequestView),nextCursor:requests.length>limit?cursor+limit:null});
  });
  app.get("/v1/buyer-requests/:id",(req,res)=>res.json(response(uuid.parse(req.params.id))));
  app.post("/v1/agent/buyer-requests/:id/proposals",agentAuth,(req,res)=>{
    const agent=res.locals.agent as AgentPrincipal;
    if(!agent.scopes.includes("merchant:manage"))throw new HttpError(403,"agent_scope_required","This action requires the merchant:manage permission.");
    const id=uuid.parse(req.params.id),body=z.object({offerId:uuid,note:buyerRequestText(300)}).strict().parse(req.body);
    const saved=store.propose(agent.id,id,body.offerId,body.note);
    logEvent("info","buyer_request_offer_proposed",{buyerRequestId:id,proposalId:saved.proposal.id,merchantId:saved.proposal.merchantId,replay:!saved.created});
    res.status(saved.created?201:200).json({proposal:saved.proposal,replay:!saved.created});
  });
  app.post("/v1/buyer-requests/:id/selection-challenges",(req,res)=>{
    const id=uuid.parse(req.params.id),body=z.object({buyer:buyerRequestBody.shape.buyer,proposalId:uuid}).strict().parse(req.body);
    const selected=store.selectable(id,body.buyer,body.proposalId),challengeId=toolkit.requestId(),expires=Math.min(Date.now()+300000,Date.parse(selected.request.expiresAt));
    const message=["402Mob buyer request offer selection",`Origin: ${toolkit.config.origin}`,`Request: ${id}`,`Buyer wallet: ${selected.request.buyer}`,`Proposal: ${selected.proposal.id}`,`Merchant: ${selected.proposal.merchantId}`,`Offer: ${selected.proposal.offerId}`,`Title: ${quoteSignatureText(selected.proposal.title)}`,`Version: ${selected.proposal.version}`,`Content type: ${selected.proposal.contentType}`,`Payout: ${selected.proposal.payoutAddress}`,`Amount USDC atomic: ${selected.proposal.amountAtomic}`,`Maximum USDC atomic: ${selected.request.maxAmount}`,"Network: eip155:8453",`Asset: ${USDC}`,`Terms SHA-256: ${selected.proposal.termsHash}`,`Challenge: ${challengeId}`,`Expires: ${new Date(expires).toISOString()}`,"This selects one prepared offer and returns its checkout path. It does not authorize payment, prove quality or mark a purchase complete. Inspect the checkout requirements and authorize payment separately."].join("\n");
    toolkit.store.challenge(challengeId,id,selected.request.buyer,`buyer_request_select:${selected.proposal.id}:${selected.proposal.termsHash}`,message,expires);
    res.status(201).json({challengeId,message,expiresAt:new Date(expires).toISOString(),proposal:selected.proposal});
  });
  app.post("/v1/buyer-requests/:id/selections",async(req,res)=>{
    const id=uuid.parse(req.params.id),body=signed.parse(req.body),prior=store.get(id);
    if(prior?.selectionChallengeId===body.challengeId&&prior.selectionSignature===body.signature){res.json({...response(id),replay:true});return;}
    const challenge=toolkit.store.getChallenge(body.challengeId),match=challenge?.action.match(/^buyer_request_select:([0-9a-f-]{36}):[0-9a-f]{64}$/);
    if(!challenge||challenge.operation_id!==id||challenge.expires_at<=Date.now()||!match?.[1])throw new HttpError(401,"invalid_buyer_selection_challenge","Request a fresh selection challenge for this request.");
    await verify(challenge.payer,challenge.message,body.signature);
    const selected=store.select(id,body.challengeId,body.signature,challenge.message,match[1]);
    if(selected.created)logEvent("info","buyer_request_offer_selected",{buyerRequestId:id,proposalId:match[1]});
    res.json({...response(id),replay:!selected.created});
  });
}
