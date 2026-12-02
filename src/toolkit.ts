import { IdempotencyKeyError } from "./idempotency-guidance.js";
import { randomUUID } from "node:crypto";
import type { Request, Response, RequestHandler } from "express";
import type { Config } from "./config.js";
import { formatUnits, type Address } from "viem";
import { Credential, Errors, Receipt } from "mppx";
import { Mppx, evm } from "mppx/server";
import { z } from "zod";
import { canonical, sha256 } from "./crypto.js";
import { HttpError } from "./errors.js";
import { errorKind, logEvent } from "./logging.js";
import { Payments, NETWORK, USDC, type Payment, type Settlement } from "./payments.js";
import { Store, type Operation } from "./store.js";

export interface ResourceResult { body: Buffer; contentType: "application/json" | "text/plain; charset=utf-8" | "application/octet-stream" }
export interface BazaarDiscovery {
  input: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  output: Record<string, unknown>;
}
export function bazaarExtension(discovery: BazaarDiscovery) {
  return { bazaar: {
    info: {
      input: { type: "http", method: "POST", bodyType: "json", body: discovery.input },
      output: { type: "json", example: discovery.output },
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["POST", "PUT", "PATCH"] },
            bodyType: { type: "string", enum: ["json", "form-data", "text"] },
            body: discovery.inputSchema,
            queryParams: { type: "object", additionalProperties: { type: "string" } },
            headers: { type: "object", additionalProperties: { type: "string" } },
          },
          required: ["type", "method", "bodyType", "body"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: { type: { type: "string" }, example: { type: "object" } },
          required: ["type"],
        },
      },
      required: ["input"],
    },
  } };
}
export interface Resource {
  /** Version this path when the handler or price changes. */
  path: string; amount: string; description: string;
  mpp?: boolean;
  mimeType?: ResourceResult["contentType"];
  discovery?: BazaarDiscovery;
  validate(input: unknown): unknown;
  /** Reject a valid payment payload that does not belong to this resource's buyer policy. */
  authorizePayment?(payment: Payment): void;
  execute(input: unknown, context: { operationId: string; signal: AbortSignal }): Promise<ResourceResult>;
  /** Called when this resource's payment operation changes state, so linked workflows can recover idempotently. */
  afterSettlement?(operation: Operation): void;
}

const mppAuthorizationSchema = z.object({
  from: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  type: z.literal("authorization"),
  validAfter: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
  validBefore: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
  value: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
}).strict();

function paymentFromMpp(payload: z.infer<typeof mppAuthorizationSchema>, requirements: ReturnType<Payments["requirements"]>, url: string, description: string): Payment {
  return {
    x402Version: 2, accepted: requirements,
    resource: { url, description, mimeType: "application/json", serviceName: "402Mob", tags: ["payments", "Base", "USDC"] },
    payload: {
      signature: payload.signature,
      authorization: {
        from: payload.from, to: payload.to, value: payload.value,
        validAfter: payload.validAfter, validBefore: payload.validBefore, nonce: payload.nonce,
      },
    },
  };
}

export function operationSummary(op: Operation) {
  return {
    id: op.id, state: op.state, route: op.route, amountAtomic: op.amount, asset: op.asset, network: op.network,
    createdAt: new Date(op.created_at).toISOString(), expiresAt: new Date(op.expires_at).toISOString(),
    transaction: op.transaction_hash, resultAvailable: op.state === "settled" && op.expires_at > Date.now() && (op.result_present !== undefined ? op.result_present === 1 : op.result !== null),
    error: op.error,
  };
}

export function evidence(store: Store, op: Operation) {
  return {
    schema: "402mob.evidence.v1", ...operationSummary(op),
    requestHash: op.request_hash, responseHash: op.result_hash,
    payerHash: sha256(op.payer), merchant: op.merchant,
    settlement: op.settlement ? JSON.parse(op.settlement) as unknown : null,
    deliveryReceipts: store.deliveryReceiptSummaries(op.id),
    events: store.events(op.id),
    scope: "Seller-generated record linking a retained result to an observed USDC settlement. Not proof of content accuracy or buyer receipt. No signatures or result bodies included. Settlement references are public and may reveal the payer.",
  };
}

