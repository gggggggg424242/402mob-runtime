import { createPublicClient, decodeEventLog, decodeFunctionData, getAddress, http, parseAbi, TransactionNotFoundError, TransactionReceiptNotFoundError, verifyTypedData, type Address, type Hex, type PublicClient, type HttpTransport } from "viem";
import { base } from "viem/chains";
import { z } from "zod";
import type { Config } from "./config.js";
import { canonical, sha256 } from "./crypto.js";
import { HttpError } from "./errors.js";
import type { Operation } from "./store.js";

export const NETWORK = "eip155:8453";
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const authorizationSchema = z.object({
  from: address, to: address, value: decimal, validAfter: decimal, validBefore: decimal,
  nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
}).strict();
export const requirementsSchema = z.object({
  scheme: z.literal("exact"), network: z.literal(NETWORK), amount: decimal, asset: address,
  payTo: address, maxTimeoutSeconds: z.literal(300),
  extra: z.object({ name: z.literal("USD Coin"), version: z.literal("2") }).strict(),
}).strict();
const payloadSchema = z.object({
  x402Version: z.literal(2), accepted: requirementsSchema,
  resource: z.object({
    url: z.string().max(2048), description: z.string().max(2048).optional(), mimeType: z.string().max(100).optional(),
    serviceName: z.string().max(32).optional(), tags: z.array(z.string().max(32)).max(5).optional(), iconUrl: z.string().max(2048).optional(),
  }).optional(),
  payload: z.object({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/), authorization: authorizationSchema }).strict(),
  extensions: z.record(z.string(), z.unknown()).optional(),
}).strict();
export { payloadSchema as paymentSchema };
export type Payment = z.infer<typeof payloadSchema>;
export type Requirements = z.infer<typeof requirementsSchema>;
export interface Settlement { success: boolean; transaction: string; network: string; payer?: string | undefined; errorReason?: string | undefined }
const settlementSchema = z.object({
  success: z.boolean(), transaction: z.string(), network: z.string(), payer: z.string().optional(), errorReason: z.string().optional(),
});
export const typedFields = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;
const receiptAbi = parseAbi([
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const authorizationUsedAbi = parseAbi(["event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);
const enrollmentProofAbi = parseAbi([
  "event Approval(address indexed owner,address indexed spender,uint256 value)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
const directTransferCallAbi=parseAbi(["function transfer(address to,uint256 value) returns (bool)"]);

export class Payments {
  readonly chain: PublicClient<HttpTransport, typeof base>;
  constructor(private config: Config) {
    this.chain = createPublicClient({ chain: base, transport: http(config.rpc, { retryCount: 0, timeout: 12_000 }) });
  }
  requirements(amount: string, recipient?: Address): Requirements {
    const payTo=recipient??this.config.merchant;
    if (!payTo) throw new HttpError(503,"merchant_not_configured","Configure a merchant payout address to enable paid routes.");
    return { scheme: "exact", network: NETWORK, amount, asset: USDC, payTo, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  }
  async verifyMerchantEnrollmentProof(input:{transactionHash:Hex;wallet:Address;proofAddress:Address;method:"approve_zero"|"transfer_zero";issuedAt:number;expiresAt:number}):Promise<{blockNumber:string;confirmations:string}> {
    let receipt:Awaited<ReturnType<Payments["chain"]["getTransactionReceipt"]>>;
    try { receipt=await this.chain.getTransactionReceipt({hash:input.transactionHash}); }
    catch(error) {
      if(error instanceof TransactionReceiptNotFoundError) throw new HttpError(409,"enrollment_proof_not_mined","The proof transaction is not mined yet. Keep this challenge and retry with the same transaction hash.");
      throw new HttpError(503,"base_rpc_unavailable","Base RPC could not read the enrollment proof receipt.");
    }
    if(receipt.status!=="success") throw new HttpError(401,"invalid_enrollment_proof","The proof transaction did not succeed.");
    let transaction:Awaited<ReturnType<Payments["chain"]["getTransaction"]>>;
    try { transaction=await this.chain.getTransaction({hash:input.transactionHash}); }
    catch(error) {
      if(error instanceof TransactionNotFoundError) throw new HttpError(409,"enrollment_proof_not_mined","The proof transaction is not available yet. Retry with the same transaction hash.");
      throw new HttpError(503,"base_rpc_unavailable","Base RPC could not read the enrollment proof transaction.");
    }
    if(input.method==="transfer_zero"&&transaction.from.toLowerCase()!==input.wallet.toLowerCase()) {
      throw new HttpError(401,"invalid_enrollment_proof","A zero-USDC transfer proof must be sent directly by the merchant wallet.");
    }
    if(transaction.value!==0n) throw new HttpError(401,"invalid_enrollment_proof","Enrollment proof transactions must not transfer Base ETH.");
    let latest:bigint;
    try {
      if(await this.chain.getChainId()!==8453) throw new Error("Wrong chain");
      latest=await this.chain.getBlockNumber();
    } catch { throw new HttpError(503,"base_rpc_unavailable","Base RPC could not confirm the enrollment proof chain and block."); }
    if(latest<receipt.blockNumber) throw new HttpError(409,"enrollment_proof_confirming","The enrollment proof is waiting for Base confirmations.");
    const confirmations=latest-receipt.blockNumber+1n;
    if(confirmations<this.config.confirmations) throw new HttpError(409,"enrollment_proof_confirming","The enrollment proof is waiting for Base confirmations.");
    let blockTimestamp:number;
    try { blockTimestamp=Number((await this.chain.getBlock({blockNumber:receipt.blockNumber})).timestamp)*1000; }
    catch { throw new HttpError(503,"base_rpc_unavailable","Base RPC could not read the enrollment proof block timestamp."); }
    const earliestProofTime=Math.floor(input.issuedAt/1000)*1000,latestProofTime=input.expiresAt;
    if(!Number.isSafeInteger(blockTimestamp)||blockTimestamp<earliestProofTime||blockTimestamp>latestProofTime) {
      throw new HttpError(401,"invalid_enrollment_proof","The proof transaction must be mined during the challenge validity window.");
    }
    let matched=false,unsafeApproval=false,tokenSpend=false;
    for(const log of receipt.logs) {
      if(log.address.toLowerCase()!==USDC.toLowerCase()) continue;
      try {
        const decoded=decodeEventLog({abi:enrollmentProofAbi,data:log.data,topics:log.topics});
        if(decoded.eventName==="Approval"&&decoded.args.owner.toLowerCase()===input.wallet.toLowerCase()) {
          if(decoded.args.value!==0n) unsafeApproval=true;
          if(input.method==="approve_zero"&&decoded.args.spender.toLowerCase()===input.proofAddress.toLowerCase()&&decoded.args.value===0n) matched=true;
        } else if(decoded.eventName==="Transfer"&&decoded.args.from.toLowerCase()===input.wallet.toLowerCase()) {
          if(decoded.args.value!==0n) tokenSpend=true;
          if(input.method==="transfer_zero"&&decoded.args.to.toLowerCase()===input.proofAddress.toLowerCase()&&decoded.args.value===0n) matched=true;
        }
      } catch { /* Ignore unrelated USDC event types. */ }
    }
    if(!matched||unsafeApproval||tokenSpend) throw new HttpError(401,"invalid_enrollment_proof","The confirmed transaction must contain the challenge-specific zero-USDC proof and no USDC spend or positive approval by the merchant wallet.");
    return {blockNumber:receipt.blockNumber.toString(),confirmations:confirmations.toString()};
  }
  async verifyDirectMerchantPurchase(input:{transactionHash:Hex;wallet:Address;recipient:Address;amount:bigint;issuedAt:number;expiresAt:number}):Promise<{blockNumber:string;confirmations:string}> {
    let receipt:Awaited<ReturnType<Payments["chain"]["getTransactionReceipt"]>>;
    try { receipt=await this.chain.getTransactionReceipt({hash:input.transactionHash}); }
    catch(error) {
      if(error instanceof TransactionReceiptNotFoundError) throw new HttpError(409,"purchase_payment_not_mined","The USDC payment is not mined yet. Keep the challenge and retry with the same transaction hashes.");
      throw new HttpError(503,"base_rpc_unavailable","Base RPC could not read the purchase payment receipt.");
    }
    if(receipt.status!=="success") throw new HttpError(401,"invalid_purchase_payment","The USDC payment transaction did not succeed.");
    let transaction:Awaited<ReturnType<Payments["chain"]["getTransaction"]>>;
    try { transaction=await this.chain.getTransaction({hash:input.transactionHash}); }
    catch(error) {
      if(error instanceof TransactionNotFoundError) throw new HttpError(409,"purchase_payment_not_mined","The USDC payment is not available yet. Retry with the same transaction hash.");
      throw new HttpError(503,"base_rpc_unavailable","Base RPC could not read the purchase payment transaction.");
    }
    if(transaction.from.toLowerCase()!==input.wallet.toLowerCase()||transaction.to?.toLowerCase()!==USDC.toLowerCase()||transaction.value!==0n) {
      throw new HttpError(401,"invalid_purchase_payment","The payment must be a direct Base USDC transfer sent by the buyer wallet, with no native ETH value.");
    }
    let call:{functionName:string;args:readonly unknown[]};
    try { call=decodeFunctionData({abi:directTransferCallAbi,data:transaction.input}) as typeof call; }
    catch { throw new HttpError(401,"invalid_purchase_payment","The transaction must call the standard USDC transfer function directly."); }
    if(call.functionName!=="transfer"||String(call.args[0]).toLowerCase()!==input.recipient.toLowerCase()||call.args[1]!==input.amount) {
      throw new HttpError(401,"invalid_purchase_payment","The direct USDC transfer recipient and amount must exactly match this offer.");
    }
    let latest:bigint;
    try {
      if(await this.chain.getChainId()!==8453) throw new Error("Wrong chain");
      latest=await this.chain.getBlockNumber();
    } catch { throw new HttpError(503,"base_rpc_unavailable","Base RPC could not confirm the purchase payment chain and block."); }
    if(latest<receipt.blockNumber) throw new HttpError(409,"purchase_payment_confirming","The USDC payment is waiting for Base confirmations.");
    const confirmations=latest-receipt.blockNumber+1n;
    if(confirmations<this.config.confirmations) throw new HttpError(409,"purchase_payment_confirming","The USDC payment is waiting for Base confirmations.");
    let blockTimestamp:number;
    try { blockTimestamp=Number((await this.chain.getBlock({blockNumber:receipt.blockNumber})).timestamp)*1000; }
    catch { throw new HttpError(503,"base_rpc_unavailable","Base RPC could not read the purchase payment block timestamp."); }
    // Base block timestamps have second precision: accept the challenge's issue second,
    // but never round its expiry up into a later block second.
    const earliest=Math.floor(input.issuedAt/1000)*1000,latestAllowed=input.expiresAt;
    if(!Number.isSafeInteger(blockTimestamp)||blockTimestamp<earliest||blockTimestamp>latestAllowed) throw new HttpError(401,"invalid_purchase_payment","The payment must be mined while its purchase challenge is valid.");

    let matchedTransfer=false,unsafeApproval=false,otherOutgoingTransfer=false;
    for(const log of receipt.logs) {
      if(log.address.toLowerCase()!==USDC.toLowerCase()) continue;
      try {
        const decoded=decodeEventLog({abi:enrollmentProofAbi,data:log.data,topics:log.topics});
        if(decoded.eventName==="Approval"&&decoded.args.owner.toLowerCase()===input.wallet.toLowerCase()&&decoded.args.value>0n) unsafeApproval=true;
        if(decoded.eventName==="Transfer"&&decoded.args.from.toLowerCase()===input.wallet.toLowerCase()&&decoded.args.value>0n) {
          if(decoded.args.to.toLowerCase()===input.recipient.toLowerCase()&&decoded.args.value===input.amount&&!matchedTransfer) matchedTransfer=true;
          else otherOutgoingTransfer=true;
        }
      } catch { /* Ignore non-standard or unrelated USDC events. */ }
    }
    if(!matchedTransfer||otherOutgoingTransfer||unsafeApproval) throw new HttpError(401,"invalid_purchase_payment","The confirmed transaction must contain only the exact USDC offer payment and no positive USDC approval by the buyer wallet.");
    return {blockNumber:receipt.blockNumber.toString(),confirmations:confirmations.toString()};
  }
  decode(header: string): Payment {
    if (header.length > 16_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) throw new HttpError(400,"invalid_payment","Invalid PAYMENT-SIGNATURE encoding or length.");
    try { return payloadSchema.parse(JSON.parse(Buffer.from(header,"base64").toString("utf8"))); }
    catch { throw new HttpError(400,"unsupported_payment","Expected x402 v2 exact Base USDC with an EIP-3009 authorization and EOA signature."); }
  }
  async authenticate(payment: Payment, requirements: Requirements, resourceUrl: string): Promise<void> {
    const accepted = payment.accepted, auth = payment.payload.authorization;
    if (accepted.scheme !== requirements.scheme || accepted.network !== requirements.network || accepted.amount !== requirements.amount ||
        accepted.asset.toLowerCase() !== USDC.toLowerCase() || accepted.payTo.toLowerCase() !== requirements.payTo.toLowerCase() ||
        auth.to.toLowerCase() !== requirements.payTo.toLowerCase() || auth.value !== requirements.amount ||
        (payment.resource && payment.resource.url !== resourceUrl)) {
      throw new HttpError(400,"payment_terms_mismatch","Payment terms do not match this resource.");
    }
    // Local verification also works after expiry for an exact, already-recorded retry.
    let valid = false;
    try {
      valid = await verifyTypedData({ address: auth.from as Address,
        domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
        types: typedFields, primaryType: "TransferWithAuthorization",
        message: { from: auth.from as Address, to: auth.to as Address, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce as Hex },
        signature: payment.payload.signature as Hex,
      });
    } catch { /* Fail closed on invalid signature or unsupported wallet. */ }
    if (!valid) throw new HttpError(401,"invalid_payment_signature","The EOA authorization signature is invalid.");
  }
  assertCurrent(payment: Payment): void {
    const now = BigInt(Math.floor(Date.now()/1000));
    const a = payment.payload.authorization;
    if (BigInt(a.validAfter) >= now || BigInt(a.validBefore) <= now || BigInt(a.validBefore) > now+300n) {
      throw new HttpError(400,"authorization_window","A new payment needs an active authorization expiring within 300 seconds.");
    }
  }
  digest(payment: Payment): string { return sha256(canonical(payment)); }
  private async call(path: "verify" | "settle", payment: Payment, requirements: Requirements): Promise<unknown> {
    const headers: Record<string,string> = { "content-type": "application/json" };
    if (this.config.facilitatorToken) headers.authorization = `Bearer ${this.config.facilitatorToken}`;
    // Never automatically retry a settlement HTTP call.
    const response = await fetch(`${this.config.facilitator}/${path}`, {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({ x402Version: 2, paymentPayload: payment, paymentRequirements: requirements }),
    });
    if (!response.ok || !response.body) throw new Error("Facilitator unavailable");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = []; let length = 0;
    try {
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > 65_536) throw new Error("Oversized facilitator response");
        chunks.push(chunk.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  async verify(payment: Payment, requirements: Requirements): Promise<void> {
    let result: { isValid: boolean; payer?: string | undefined };
    try { result = z.object({ isValid: z.boolean(), payer: z.string().optional() }).parse(await this.call("verify",payment,requirements)); }
    catch { throw new HttpError(503,"verification_unavailable","Payment verification is unavailable. No settlement was requested."); }
    if (!result.isValid || (result.payer && result.payer.toLowerCase() !== payment.payload.authorization.from.toLowerCase())) {
      throw new HttpError(402,"payment_rejected","The facilitator did not verify this authorization.");
    }
  }
  async settle(payment: Payment, requirements: Requirements): Promise<Settlement> {
    return settlementSchema.parse(await this.call("settle",payment,requirements));
  }
  async confirm(operation: Operation, transaction: Hex): Promise<Settlement | null> {
    const [receipt, latest, chainId] = await Promise.all([
      this.chain.getTransactionReceipt({ hash: transaction }), this.chain.getBlockNumber(), this.chain.getChainId(),
    ]);
    if (chainId !== 8453 || receipt.status !== "success" || receipt.blockNumber < BigInt(operation.start_block) ||
        latest < receipt.blockNumber || latest-receipt.blockNumber+1n < this.config.confirmations) return null;
    let authorized = false, transferred = false;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== USDC.toLowerCase()) continue;
      try {
        const decoded = decodeEventLog({ abi: receiptAbi, data: log.data, topics: log.topics });
        if (decoded.eventName === "AuthorizationUsed") {
          authorized ||= decoded.args.authorizer.toLowerCase() === operation.payer && decoded.args.nonce.toLowerCase() === operation.nonce;
        } else {
          transferred ||= decoded.args.from.toLowerCase() === operation.payer && decoded.args.to.toLowerCase() === operation.merchant && decoded.args.value === BigInt(operation.amount);
        }
      } catch { /* Other USDC events are irrelevant. */ }
    }
    if (!authorized || !transferred) return null;
    return { success: true, transaction, network: NETWORK, payer: getAddress(operation.payer) };
  }
  async findAuthorizationTransaction(operation: Pick<Operation,"payer" | "nonce" | "start_block">): Promise<Hex | null> {
    const fromBlock=BigInt(operation.start_block),toBlock=await this.chain.getBlockNumber();
    if(fromBlock>toBlock)return null;
    const logs=await this.chain.getLogs({
      address:USDC,event:authorizationUsedAbi[0]!,
      args:{authorizer:getAddress(operation.payer),nonce:operation.nonce as Hex},
      fromBlock,toBlock,
    });
    return logs.find(log=>log.transactionHash)?.transactionHash??null;
  }
}