export class Toolkit {
  activeOperations = 0;
  readonly payments: Payments;
  readonly store: Store;
  constructor(readonly config: Config) {
    this.store = new Store(config.database,config.encryptionKey,config.retentionMs);
    this.payments = new Payments(config);
  }
  sendResult(response: Response, operation: Operation, replay: boolean): void {
    const bytes = this.store.result(operation);
    const artifact=operation.route.match(/^\/v1\/merchants\/[a-f0-9-]+\/offers\/([a-f0-9-]+)\/checkout(?:\/transfer)?$/i);
    if(artifact){response.set('X-402Mob-Artifact-Proof',this.store.offerArtifactProof(artifact[1]!));const terms=this.store.offerDecisions.get(artifact[1]!);if(terms)response.set('X-402Mob-Offer-Terms',terms.hash);}
    response.set({
      "Content-Type": operation.content_type!, "X-402Mob-Operation": operation.id,
      "X-402Mob-Replay": String(replay), "PAYMENT-RESPONSE": Buffer.from(operation.settlement!).toString("base64"),
      "Content-Disposition": "inline", "Cache-Control": "no-store",
    }).status(200).send(bytes);
  }
  private respondExisting(response: Response, op: Operation): void {
    response.set("X-402Mob-Operation",op.id);
    if (op.state === "settled") { this.sendResult(response,op,true); return; }
    if (op.state === "expired") {
      throw new HttpError(410,"result_expired","This operation has expired. It will not be charged again.");
    }
    if (op.state === "failed") throw new HttpError(409,op.error ?? "execution_failed","This operation stopped before settlement was submitted. This operation will not be run again.");
    response.set("Retry-After","5").status(202).json({ ...operationSummary(op), recovery: `/v1/operations/${op.id}`, message: "Keep this operation and payment. Do not issue another authorization while the outcome is unresolved." });
  }
  private checkBinding(op: Operation, requestHash: string, paymentHash: string): void {
    if (op.request_hash !== requestHash || op.payment_hash !== paymentHash) throw new HttpError(409,"operation_conflict","The idempotency key is bound to different request bytes or payment terms. Recover the original operation.");
  }
  private fetchRequest(request: Request, url: string, rawBody: Buffer): globalThis.Request {
    const headers = new Headers();
    for(const name of ["accept","authorization","content-type","idempotency-key"]){const value=request.get(name);if(value)headers.set(name,value);}
    return new globalThis.Request(url,{method:"POST",headers,body:new Uint8Array(rawBody)});
  }
  private sendMppResult(response: Response, operation: Operation, replay: boolean, receiptHeader?: string): void {
    const bytes=this.store.result(operation),settlement=JSON.parse(operation.settlement!) as Settlement;
    const receipt=receiptHeader??Receipt.serialize(Receipt.from({
      method:"evm",reference:settlement.transaction,status:"success",timestamp:new Date(operation.updated_at).toISOString(),
    }));
    response.set({"Content-Type":operation.content_type!,"X-402Mob-Operation":operation.id,"X-402Mob-Replay":String(replay),
      "Payment-Receipt":receipt,"Content-Disposition":"inline","Cache-Control":"no-store"}).status(200).send(bytes);
  }
  route(resource: Resource, payTo?:Address, canCreate:()=>boolean=()=>true): RequestHandler {
    if (!/^\/[a-zA-Z0-9/_-]+$/.test(resource.path) || !/^[1-9][0-9]{0,11}$/.test(resource.amount)) throw new Error("Invalid resource path or atomic USDC amount");
    return async (request: Request, response: Response) => {
      this.activeOperations++;
      try {
      if (request.originalUrl !== resource.path) throw new HttpError(400,"query_not_supported","This versioned resource does not accept query parameters.");
      const rawBody = (request as Request & { rawBody?: Buffer }).rawBody;
      if (!request.is("application/json")) throw new HttpError(415,"unsupported_media_type","Send this resource request as application/json.");
      if (!Buffer.isBuffer(rawBody)) throw new HttpError(400,"invalid_body","Send a JSON request body no larger than 64 KiB.");
      const input = resource.validate(request.body);
      const key = request.get("Idempotency-Key");
      if (!key || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new IdempotencyKeyError(this.config.origin+resource.path);
      const requirements = this.payments.requirements(resource.amount,payTo), url = this.config.origin+resource.path;
      const requestHash = sha256(canonical({ method: "POST", url, contentType: request.get("content-type") ?? "", body: rawBody.toString("base64") }));
      const header = request.get("PAYMENT-SIGNATURE"), authorizationHeader=request.get("Authorization");
      const mppEnabled=Boolean(resource.mpp&&this.config.mppEnabled);
      const fetchRequest=mppEnabled?this.fetchRequest(request,url,rawBody):undefined;
      const mppScope=`402mob:v1:${resource.path}:${requestHash}:${key}`;
      let mppOperationId:string|undefined;
      const mppx=mppEnabled?Mppx.create({
        methods:[evm.charge({
          currency:evm.assets.base.USDC,recipient:requirements.payTo as Address,
          settle:async({credential,payload})=>{
            const auth=mppAuthorizationSchema.parse(payload);
            const operation=this.store.findByAuthorization(requirements.payTo.toLowerCase(),auth.from.toLowerCase(),auth.nonce.toLowerCase(),NETWORK,USDC.toLowerCase());
            if(!operation||operation.id!==mppOperationId||operation.route!==resource.path||operation.request_key!==key||operation.request_hash!==requestHash) throw new Error("MPP authorization is not bound to the staged operation");
            if(operation.state==="staged") await this.submit(operation,paymentFromMpp(auth,requirements,url,resource.description),resource.amount);
            const settled=this.store.get(operation.id)!;
            if(settled.state==="failed") throw new Errors.PaymentExpiredError();
            if(settled.state!=="settled"||!settled.transaction_hash) throw new Errors.PaymentOutcomeUnknownError({
              challenge:credential.challenge,credential:Credential.serialize(credential),transactionHash:settled.transaction_hash??undefined,
            });
            return {reference:settled.transaction_hash,timestamp:new Date(settled.updated_at).toISOString()};
          },
        })],realm:new URL(this.config.origin).hostname,secretKey:this.config.mppSecretKey,
      }):undefined;
      const mppAmount=formatUnits(BigInt(requirements.amount),6);
      const mppRequestOptions={amount:mppAmount,description:resource.description};
      const mppChargeOptions={...mppRequestOptions,scope:mppScope};
      const mppHandler=mppx?.charge(mppChargeOptions);
      let mppCredential:ReturnType<NonNullable<typeof mppx>["transport"]["getCredential"]>|null=null;
      if(mppx&&fetchRequest&&authorizationHeader){
        try { mppCredential=mppx.transport.getCredential(fetchRequest); }
        catch { throw new HttpError(400,"invalid_mpp_credential","The MPP Payment credential is malformed."); }
        if(!mppCredential&&Credential.extractPaymentScheme(authorizationHeader)) throw new HttpError(400,"invalid_mpp_credential","The MPP Payment credential is malformed.");
      }
      if (header&&mppCredential) throw new HttpError(400,"multiple_payment_credentials","Send either an x402 payment signature or an MPP Payment credential, not both.");
      if (!header&&!mppCredential) {
        const discovery = resource.discovery ? bazaarExtension(resource.discovery) : undefined;
        const challenge = {
          x402Version: 2,
          resource: {
            url, description: resource.description, mimeType: resource.mimeType ?? "application/json",
            serviceName: "402Mob", tags: ["payments", "finance", "Base", "USDC", "x402"],
            iconUrl: `${this.config.origin}/evidence-contact-icon.png`,
          },
          accepts: [requirements], ...(discovery ? { extensions: discovery } : {}),
        };
        if(mppHandler&&fetchRequest){
          const mppChallenge=await mppHandler(fetchRequest);
          if(mppChallenge.status!==402)throw new HttpError(503,"mpp_challenge_unavailable","The MPP payment challenge could not be created.");
          const authenticate=mppChallenge.challenge.headers.get("WWW-Authenticate");
          if(!authenticate)throw new HttpError(503,"mpp_challenge_unavailable","The MPP payment challenge could not be created.");
          response.set({"WWW-Authenticate":authenticate,"Cache-Control":"no-store"});
        }
        response.set("PAYMENT-REQUIRED",Buffer.from(JSON.stringify(challenge)).toString("base64")).status(402).json({ ...challenge, paymentMethods:mppEnabled?["x402","MPP evm/charge"]:["x402"], recovery: { idempotencyHeader: "Idempotency-Key", retentionDays: this.config.retentionMs/86_400_000, docs: `${this.config.origin}/docs` } });
        return;
      }
      let payment:Payment;
      if(mppCredential&&mppx&&fetchRequest){
        let auth:z.infer<typeof mppAuthorizationSchema>;
        try{auth=mppAuthorizationSchema.parse(mppCredential.payload);}
        catch{throw new HttpError(401,"invalid_mpp_credential","The MPP authorization payload is malformed.");}
        payment=paymentFromMpp(auth,requirements,url,resource.description);
      }else{
        if(!header)throw new HttpError(400,"payment_required","Send a valid x402 or MPP payment credential.");
        payment=this.payments.decode(header);
      }
      await this.payments.authenticate(payment,requirements,url);
      resource.authorizePayment?.(payment);
      const payer = payment.payload.authorization.from.toLowerCase(), merchant = requirements.payTo.toLowerCase();
      const paymentHash = mppCredential?sha256(canonical(mppCredential)):this.payments.digest(payment);
      const existing = this.store.find(merchant,payer,key);
      if (existing) {
        this.checkBinding(existing,requestHash,paymentHash);
        if (existing.state === "staged") await this.submit(existing,payment,resource.amount);
        const recovered=this.store.get(existing.id)!;resource.afterSettlement?.(recovered);
        if(mppCredential&&recovered.state==="settled")this.sendMppResult(response,recovered,true);
        else this.respondExisting(response,recovered);
        return;
      }
      if(mppCredential&&mppx&&fetchRequest){
        try{
          const capturedRequest=await mppx.transport.captureRequest!(fetchRequest);
          await mppx.validateCredential(mppCredential,{capturedRequest,realm:new URL(this.config.origin).hostname,
            request:mppRequestOptions,scope:mppScope});
        }catch{throw new HttpError(401,"invalid_mpp_credential","The MPP credential, challenge, scope, signature, or payment terms are invalid for this request.");}
      }
      if (!canCreate()) throw new HttpError(410,"offer_unpublished","This offer is no longer available for new purchases.");
      this.payments.assertCurrent(payment);
      try {
        await this.payments.verify(payment,requirements);
      } catch (error) {
        // A concurrent request may have settled this authorization during verification.
        const concurrent = this.store.find(merchant,payer,key);
        if (!concurrent) throw error;
        this.checkBinding(concurrent,requestHash,paymentHash);
        resource.afterSettlement?.(concurrent);
        if(mppCredential&&concurrent.state==="settled")this.sendMppResult(response,concurrent,true);
        else this.respondExisting(response,concurrent);
        return;
      }
      let startBlock: bigint;
      try {
        if (await this.payments.chain.getChainId() !== 8453) throw new Error("Wrong network");
        startBlock = await this.payments.chain.getBlockNumber();
      } catch { throw new HttpError(503,"chain_unavailable","Base RPC is unavailable. No settlement was requested."); }
      const auth = payment.payload.authorization;
      const { operation, created } = this.store.reserve({ request_key: key, request_hash: requestHash, payment_hash: paymentHash,
        payer, merchant, nonce: auth.nonce.toLowerCase(), amount: requirements.amount, asset: USDC.toLowerCase(), network: NETWORK,
        route: resource.path, valid_before: Number(auth.validBefore), start_block: startBlock.toString(),
      },canCreate);
      response.set("X-402Mob-Operation",operation.id);
      this.checkBinding(operation,requestHash,paymentHash);
      if (!created) {
        if(mppCredential&&operation.state==="settled")this.sendMppResult(response,operation,true);
        else this.respondExisting(response,operation);
        return;
      }
      logEvent("info","operation_reserved",{requestId:response.getHeader("X-Request-Id"),operationId:operation.id,route:resource.path,amountAtomic:operation.amount,network:operation.network});
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const abort = new AbortController();
      try {
        const result = await Promise.race([
          resource.execute(input,{ operationId: operation.id, signal: abort.signal }),
          new Promise<never>((_,reject) => { timeout=setTimeout(() => { abort.abort(); reject(new Error("Handler timeout")); },30_000); }),
        ]);
        if (!Buffer.isBuffer(result.body) || result.body.length > this.config.maxResultBytes || !["application/json","text/plain; charset=utf-8","application/octet-stream"].includes(result.contentType)) throw new Error("Invalid resource output");
        if (!this.store.stage(operation.id,result.body,sha256(result.body),result.contentType)) throw new Error("Operation no longer executable");
        logEvent("info","operation_result_staged",{requestId:response.getHeader("X-Request-Id"),operationId:operation.id,route:resource.path,resultBytes:result.body.length});
      } catch(error) {
        this.store.failExecution(operation.id);
        const failed=this.store.get(operation.id);if(failed)resource.afterSettlement?.(failed);
        logEvent("error","operation_execution_failed",{requestId:response.getHeader("X-Request-Id"),operationId:operation.id,route:resource.path,errorKind:errorKind(error)});
        throw new HttpError(502,"resource_failed","The resource could not be retained. No settlement was requested.");
      } finally { if (timeout) clearTimeout(timeout); }
      if(mppCredential&&mppHandler&&fetchRequest){
        mppOperationId=operation.id;
        const mppResult=await mppHandler(fetchRequest);
        const completed=this.store.get(operation.id)!;
        resource.afterSettlement?.(completed);
        if(mppResult.status===200&&completed.state==="settled"){
          const wrapped=await mppResult.withReceipt(new globalThis.Response(new Uint8Array(this.store.result(completed)),{
            status:200,headers:{"Content-Type":completed.content_type!,"Cache-Control":"no-store"},
          }));
          const receipt=wrapped.headers.get("Payment-Receipt");
          if(!receipt)throw new HttpError(502,"mpp_receipt_missing","MPP settlement completed without a payment receipt.");
          this.sendMppResult(response,completed,false,receipt);
        }else this.respondExisting(response,completed);
      }else{
        await this.submit(this.store.get(operation.id)!,payment,resource.amount);
        const completed = this.store.get(operation.id)!;
        resource.afterSettlement?.(completed);
        if (completed.state === "settled") this.sendResult(response,completed,false);
        else this.respondExisting(response,completed);
      }
      } finally { this.activeOperations--; }
    };
  }
  private async submit(op: Operation, payment: Payment, amount: string): Promise<void> {
    try { this.payments.assertCurrent(payment); }
    catch { this.store.cancelStaged(op.id); logEvent("warn","settlement_cancelled",{operationId:op.id,reason:"authorization_expired_before_submission"}); return; }
    if (!this.store.beginSettlement(op.id)) return;
    logEvent("info","settlement_submission_started",{operationId:op.id,route:op.route,amountAtomic:amount,network:op.network});
    try {
      const receipt = await this.payments.settle(payment,this.payments.requirements(amount,op.merchant as Address));
      const hash = /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction) ? receipt.transaction : null;
      this.store.pending(op.id,hash);
      logEvent("info","settlement_response_received",{operationId:op.id,providerSuccess:receipt.success,networkMatches:receipt.network===NETWORK,hasTransactionHash:Boolean(hash)});
      if (hash && receipt.network === NETWORK) await this.reconcile(op.id,hash);
      else logEvent("warn","settlement_pending",{operationId:op.id,reason:hash?"unexpected_network":"missing_transaction_hash"});
    } catch(error) {
      // A timeout/error is not proof of nonpayment. Never re-submit or unlock a staged result.
      this.store.pending(op.id);
      logEvent("warn","settlement_pending",{operationId:op.id,reason:"settlement_or_confirmation_error",errorKind:errorKind(error)});
    }
  }
  async reconcile(id: string, hash: string): Promise<Operation> {
    const op = this.store.get(id);
    if (!op) throw new HttpError(404,"operation_not_found","Operation not found.");
    if (!["pending","settling"].includes(op.state)) return op;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new HttpError(400,"invalid_transaction","Expected a Base transaction hash.");
    logEvent("info","settlement_reconciliation_started",{operationId:id,priorState:op.state});
    this.store.touchPending(id);
    let receipt:Settlement|null;
    try { receipt=await this.payments.confirm(op,hash as `0x${string}`); }
    catch(error) { logEvent("warn","settlement_reconciliation_error",{operationId:id,errorKind:errorKind(error)}); throw error; }
    if (!receipt) {
      logEvent("info","settlement_still_unconfirmed",{operationId:id});
      throw new HttpError(409,"settlement_unconfirmed","The transaction is not sufficiently confirmed or does not match this authorization and transfer.");
    }
    this.store.settle(id,hash,receipt);
    logEvent("info","settlement_confirmed",{operationId:id,network:receipt.network});
    return this.store.get(id)!;
  }
  requestId(): string { return randomUUID(); }
}
