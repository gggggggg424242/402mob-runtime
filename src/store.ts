import {Negotiations,type NegotiationReference,type NegotiationExecution} from './negotiations.js';
import {MerchantSessions} from './merchant-sessions.js';
import {OfferDecisions,type PurchaseDecision} from "./offer-decisions.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { HttpError } from "./errors.js";
import { canonical, seal, sha256, unseal } from "./crypto.js";
import {WorkAgreements,type AgreementReference} from "./work-agreements.js";
import { WorkRequests } from "./work-requests.js";
import { BuyerRequests } from "./buyer-requests.js";
import { ProtectedRelayStore } from "./protected-relay-store.js";
import { ProtectedWorkStore } from "./protected-work-store.js";
import { DeliveryDisputes } from "./delivery-disputes.js";
import { WorkerProfiles } from "./worker-profiles.js";

export const MERCHANT_CHECKOUT_RECOVERY_MS=24*60*60*1000;

export type State = "executing" | "staged" | "settling" | "pending" | "settled" | "failed" | "expired";
export interface Operation {
  id: string; request_key: string; request_hash: string; payment_hash: string;
  payer: string; merchant: string; nonce: string; amount: string; asset: string; network: string;
  route: string; state: State; created_at: number; updated_at: number; expires_at: number;
  valid_before: number; start_block: string; result: Uint8Array | null; result_hash: string | null;
  content_type: string | null; settlement: string | null; transaction_hash: string | null; error: string | null;
  result_present?: number;
}
export type NewOperation = Omit<Operation, "id" | "state" | "created_at" | "updated_at" | "expires_at" | "result" | "result_hash" | "content_type" | "settlement" | "transaction_hash" | "error">;
export type AgentScope = "operations:read" | "operations:reconcile" | "merchant:manage" | "merchant:sales:read" | "merchant:work";
export interface AgentPrincipal { sessionId?:string; id: string; name: string; scopes: AgentScope[]; operationIds: string[] }
export interface AgentRecord extends AgentPrincipal { createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
export interface MerchantProfile { id:string; agentId:string; name:string; payoutAddress:string; createdAt:string }
export interface DiscoverableOffer { merchant:MerchantProfile; offer:MerchantOffer }
export interface MerchantOffer { purchaseDecision?:PurchaseDecision;offerTermsHash?:string;offerTermsPath?:string; id:string; merchantId:string; seriesId:string; version:string; supersedesOfferId:string|null; title:string; description:string; amount:string; contentType:"application/json"|"text/plain; charset=utf-8"; active:boolean; createdAt:string; updatedAt:string }
export type DeliveryVerdict = "accepted" | "disputed";
export interface DeliveryReceipt { id:string; operationId:string; payer:string; resultHash:string; verdict:DeliveryVerdict; message:string; signature:string; createdAt:string }
export type WorkTicketState = "open" | "claimed" | "quoted" | "accepted" | "paying" | "paid" | "delivered" | "accepted_by_buyer" | "disputed" | "expired";
export interface WorkTicketSummary { id:string;buyer:string;merchantId:string;capability:string;inputHash:string;maxAmount:string;state:WorkTicketState;createdAt:string;expiresAt:string;claimExpiresAt:string|null;quote:null|{id:string;amount:string;deliverable:string;contentType:MerchantOffer["contentType"];termsHash:string;expiresAt:string};paymentOperationId:string|null;paymentTransaction:string|null;resultHash:string|null;resultContentType:string|null;buyerVerdict:DeliveryVerdict|null;buyerReceiptChallengeId:string|null;buyerReceiptMessage:string|null;buyerReceiptSignature:string|null;buyerReceiptAt:string|null }
export interface WorkTicket extends WorkTicketSummary { negotiation?:NegotiationExecution; input:unknown;result:Buffer|null;requestHash:string;requestKey:string;challengeId:string;grantMessage:string;grantSignature:string|null;quoteAcceptanceChallengeId:string|null;quoteAcceptanceMessage:string|null;quoteAcceptanceSignature:string|null;quoteAcceptanceTermsHash:string|null }

export class Store {
  private db: DatabaseSync;
  readonly buyerRequests: BuyerRequests;
  readonly agreements: WorkAgreements;
  readonly sessions:MerchantSessions;
  readonly offerDecisions: OfferDecisions;
  readonly workRequests: WorkRequests;
  readonly workers: WorkerProfiles;
  readonly negotiations: Negotiations;
  readonly disputes: DeliveryDisputes;
  readonly protectedWork: ProtectedWorkStore;
  readonly protectedInspection: ProtectedWorkStore;
  readonly protectedRelay: ProtectedRelayStore;
  constructor(path: string, private key: Buffer, private retentionMs: number) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.function("unicode_lower", { deterministic: true }, value => typeof value === "string" ? value.toLowerCase() : "");
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, request_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        payment_hash TEXT NOT NULL, payer TEXT NOT NULL, merchant TEXT NOT NULL, nonce TEXT NOT NULL,
        amount TEXT NOT NULL, asset TEXT NOT NULL, network TEXT NOT NULL, route TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('executing','staged','settling','pending','settled','failed','expired')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        valid_before INTEGER NOT NULL, start_block TEXT NOT NULL, result BLOB, result_hash TEXT,
        content_type TEXT, settlement TEXT, transaction_hash TEXT, error TEXT,
        UNIQUE(merchant, payer, request_key), UNIQUE(network, asset, payer, nonce)
      );
      CREATE INDEX IF NOT EXISTS operations_state ON operations(state, updated_at);
      CREATE TABLE IF NOT EXISTS challenges (
        id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, payer TEXT NOT NULL,
        action TEXT NOT NULL, message TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS challenges_expiry ON challenges(expires_at);
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL REFERENCES operations(id),
        kind TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS agent_operations (
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL, PRIMARY KEY(agent_id,operation_id)
      );
      CREATE TABLE IF NOT EXISTS agent_audit (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL,
        operation_id TEXT, action TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS merchant_profiles (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
        name TEXT NOT NULL, payout_address TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
        discoverable INTEGER NOT NULL DEFAULT 0 CHECK(discoverable IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS merchant_offers (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES merchant_profiles(id),
        series_id TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '1.0.0', supersedes_offer_id TEXT REFERENCES merchant_offers(id),
        title TEXT NOT NULL, description TEXT NOT NULL, amount TEXT NOT NULL,
        content_type TEXT NOT NULL CHECK(content_type IN ('application/json','text/plain; charset=utf-8')),
        result BLOB NOT NULL, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS merchant_offers_catalog ON merchant_offers(merchant_id,active,created_at);
      CREATE TABLE IF NOT EXISTS delivery_receipts (
        id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES operations(id),
        challenge_id TEXT NOT NULL UNIQUE, payer TEXT NOT NULL, result_hash TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('accepted','disputed')),
        message TEXT NOT NULL, signature TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_receipts_operation ON delivery_receipts(operation_id,created_at,id);
      CREATE TABLE IF NOT EXISTS work_tickets (
        id TEXT PRIMARY KEY, buyer TEXT NOT NULL, merchant_id TEXT NOT NULL REFERENCES merchant_profiles(id),
        capability TEXT NOT NULL, input BLOB NOT NULL, input_hash TEXT NOT NULL, max_amount TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('open','claimed','quoted','accepted','paying','paid','delivered','accepted_by_buyer','disputed','expired')),
        request_key TEXT NOT NULL, request_hash TEXT NOT NULL, challenge_id TEXT NOT NULL UNIQUE, grant_message TEXT NOT NULL, grant_signature TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, retention_expires_at INTEGER NOT NULL,
        claim_expires_at INTEGER, quote_id TEXT, quote_amount TEXT, quote_deliverable TEXT,
        quote_content_type TEXT, quote_terms_hash TEXT, quote_expires_at INTEGER,
        quote_acceptance_challenge_id TEXT, quote_acceptance_message TEXT, quote_acceptance_signature TEXT, quote_acceptance_terms_hash TEXT,
        payment_operation_id TEXT REFERENCES operations(id), result BLOB, result_hash TEXT, result_content_type TEXT,
        result_created_at INTEGER, buyer_verdict TEXT CHECK(buyer_verdict IS NULL OR buyer_verdict IN ('accepted','disputed')),
        buyer_receipt_challenge_id TEXT UNIQUE, buyer_receipt_message TEXT, buyer_receipt_signature TEXT, buyer_receipt_at INTEGER,
        UNIQUE(buyer,request_key)
      );
      CREATE INDEX IF NOT EXISTS work_tickets_inbox ON work_tickets(merchant_id,state,created_at);
      CREATE INDEX IF NOT EXISTS work_tickets_retention ON work_tickets(retention_expires_at);
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Re-read the schema after acquiring the write lock. Multiple app processes
      // may start against the same database during a deploy.
      const offerColumns=this.db.prepare("PRAGMA table_info(merchant_offers)").all() as Array<{name:string}>;
      const offerColumnNames=new Set(offerColumns.map(column=>column.name));
      if(!offerColumnNames.has("series_id")) this.db.exec("ALTER TABLE merchant_offers ADD COLUMN series_id TEXT NOT NULL DEFAULT ''");
      if(!offerColumnNames.has("version")) this.db.exec("ALTER TABLE merchant_offers ADD COLUMN version TEXT NOT NULL DEFAULT '1.0.0'");
      if(!offerColumnNames.has("supersedes_offer_id")) this.db.exec("ALTER TABLE merchant_offers ADD COLUMN supersedes_offer_id TEXT REFERENCES merchant_offers(id)");
      const merchantColumns=this.db.prepare("PRAGMA table_info(merchant_profiles)").all() as Array<{name:string}>;
      if(!merchantColumns.some(column=>column.name==="discoverable")) this.db.exec("ALTER TABLE merchant_profiles ADD COLUMN discoverable INTEGER NOT NULL DEFAULT 0 CHECK(discoverable IN (0,1))");
      const workTicketColumns=this.db.prepare("PRAGMA table_info(work_tickets)").all() as Array<{name:string}>;
      const workTicketColumnNames=new Set(workTicketColumns.map(column=>column.name));
      if(!workTicketColumnNames.has("grant_signature")) this.db.exec("ALTER TABLE work_tickets ADD COLUMN grant_signature TEXT");
      if(!workTicketColumnNames.has("quote_acceptance_challenge_id")) this.db.exec("ALTER TABLE work_tickets ADD COLUMN quote_acceptance_challenge_id TEXT");
      if(!workTicketColumnNames.has("quote_acceptance_message")) this.db.exec("ALTER TABLE work_tickets ADD COLUMN quote_acceptance_message TEXT");
      if(!workTicketColumnNames.has("quote_acceptance_signature")) this.db.exec("ALTER TABLE work_tickets ADD COLUMN quote_acceptance_signature TEXT");
      if(!workTicketColumnNames.has("quote_acceptance_terms_hash")) this.db.exec("ALTER TABLE work_tickets ADD COLUMN quote_acceptance_terms_hash TEXT");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS work_tickets_quote_acceptance_challenge ON work_tickets(quote_acceptance_challenge_id) WHERE quote_acceptance_challenge_id IS NOT NULL;");
      this.db.exec("UPDATE merchant_offers SET series_id=id WHERE series_id=''; CREATE UNIQUE INDEX IF NOT EXISTS merchant_offers_series_version ON merchant_offers(merchant_id,series_id,version); CREATE UNIQUE INDEX IF NOT EXISTS merchant_offers_single_successor ON merchant_offers(supersedes_offer_id) WHERE supersedes_offer_id IS NOT NULL;");
      this.db.exec("COMMIT");
    } catch(error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const sentinel = this.db.prepare("SELECT value FROM metadata WHERE key = 'key_check'").get() as { value: string } | undefined;
    if (sentinel) {
      if (unseal(Buffer.from(sentinel.value, "base64"), key, "key_check").toString() !== "402mob") throw new Error("Encryption key does not match database");
    } else {
      this.db.prepare("INSERT INTO metadata(key,value) VALUES ('key_check',?) ON CONFLICT DO NOTHING").run(seal(Buffer.from("402mob"), key, "key_check").toString("base64"));
      const saved = this.db.prepare("SELECT value FROM metadata WHERE key='key_check'").get() as { value: string };
      if (unseal(Buffer.from(saved.value, "base64"), key, "key_check").toString() !== "402mob") throw new Error("Encryption key does not match database");
    }
    this.buyerRequests = new BuyerRequests(this.db,this);
    this.workers = new WorkerProfiles(this.db,this);
    this.negotiations = new Negotiations(this.db,this);
    this.workRequests = new WorkRequests(this.db,this);
    this.agreements = new WorkAgreements(this.db,this);
    this.sessions = new MerchantSessions(this.db,key);
    this.offerDecisions = new OfferDecisions(this.db,this);
    this.disputes = new DeliveryDisputes(this.db,this,key);
    this.protectedWork = new ProtectedWorkStore(this.db,key);
    this.protectedInspection = new ProtectedWorkStore(this.db,key,'inspection');
    this.protectedRelay = new ProtectedRelayStore(this.db,key);
  }

  private atomic<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private expireWorkTicket(id:string,now=Date.now()):void {
    this.db.prepare("UPDATE work_tickets SET state='expired' WHERE id=? AND expires_at<=? AND payment_operation_id IS NULL AND state IN ('open','claimed','quoted','accepted')").run(id,now);
  }
  private workTicketFromRow(row:Record<string,unknown>,includeBodies=true):WorkTicket {
    const id=String(row.id),retentionExpiresAt=Number(row.retention_expires_at),retained=retentionExpiresAt>Date.now();
    const result=includeBodies&&row.result&&retained?unseal(row.result as Uint8Array,this.key,`work:${id}:result`):null;
    let input:unknown=null;
    if(includeBodies&&retained) {
      try { input=JSON.parse(unseal(row.input as Uint8Array,this.key,`work:${id}:input`).toString("utf8")); }
      catch { throw new Error("Stored work ticket input could not be decrypted"); }
    }
    const negotiated=this.negotiations.byTicket(id);
    const millis=(value:unknown)=>value===null||value===undefined?null:new Date(Number(value)).toISOString();
    const quote=row.quote_id?{id:String(row.quote_id),amount:String(row.quote_amount),deliverable:String(row.quote_deliverable),contentType:String(row.quote_content_type) as MerchantOffer["contentType"],termsHash:String(row.quote_terms_hash),expiresAt:millis(row.quote_expires_at)!}:null;
    return {
      ...(negotiated?{negotiation:negotiated}:{}),id,buyer:String(row.buyer),merchantId:String(row.merchant_id),capability:String(row.capability),inputHash:String(row.input_hash),maxAmount:String(row.max_amount),
      state:String(row.state) as WorkTicketState,createdAt:millis(row.created_at)!,expiresAt:millis(row.expires_at)!,claimExpiresAt:millis(row.claim_expires_at),quote,
      paymentOperationId:row.payment_operation_id===null?null:String(row.payment_operation_id),paymentTransaction:row.transaction_hash===null||row.transaction_hash===undefined?null:String(row.transaction_hash),
      resultHash:row.result_hash===null?null:String(row.result_hash),resultContentType:row.result_content_type===null?null:String(row.result_content_type),
      buyerVerdict:row.buyer_verdict===null?null:row.buyer_verdict as DeliveryVerdict,buyerReceiptChallengeId:row.buyer_receipt_challenge_id===null?null:String(row.buyer_receipt_challenge_id),buyerReceiptMessage:row.buyer_receipt_message===null?null:String(row.buyer_receipt_message),
      buyerReceiptSignature:row.buyer_receipt_signature===null?null:String(row.buyer_receipt_signature),buyerReceiptAt:millis(row.buyer_receipt_at),
      input,result,requestHash:String(row.request_hash),requestKey:String(row.request_key),challengeId:String(row.challenge_id),grantMessage:String(row.grant_message),grantSignature:row.grant_signature==null?null:String(row.grant_signature),
      quoteAcceptanceChallengeId:row.quote_acceptance_challenge_id===null||row.quote_acceptance_challenge_id===undefined?null:String(row.quote_acceptance_challenge_id),
      quoteAcceptanceMessage:row.quote_acceptance_message===null||row.quote_acceptance_message===undefined?null:String(row.quote_acceptance_message),
      quoteAcceptanceSignature:row.quote_acceptance_signature===null||row.quote_acceptance_signature===undefined?null:String(row.quote_acceptance_signature),
      quoteAcceptanceTermsHash:row.quote_acceptance_terms_hash===null||row.quote_acceptance_terms_hash===undefined?null:String(row.quote_acceptance_terms_hash),
    };
  }
  /** Coherent evidence snapshot: no expiry transition, reconciliation or challenge consumption. */
  operationEvidenceSnapshot(id:string,wallet:string) {
    return this.atomic(()=>{
      const operation=this.get(id);
      if(!operation||![operation.payer.toLowerCase(),operation.merchant.toLowerCase()].includes(wallet.toLowerCase()))throw new HttpError(404,'operation_not_found','No operation is available to this wallet.');
      const match=/^\/v1\/merchants\/([a-f0-9-]{36})\/offers\/([a-f0-9-]{36})\/checkout(?:\/transfer)?$/.exec(operation.route);
      return {operation,offer:match?{merchantId:match[1]!,offerId:match[2]!,terms:this.offerDecisions.get(match[2]!)}:null,
        receipts:this.deliveryReceipts(id),complaint:this.disputes.evidenceSnapshot(id)};
    });
  }
  /** Metadata-only: unreadable paid bodies must not suppress retained authorization proofs. */
  workTicketEvidenceSnapshot(id:string,identity:{buyer:string}|{merchantId:string}) {
    return this.atomic(()=>{
      const row=this.db.prepare(`${this.workTicketSelect()} WHERE t.id=?`).get(id) as Record<string,unknown>|undefined;
      if(!row||('buyer' in identity?row.buyer!==identity.buyer.toLowerCase():row.merchant_id!==identity.merchantId))throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this caller.");
      const ticket=this.workTicketFromRow(row,false),agreement=this.agreements.byTicket(id),selection=agreement?this.workRequests.get(agreement.requestId):undefined;
      return {ticket,resultPresent:Boolean(row.result)&&Number(row.retention_expires_at)>Date.now(),agreement,selection:selection?{selection_challenge:selection.selection_challenge,selection_message:selection.selection_message,selection_signature:selection.selection_signature}:undefined,
        merchant:this.merchantById(ticket.merchantId),payment:ticket.paymentOperationId?this.get(ticket.paymentOperationId):undefined,
        retentionExpiresAt:new Date(Number(row.retention_expires_at)).toISOString()};
    });
  }
  private workTicketSelect():string {
    return `SELECT t.*,o.transaction_hash FROM work_tickets t LEFT JOIN operations o ON o.id=t.payment_operation_id`;
  }
  workTicketRetentionExpiry(id:string):string {
    const row=this.db.prepare("SELECT retention_expires_at FROM work_tickets WHERE id=?").get(id) as {retention_expires_at:number};return new Date(row.retention_expires_at).toISOString();
  }
  getWorkTicket(id:string):WorkTicket|undefined {
    this.expireWorkTicket(id);
    const row=this.db.prepare(`${this.workTicketSelect()} WHERE t.id=?`).get(id) as Record<string,unknown>|undefined;
    return row?this.workTicketFromRow(row):undefined;
  }
  workTicketByRequest(buyer:string,key:string):WorkTicket|undefined {
    const existing=this.db.prepare("SELECT id FROM work_tickets WHERE buyer=? AND request_key=?").get(buyer.toLowerCase(),key) as {id:string}|undefined;
    if(existing)this.expireWorkTicket(existing.id);
    const row=this.db.prepare(`${this.workTicketSelect()} WHERE t.buyer=? AND t.request_key=?`).get(buyer.toLowerCase(),key) as Record<string,unknown>|undefined;
    return row?this.workTicketFromRow(row):undefined;
  }
  workTicketForQuoteAcceptance(id:string,buyer:string):WorkTicket|undefined {
    this.expireWorkTicket(id);
    const row=this.db.prepare(`${this.workTicketSelect()} WHERE t.id=? AND t.buyer=?`).get(id,buyer.toLowerCase()) as Record<string,unknown>|undefined;
    return row?this.workTicketFromRow(row):undefined;
  }
  workTicketRetentionExpired(id:string,now=Date.now()):boolean {
    const row=this.db.prepare("SELECT retention_expires_at FROM work_tickets WHERE id=?").get(id) as {retention_expires_at:number}|undefined;
    return Boolean(row&&row.retention_expires_at<=now);
  }
  createWorkTicket(input:{negotiation?:NegotiationReference;signature:string;agreement?:AgreementReference;challengeId:string;challengeAction:string;challengeMessage:string;buyer:string;merchantId:string;capability:string;requestKey:string;requestHash:string;input:Buffer;inputHash:string;maxAmount:string;expiresAt:number;retentionMs:number}):{ticket:WorkTicket;created:boolean} {
    return this.atomic(()=>{
      const buyer=input.buyer.toLowerCase(),existing=this.workTicketByRequest(buyer,input.requestKey);
      if(existing) {
        if(existing.requestHash!==input.requestHash||existing.inputHash!==input.inputHash) throw new HttpError(409,"work_ticket_conflict","This idempotency key is already bound to a different work grant. Recover the original ticket.");
        return {ticket:existing,created:false};
      }
      this.workers.assertSettlement(input.merchantId,input.capability,"direct_prepayment");
      if(input.negotiation&&input.agreement)throw new HttpError(400,"conflicting_work_bindings","Choose a negotiation or public-request agreement, not both.");
      const negotiated=input.negotiation?this.negotiations.validateGrant(input.negotiation,{buyer,merchantId:input.merchantId,capability:input.capability,maxAmount:input.maxAmount,expiresAt:input.expiresAt}):undefined;
      const agreement=input.agreement?this.agreements.validateGrant(input.agreement,{buyer,merchantId:input.merchantId,capability:input.capability,input:JSON.parse(input.input.toString("utf8")),maxAmount:input.maxAmount}):undefined;
      if(!this.merchantIsActive(input.merchantId)) throw new HttpError(404,"merchant_not_found","The selected worker is unavailable.");
      const challenge=this.getChallenge(input.challengeId);
      if(!challenge||challenge.payer!==buyer||challenge.operation_id!==buyer||challenge.action!==input.challengeAction||challenge.message!==input.challengeMessage||challenge.expires_at<=Date.now())
        throw new HttpError(401,"invalid_work_ticket_challenge","Request and sign a fresh ticket grant challenge.");
      if(!this.db.prepare("DELETE FROM challenges WHERE id=? AND payer=? AND action=? AND message=? AND expires_at>?").run(input.challengeId,buyer,input.challengeAction,input.challengeMessage,Date.now()).changes)
        throw new HttpError(401,"invalid_work_ticket_challenge","Request and sign a fresh ticket grant challenge.");
      const id=randomUUID(),now=Date.now(),retentionExpiresAt=input.expiresAt+input.retentionMs;
      this.db.prepare(`INSERT INTO work_tickets(id,buyer,merchant_id,capability,input,input_hash,max_amount,state,request_key,request_hash,challenge_id,grant_message,grant_signature,created_at,expires_at,retention_expires_at)
        VALUES(?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?,?)`).run(id,buyer,input.merchantId,input.capability,seal(input.input,this.key,`work:${id}:input`),input.inputHash,input.maxAmount,input.requestKey,input.requestHash,input.challengeId,input.challengeMessage,input.signature,now,input.expiresAt,retentionExpiresAt);
      if(agreement)this.agreements.bind(agreement,id);
      if(negotiated)this.negotiations.bind(negotiated,id,now);
      this.agentAudit(this.merchantById(input.merchantId)!.agentId,id,"work_ticket_received");
      return {ticket:this.getWorkTicket(id)!,created:true};
    });
  }
  listMerchantWorkTickets(agentId:string,states:WorkTicketState[],limit:number,order:"oldest"|"latest"="oldest"):WorkTicket[] {
    this.db.prepare("UPDATE work_tickets SET state='expired' WHERE expires_at<=? AND payment_operation_id IS NULL AND state IN ('open','claimed','quoted','accepted')").run(Date.now());
    const merchant=this.merchantForAgent(agentId);if(!merchant||!this.merchantIsActive(merchant.id))return [];
    // Reconcile terminal operation states before applying the inbox state filter and limit.
    const completed=this.db.prepare(`SELECT t.id,t.payment_operation_id,o.state FROM work_tickets t
      JOIN operations o ON o.id=t.payment_operation_id WHERE t.merchant_id=? AND t.state='paying'
      AND o.state IN ('settled','failed','expired')`).all(merchant.id) as Array<{id:string;payment_operation_id:string;state:State}>;
    for(const ticket of completed)this.finalizeWorkTicketPayment(ticket.id,ticket.payment_operation_id,ticket.state);
    const allowed=[...new Set(states)];if(!allowed.length)return [];
    const placeholders=allowed.map(()=>"?").join(",");
    const direction=order==="latest"?"DESC":"ASC";
    const rows=this.db.prepare(`${this.workTicketSelect()} WHERE t.merchant_id=? AND t.state IN (${placeholders}) ORDER BY t.created_at ${direction},t.id ${direction} LIMIT ?`).all(merchant.id,...allowed,limit) as Array<Record<string,unknown>>;
    return rows.map(row=>this.workTicketFromRow(row));
  }
  claimWorkTicket(agentId:string,id:string,leaseSeconds:number):WorkTicket {
    let expired=false;
    const result=this.atomic(()=>{
      const merchant=this.merchantForAgent(agentId);if(!merchant||!this.merchantIsActive(merchant.id))throw new HttpError(404,"merchant_not_found","This agent has no active merchant profile.");
      const ticket=this.getWorkTicket(id);if(!ticket||ticket.merchantId!==merchant.id)throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this merchant.");
      const row=this.db.prepare("SELECT state,expires_at,claim_expires_at,quote_expires_at,payment_operation_id FROM work_tickets WHERE id=?").get(id) as {state:WorkTicketState;expires_at:number;claim_expires_at:number|null;quote_expires_at:number|null;payment_operation_id:string|null};
      const now=Date.now();if(row.expires_at<=now){this.db.prepare("UPDATE work_tickets SET state='expired' WHERE id=? AND payment_operation_id IS NULL AND state IN ('open','claimed','quoted','accepted')").run(id);expired=true;return undefined;}
      const reclaimable=row.state==="open"||(row.state==="claimed"&&(row.claim_expires_at??0)<=now)||((row.state==="quoted"||row.state==="accepted")&&(row.quote_expires_at??0)<=now&&row.payment_operation_id===null);
      if(!reclaimable)throw new HttpError(409,"work_ticket_unavailable","This ticket is not open for a claim.");
      this.agreements.assertPayable(id);this.negotiations.assertPayable(id);
      const claimExpiresAt=Math.min(now+leaseSeconds*1000,row.expires_at);
      this.db.prepare("UPDATE work_tickets SET state='claimed',claim_expires_at=?,quote_id=NULL,quote_amount=NULL,quote_deliverable=NULL,quote_content_type=NULL,quote_terms_hash=NULL,quote_expires_at=NULL,quote_acceptance_challenge_id=NULL,quote_acceptance_message=NULL,quote_acceptance_signature=NULL,quote_acceptance_terms_hash=NULL WHERE id=?").run(claimExpiresAt,id);
      this.agentAudit(agentId,id,"work_ticket_claimed");
      return this.getWorkTicket(id)!;
    });
    if(expired)throw new HttpError(410,"work_ticket_expired","This ticket has expired.");
    return result!;
  }
  quoteWorkTicket(agentId:string,id:string,input:{amount:string;deliverable:string;contentType:MerchantOffer["contentType"];expiresAt:number}):WorkTicket {
    return this.atomic(()=>{
      const merchant=this.merchantForAgent(agentId);if(!merchant||!this.merchantIsActive(merchant.id))throw new HttpError(404,"merchant_not_found","This agent has no active merchant profile.");
      const ticket=this.getWorkTicket(id);if(!ticket||ticket.merchantId!==merchant.id)throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this merchant.");
      const row=this.db.prepare("SELECT state,claim_expires_at,expires_at,max_amount FROM work_tickets WHERE id=?").get(id) as {state:WorkTicketState;claim_expires_at:number|null;expires_at:number;max_amount:string};
      const now=Date.now(),amount=BigInt(input.amount);
      if(row.state!=="claimed"||(row.claim_expires_at??0)<=now)throw new HttpError(409,"work_ticket_claim_required","Claim the ticket before submitting a quote.");
      if(amount<=0n||amount>BigInt(row.max_amount))throw new HttpError(400,"work_quote_over_budget","The quote must be positive and within the buyer's signed maximum budget.");
      if(input.expiresAt<=now||input.expiresAt>row.expires_at)throw new HttpError(400,"invalid_work_quote_expiry","Quote expiry must be in the future and no later than the ticket expiry.");
      this.agreements.assertQuote(id,input);this.negotiations.assertQuote(id,input);
      const quoteId=randomUUID(),termsHash=sha256(canonical({...(ticket.negotiation?{negotiation:ticket.negotiation}:{}),ticketId:id,merchantId:merchant.id,quoteId,amount:input.amount,deliverable:input.deliverable,contentType:input.contentType,expiresAt:new Date(input.expiresAt).toISOString()}));
      this.db.prepare("UPDATE work_tickets SET state='quoted',quote_id=?,quote_amount=?,quote_deliverable=?,quote_content_type=?,quote_terms_hash=?,quote_expires_at=? WHERE id=? AND state='claimed'").run(quoteId,input.amount,input.deliverable,input.contentType,termsHash,input.expiresAt,id);
      this.agentAudit(agentId,id,"work_quote_submitted");
      return this.getWorkTicket(id)!;
    });
  }
  acceptWorkQuote(input:{ticketId:string;buyer:string;challengeId:string;challengeMessage:string;signature:string;termsHash:string}):WorkTicket {
    return this.atomic(()=>{
      const buyer=input.buyer.toLowerCase(),ticket=this.getWorkTicket(input.ticketId);
      if(!ticket||ticket.buyer!==buyer)throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this wallet.");
      if(ticket.quoteAcceptanceChallengeId===input.challengeId&&ticket.quoteAcceptanceSignature===input.signature&&ticket.quoteAcceptanceMessage===input.challengeMessage&&ticket.quoteAcceptanceTermsHash===input.termsHash)return ticket;
      this.agreements.assertPayable(ticket.id);this.negotiations.assertPayable(ticket.id);
      if(!this.merchantIsActive(ticket.merchantId))throw new HttpError(410,"merchant_agent_disabled","The quoted worker is unavailable for new work.");
      const challenge=this.getChallenge(input.challengeId);
      if(!challenge||challenge.operation_id!==ticket.id||challenge.payer!==buyer||challenge.action!==`work_quote_accept:${input.termsHash}`||challenge.message!==input.challengeMessage||challenge.expires_at<=Date.now())
        throw new HttpError(401,"invalid_quote_acceptance_challenge","Request a fresh signature challenge for this exact quote.");
      const row=this.db.prepare("SELECT state,quote_terms_hash,quote_expires_at,expires_at FROM work_tickets WHERE id=?").get(ticket.id) as {state:WorkTicketState;quote_terms_hash:string|null;quote_expires_at:number|null;expires_at:number};
      if(row.state!=="quoted"||row.quote_terms_hash!==input.termsHash||!row.quote_expires_at||row.quote_expires_at<=Date.now()||row.expires_at<=Date.now())throw new HttpError(409,"work_quote_unavailable","This quote has expired or changed.");
      if(!this.db.prepare("DELETE FROM challenges WHERE id=? AND operation_id=? AND payer=? AND action=? AND message=? AND expires_at>?").run(input.challengeId,ticket.id,buyer,`work_quote_accept:${input.termsHash}`,input.challengeMessage,Date.now()).changes)
        throw new HttpError(401,"invalid_quote_acceptance_challenge","Request a fresh signature challenge for this exact quote.");
      this.db.prepare("UPDATE work_tickets SET state='accepted',claim_expires_at=MIN(expires_at,?),quote_acceptance_challenge_id=?,quote_acceptance_message=?,quote_acceptance_signature=?,quote_acceptance_terms_hash=? WHERE id=? AND state='quoted'")
        .run(Date.now()+3_600_000,input.challengeId,input.challengeMessage,input.signature,input.termsHash,ticket.id);
      const merchant=this.merchantById(ticket.merchantId);if(merchant)this.agentAudit(merchant.agentId,ticket.id,"work_quote_accepted");
      return this.getWorkTicket(ticket.id)!;
    });
  }
  replayAcceptedWorkQuote(ticketId:string,challengeId:string,signature:string):WorkTicket|undefined {
    const ticket=this.getWorkTicket(ticketId);
    if(!ticket||ticket.quoteAcceptanceChallengeId!==challengeId||ticket.quoteAcceptanceSignature!==signature||!ticket.quoteAcceptanceMessage||ticket.quoteAcceptanceTermsHash!==ticket.quote?.termsHash)return undefined;
    return ticket;
  }
  reserveWorkTicketPayment(id:string,merchantId:string,operationId:string):void {
    this.atomic(()=>{
      const merchant=this.db.prepare("SELECT a.revoked_at FROM merchant_profiles p JOIN agents a ON a.id=p.agent_id WHERE p.id=?").get(merchantId) as {revoked_at:number|null}|undefined;
      if(!merchant||merchant.revoked_at!==null)throw new HttpError(410,"merchant_agent_disabled","This merchant is unavailable for new work payments.");
      const row=this.db.prepare("SELECT state,merchant_id,payment_operation_id,quote_expires_at FROM work_tickets WHERE id=?").get(id) as {state:WorkTicketState;merchant_id:string;payment_operation_id:string|null;quote_expires_at:number|null}|undefined;
      if(!row||row.merchant_id!==merchantId)throw new HttpError(404,"work_ticket_not_found","Work ticket not found.");
      if(row.payment_operation_id===operationId&&row.state==="paying")return;
      this.agreements.assertPayable(id);this.negotiations.assertPayable(id);
      if(row.state!=="accepted"||row.payment_operation_id!==null||!row.quote_expires_at||row.quote_expires_at<=Date.now())throw new HttpError(409,"work_ticket_not_payable","The buyer must accept a current quote before payment.");
      this.db.prepare("UPDATE work_tickets SET state='paying',payment_operation_id=? WHERE id=? AND state='accepted' AND payment_operation_id IS NULL").run(operationId,id);
    });
  }
  finalizeWorkTicketPayment(id:string,operationId:string,operationState:State):void {
    this.atomic(()=>{
      const row=this.db.prepare("SELECT state,payment_operation_id,merchant_id FROM work_tickets WHERE id=?").get(id) as {state:WorkTicketState;payment_operation_id:string|null;merchant_id:string}|undefined;
      if(!row||row.payment_operation_id!==operationId)return;
      // Expiry describes retained bytes, not whether the transfer was confirmed.
      const op=this.get(operationId);
      const confirmed=operationState==="settled"||(op?.settlement!=null&&op.transaction_hash!=null);
      if(confirmed&&row.state==="paying")this.db.prepare("UPDATE work_tickets SET state='paid' WHERE id=? AND payment_operation_id=? AND state='paying'").run(id,operationId);
      else if((operationState==="failed"||operationState==="expired")&&row.state==="paying") {
        const now=Date.now(),nextState:WorkTicketState=Date.parse(this.getWorkTicket(id)!.expiresAt)<=now||!this.merchantIsActive(row.merchant_id)?"expired":"claimed";
        this.db.prepare("UPDATE work_tickets SET state=?,payment_operation_id=NULL,claim_expires_at=MIN(expires_at,?),quote_id=NULL,quote_amount=NULL,quote_deliverable=NULL,quote_content_type=NULL,quote_terms_hash=NULL,quote_expires_at=NULL WHERE id=? AND payment_operation_id=? AND state='paying'").run(nextState,now+600_000,id,operationId);
      }
    });
  }
  submitWorkResult(agentId:string,id:string,bytes:Buffer,contentType:MerchantOffer["contentType"]):WorkTicket {
    return this.atomic(()=>{
      const merchant=this.merchantForAgent(agentId);if(!merchant||!this.merchantIsActive(merchant.id))throw new HttpError(404,"merchant_not_found","This agent has no active merchant profile.");
      const ticket=this.getWorkTicket(id);if(!ticket||ticket.merchantId!==merchant.id)throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this merchant.");
      const retention=this.db.prepare("SELECT retention_expires_at FROM work_tickets WHERE id=?").get(id) as {retention_expires_at:number};
      if(retention.retention_expires_at<=Date.now())throw new HttpError(410,"work_ticket_retention_expired","The ticket retention window has ended; the result can no longer be submitted.");
      const hash=sha256(bytes);
      if(["delivered","accepted_by_buyer","disputed"].includes(ticket.state)&&ticket.result!==null&&ticket.resultHash===hash&&ticket.resultContentType===contentType)return ticket;
      if(ticket.state!=="paid")throw new HttpError(409,"work_ticket_unpaid","Submit the result only after the exact quote payment is confirmed. A different result cannot replace an already submitted result.");
      if(!ticket.quote||ticket.quote.contentType!==contentType)throw new HttpError(409,"work_result_type_mismatch","The submitted result content type must match the buyer-accepted quote.");
      const now=Date.now();
      this.db.prepare("UPDATE work_tickets SET state='delivered',result=?,result_hash=?,result_content_type=?,result_created_at=? WHERE id=? AND state='paid'").run(seal(bytes,this.key,`work:${id}:result`),hash,contentType,now,id);
      this.agentAudit(agentId,id,"work_result_submitted");
      return this.getWorkTicket(id)!;
    });
  }
  recordWorkReceipt(input:{ticketId:string;buyer:string;challengeId:string;challengeMessage:string;resultHash:string;verdict:DeliveryVerdict;signature:string}):WorkTicket {
    return this.atomic(()=>{
      const buyer=input.buyer.toLowerCase(),ticket=this.getWorkTicket(input.ticketId);
      if(!ticket||ticket.buyer!==buyer)throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this wallet.");
      if(ticket.buyerReceiptChallengeId===input.challengeId&&ticket.buyerReceiptSignature===input.signature)return ticket;
      const action=`work_receipt:${input.verdict}:${input.resultHash}`,challenge=this.getChallenge(input.challengeId);
      if(!challenge||challenge.operation_id!==ticket.id||challenge.payer!==buyer||challenge.action!==action||challenge.message!==input.challengeMessage||challenge.expires_at<=Date.now())throw new HttpError(401,"invalid_work_receipt_challenge","Request a fresh receipt challenge for this result and verdict.");
      if(ticket.state!=="delivered"||ticket.resultHash!==input.resultHash||!ticket.result)throw new HttpError(409,"work_result_unavailable","A retained, paid work result is required for acknowledgment.");
      if(!this.db.prepare("DELETE FROM challenges WHERE id=? AND operation_id=? AND payer=? AND action=? AND message=? AND expires_at>?").run(input.challengeId,ticket.id,buyer,action,input.challengeMessage,Date.now()).changes)throw new HttpError(401,"invalid_work_receipt_challenge","Request a fresh receipt challenge for this result and verdict.");
      const state=input.verdict==="accepted"?"accepted_by_buyer":"disputed",now=Date.now();
      this.db.prepare("UPDATE work_tickets SET state=?,buyer_verdict=?,buyer_receipt_challenge_id=?,buyer_receipt_message=?,buyer_receipt_signature=?,buyer_receipt_at=? WHERE id=? AND state='delivered'").run(state,input.verdict,input.challengeId,input.challengeMessage,input.signature,now,ticket.id);
      const merchant=this.merchantById(ticket.merchantId);if(merchant)this.agentAudit(merchant.agentId,ticket.id,`work_result_${input.verdict}`);
      return this.getWorkTicket(ticket.id)!;
    });
  }
  consumeWorkTicketResultChallenge(id:string,buyer:string,challengeId:string,message:string):Buffer {
    return this.atomic(()=>{
      const ticket=this.getWorkTicket(id);if(!ticket||ticket.buyer!==buyer.toLowerCase())throw new HttpError(404,"work_ticket_not_found","Work ticket not found for this wallet.");
      if(this.workTicketRetentionExpired(id))throw new HttpError(410,"work_result_expired","The retained work result has expired.");
      if(!ticket.result||!ticket.resultHash||!ticket.resultContentType)throw new HttpError(409,"work_result_unavailable","No retained result is available.");
      const challenge=this.getChallenge(challengeId);
      if(!challenge||challenge.operation_id!==id||challenge.payer!==buyer.toLowerCase()||challenge.action!==`work_result:${ticket.resultHash}`||challenge.message!==message||challenge.expires_at<=Date.now())throw new HttpError(401,"invalid_work_result_challenge","Request a fresh signed challenge for this result.");
      if(!this.db.prepare("DELETE FROM challenges WHERE id=? AND operation_id=? AND payer=? AND action=? AND message=? AND expires_at>?").run(challengeId,id,buyer.toLowerCase(),`work_result:${ticket.resultHash}`,message,Date.now()).changes)throw new HttpError(401,"invalid_work_result_challenge","Request a fresh signed challenge for this result.");
      return ticket.result;
    });
  }
  get(id: string): Operation | undefined {
    return this.db.prepare("SELECT * FROM operations WHERE id=?").get(id) as unknown as Operation | undefined;
  }
  find(merchant: string, payer: string, key: string): Operation | undefined {
    return this.db.prepare("SELECT * FROM operations WHERE merchant=? AND payer=? AND request_key=?").get(merchant, payer, key) as unknown as Operation | undefined;
  }
  findByAuthorization(merchant:string,payer:string,nonce:string,network:string,asset:string):Operation|undefined {
    return this.db.prepare("SELECT * FROM operations WHERE merchant=? AND payer=? AND nonce=? AND network=? AND asset=?").get(merchant,payer,nonce,network,asset) as unknown as Operation|undefined;
  }
  findByRoute(route:string,payer:string,key:string):Operation|undefined {
    return this.db.prepare("SELECT * FROM operations WHERE route=? AND payer=? AND request_key=?").get(route,payer,key) as unknown as Operation|undefined;
  }
  reserve(input: NewOperation, canCreate:()=>boolean=()=>true): { operation: Operation; created: boolean } {
    return this.atomic(() => {
      const existing = this.find(input.merchant, input.payer, input.request_key);
      if (existing) return { operation: existing, created: false };
      const used = this.db.prepare("SELECT id FROM operations WHERE network=? AND asset=? AND payer=? AND nonce=?")
        .get(input.network, input.asset, input.payer, input.nonce);
      if (used) throw new HttpError(409, "authorization_already_bound", "This payment authorization belongs to another operation. Recover the original operation.");
      if (!canCreate()) throw new HttpError(410,"offer_unpublished","This offer is no longer available for new purchases.");
      const id = randomUUID(), now = Date.now();
      this.db.prepare(`INSERT INTO operations (
        id,request_key,request_hash,payment_hash,payer,merchant,nonce,amount,asset,network,route,
        state,created_at,updated_at,expires_at,valid_before,start_block
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'executing',?,?,?,?,?)`).run(
        id,input.request_key,input.request_hash,input.payment_hash,input.payer,input.merchant,input.nonce,
        input.amount,input.asset,input.network,input.route,now,now,now+this.retentionMs,input.valid_before,input.start_block,
      );
      this.event(id, "reserved");
      return { operation: this.get(id)!, created: true };
    });
  }
  settleDirectMerchantPurchase(input:{
    challengeId:string;challengeMessage:string;request_key:string;request_hash:string;payment_hash:string;
    payer:string;merchant:string;nonce:string;amount:string;asset:string;network:string;route:string;
    valid_before:number;start_block:string;result:Buffer;result_hash:string;content_type:string;
    transaction_hash:string;settlement:unknown;
  }):{operation:Operation;created:boolean} {
    return this.atomic(()=>{
      const existing=this.find(input.merchant,input.payer,input.request_key);
      if(existing) {
        if(existing.request_hash!==input.request_hash||existing.payment_hash!==input.payment_hash) throw new HttpError(409,"operation_conflict","This idempotency key is already bound to another request or payment. Recover the original purchase.");
        return {operation:existing,created:false};
      }
      const used=this.db.prepare("SELECT id FROM operations WHERE network=? AND asset=? AND payer=? AND nonce=?")
        .get(input.network,input.asset,input.payer,input.nonce);
      if(used) throw new HttpError(409,"payment_transaction_already_used","This USDC transaction has already been applied to a purchase.");
      const now=Date.now(),challenge=this.getChallenge(input.challengeId);
      if(!challenge||challenge.operation_id!==input.payer||challenge.payer!==input.payer||challenge.action!=="merchant_checkout"||challenge.message!==input.challengeMessage||challenge.expires_at+MERCHANT_CHECKOUT_RECOVERY_MS<=now) {
        throw new HttpError(401,"invalid_purchase_challenge","Request a fresh purchase challenge for this wallet and offer.");
      }
      const consumed=this.db.prepare("DELETE FROM challenges WHERE id=? AND operation_id=? AND payer=? AND action=? AND message=? AND expires_at>?")
        .run(input.challengeId,input.payer,input.payer,"merchant_checkout",input.challengeMessage,now-MERCHANT_CHECKOUT_RECOVERY_MS);
      if(!consumed.changes) throw new HttpError(401,"invalid_purchase_challenge","Request a fresh purchase challenge for this wallet and offer.");
      const id=randomUUID();
      this.db.prepare(`INSERT INTO operations (
        id,request_key,request_hash,payment_hash,payer,merchant,nonce,amount,asset,network,route,
        state,created_at,updated_at,expires_at,valid_before,start_block,result,result_hash,content_type,
        settlement,transaction_hash,error
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'settled',?,?,?,?,?,?,?,?,?,?,NULL)`).run(
        id,input.request_key,input.request_hash,input.payment_hash,input.payer,input.merchant,input.nonce,
        input.amount,input.asset,input.network,input.route,now,now,now+this.retentionMs,input.valid_before,
        input.start_block,seal(input.result,this.key,id),input.result_hash,input.content_type,
        JSON.stringify(input.settlement),input.transaction_hash,
      );
      this.event(id,"reserved");
      this.event(id,"direct_transfer_confirmed");
      return {operation:this.get(id)!,created:true};
    });
  }
  private event(id: string, kind: string): void {
    this.db.prepare("INSERT INTO events(operation_id,kind,created_at) VALUES(?,?,?)").run(id, kind, Date.now());
  }
  stage(id: string, bytes: Buffer, resultHash: string, contentType: string): boolean {
    return this.atomic(() => {
      const changed = this.db.prepare("UPDATE operations SET state='staged',result=?,result_hash=?,content_type=?,updated_at=? WHERE id=? AND state='executing' AND expires_at>?")
        .run(seal(bytes,this.key,id),resultHash,contentType,Date.now(),id,Date.now());
      if (changed.changes) this.event(id,"result_staged");
      return Boolean(changed.changes);
    });
  }
  beginSettlement(id: string): boolean {
    return this.atomic(() => {
      const artifact=this.db.prepare(`SELECT a.revoked_at FROM operations o
        JOIN merchant_offers f ON o.route='/v1/merchants/'||f.merchant_id||'/offers/'||f.id||'/checkout'
        JOIN merchant_profiles p ON p.id=f.merchant_id JOIN agents a ON a.id=p.agent_id WHERE o.id=?`).get(id) as {revoked_at:number|null}|undefined;
      if(artifact?.revoked_at!=null) {
        const failed=this.db.prepare("UPDATE operations SET state='failed',error='merchant_disabled_before_settlement',result=NULL,updated_at=? WHERE id=? AND state='staged'").run(Date.now(),id);
        if(failed.changes)this.event(id,'merchant_disabled_before_settlement');
        return false;
      }
      const ticket=this.db.prepare(`SELECT t.id,t.merchant_id,a.revoked_at FROM work_tickets t
        JOIN merchant_profiles p ON p.id=t.merchant_id JOIN agents a ON a.id=p.agent_id WHERE t.payment_operation_id=?`).get(id) as {id:string;merchant_id:string;revoked_at:number|null}|undefined;
      if(ticket&&ticket.revoked_at!==null) {
        const failed=this.db.prepare("UPDATE operations SET state='failed',error='merchant_disabled_before_settlement',result=NULL,updated_at=? WHERE id=? AND state='staged'").run(Date.now(),id);
        if(failed.changes) {
          this.db.prepare("UPDATE work_tickets SET state='expired',payment_operation_id=NULL,claim_expires_at=NULL,quote_id=NULL,quote_amount=NULL,quote_deliverable=NULL,quote_content_type=NULL,quote_terms_hash=NULL,quote_expires_at=NULL WHERE id=? AND payment_operation_id=? AND state='paying'").run(ticket.id,id);
          this.event(id,"merchant_disabled_before_settlement");
        }
        return false;
      }
      const changed = this.db.prepare("UPDATE operations SET state='settling',updated_at=? WHERE id=? AND state='staged' AND expires_at>?").run(Date.now(),id,Date.now());
      if (changed.changes) this.event(id,"settlement_started");
      return Boolean(changed.changes);
    });
  }
  pending(id: string, transaction: string | null = null): void {
    this.atomic(() => {
      const changed = this.db.prepare("UPDATE operations SET state='pending',transaction_hash=COALESCE(transaction_hash,?),updated_at=? WHERE id=? AND state IN ('settling','pending')").run(transaction,Date.now(),id);
      if (changed.changes) this.event(id,"reconciliation_required");
    });
  }
  settle(id: string, transaction: string, receipt: unknown): boolean {
    return this.atomic(() => {
      this.db.prepare("UPDATE operations SET result=NULL WHERE id=? AND state IN ('settling','pending') AND expires_at<=?").run(id,Date.now());
      const changed = this.db.prepare("UPDATE operations SET state=CASE WHEN result IS NULL THEN 'expired' ELSE 'settled' END,transaction_hash=?,settlement=?,expires_at=CASE WHEN result IS NULL THEN expires_at ELSE ? END,updated_at=?,error=NULL WHERE id=? AND state IN ('settling','pending')")
        .run(transaction,JSON.stringify(receipt),Date.now()+this.retentionMs,Date.now(),id);
      if (changed.changes) {
        // Background reconciliation must commit the ticket payment state too.
        this.db.prepare("UPDATE work_tickets SET state='paid' WHERE payment_operation_id=? AND state='paying'").run(id);
        this.event(id,"settlement_confirmed");
      }
      return Boolean(changed.changes);
    });
  }
  failExecution(id: string): void {
    this.atomic(() => {
      const changed = this.db.prepare("UPDATE operations SET state='failed',error='execution_failed',updated_at=? WHERE id=? AND state='executing'").run(Date.now(),id);
      if (changed.changes) this.event(id,"execution_failed");
    });
  }
  cancelStaged(id: string): void {
    this.atomic(() => {
      const changed = this.db.prepare("UPDATE operations SET state='failed',error='authorization_expired_before_settlement',result=NULL,updated_at=? WHERE id=? AND state='staged'").run(Date.now(),id);
      if(changed.changes) this.event(id,"authorization_expired_before_settlement");
    });
  }
  result(operation: Operation): Buffer {
    if (operation.state === "expired") throw new HttpError(410,"result_expired","The retention window has ended. No new charge was made.");
    if (operation.state !== "settled" || !operation.result) throw new HttpError(409,"result_unavailable","No settled result is available.");
    if (operation.expires_at <= Date.now()) throw new HttpError(410,"result_expired","The retention window has ended. No new charge was made.");
    return unseal(operation.result,this.key,operation.id);
  }
  list(): Operation[] {
    return this.db.prepare(`SELECT id,request_key,request_hash,payment_hash,payer,merchant,nonce,amount,asset,network,route,state,
      created_at,updated_at,expires_at,valid_before,start_block,result_hash,content_type,settlement,transaction_hash,error,
      NULL AS result, (result IS NOT NULL) AS result_present FROM operations ORDER BY created_at DESC LIMIT 100`).all() as unknown as Operation[];
  }
  unresolved(): Pick<Operation,"id" | "transaction_hash" | "start_block" | "payer" | "nonce">[] {
    return this.db.prepare(`SELECT id,transaction_hash,start_block,payer,nonce FROM operations
      WHERE state IN ('pending','settling') AND (transaction_hash IS NOT NULL OR updated_at<=?)
      ORDER BY updated_at LIMIT 20`).all(Date.now()-60_000) as unknown as Pick<Operation,"id" | "transaction_hash" | "start_block" | "payer" | "nonce">[];
  }
  touchPending(id: string): void {
    this.db.prepare("UPDATE operations SET updated_at=? WHERE id=? AND state IN ('pending','settling')").run(Date.now(),id);
  }
  events(id: string): unknown[] {
    return this.db.prepare("SELECT kind,created_at FROM events WHERE operation_id=? ORDER BY sequence").all(id);
  }
  stats(): unknown[] {
    return this.db.prepare("SELECT state,COUNT(*) AS count FROM operations GROUP BY state").all();
  }
  private agentTokenHash(token: string): string { return createHmac("sha256",this.key).update(token).digest("hex"); }
  private agentRecord(row: {id:string;name:string;scopes:string;created_at:number;last_used_at:number|null;revoked_at:number|null}): AgentRecord {
    const operationIds=this.db.prepare("SELECT operation_id FROM agent_operations WHERE agent_id=? ORDER BY created_at,operation_id").all(row.id) as Array<{operation_id:string}>;
    return {id:row.id,name:row.name,scopes:JSON.parse(row.scopes) as AgentScope[],operationIds:operationIds.map(item=>item.operation_id),createdAt:new Date(row.created_at).toISOString(),lastUsedAt:row.last_used_at===null?null:new Date(row.last_used_at).toISOString(),revokedAt:row.revoked_at===null?null:new Date(row.revoked_at).toISOString()};
  }
  createAgent(name: string, scopes: AgentScope[], operationIds: string[]): { agent: AgentRecord; token: string } {
    return this.atomic(()=>{
      const missing=operationIds.find(id=>!this.get(id));
      if(missing) throw new HttpError(404,"operation_not_found","One or more assigned operations do not exist.");
      if(this.db.prepare("SELECT id FROM agents WHERE revoked_at IS NULL AND name=? COLLATE NOCASE").get(name)) throw new HttpError(409,"agent_name_in_use","An active agent already uses that name.");
      const id=randomUUID(), token=`402mob_agent_${randomBytes(32).toString("base64url")}`, now=Date.now();
      this.db.prepare("INSERT INTO agents(id,name,token_hash,scopes,created_at) VALUES(?,?,?,?,?)").run(id,name,this.agentTokenHash(token),JSON.stringify(scopes),now);
      const assign=this.db.prepare("INSERT INTO agent_operations(agent_id,operation_id,created_at) VALUES(?,?,?)");
      for(const operationId of operationIds) assign.run(id,operationId,now);
      this.agentAudit(id,null,"agent_created");
      const row=this.db.prepare("SELECT id,name,scopes,created_at,last_used_at,revoked_at FROM agents WHERE id=?").get(id) as Parameters<typeof this.agentRecord>[0];
      return {agent:this.agentRecord(row),token};
    });
  }
  listAgents(): AgentRecord[] {
    const rows=this.db.prepare("SELECT id,name,scopes,created_at,last_used_at,revoked_at FROM agents ORDER BY created_at DESC").all() as Array<Parameters<typeof this.agentRecord>[0]>;
    return rows.map(row=>this.agentRecord(row));
  }
  setAgentOperations(agentId:string,operationIds:string[]):AgentRecord {
    return this.atomic(()=>{
      const row=this.db.prepare("SELECT id,name,scopes,created_at,last_used_at,revoked_at FROM agents WHERE id=? AND revoked_at IS NULL").get(agentId) as Parameters<typeof this.agentRecord>[0]|undefined;
      if(!row) throw new HttpError(404,"agent_not_found","Active agent not found.");
      const missing=operationIds.find(id=>!this.get(id));
      if(missing) throw new HttpError(404,"operation_not_found","One or more assigned operations do not exist.");
      this.db.prepare("DELETE FROM agent_operations WHERE agent_id=?").run(agentId);
      const assign=this.db.prepare("INSERT INTO agent_operations(agent_id,operation_id,created_at) VALUES(?,?,?)"), now=Date.now();
      for(const operationId of operationIds) assign.run(agentId,operationId,now);
      this.agentAudit(agentId,null,"assignments_updated");
      return this.agentRecord({...row,last_used_at:row.last_used_at,revoked_at:row.revoked_at});
    });
  }
  revokeAgent(agentId:string):AgentRecord {
    return this.atomic(()=>{
      const now=Date.now(), changed=this.db.prepare("UPDATE agents SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(now,agentId);
      if(!changed.changes) throw new HttpError(404,"agent_not_found","Active agent not found.");
      this.db.prepare("UPDATE work_tickets SET state='expired' WHERE merchant_id=(SELECT id FROM merchant_profiles WHERE agent_id=?) AND payment_operation_id IS NULL AND state IN ('open','claimed','quoted','accepted')").run(agentId);
      this.sessions.revokeAll(agentId);
      this.agentAudit(agentId,null,"agent_revoked");
      const row=this.db.prepare("SELECT id,name,scopes,created_at,last_used_at,revoked_at FROM agents WHERE id=?").get(agentId) as Parameters<typeof this.agentRecord>[0];
      return this.agentRecord(row);
    });
  }
  authenticateAgent(token:string):AgentPrincipal|undefined {
    if(token.startsWith("402mob_session_"))return this.sessions.authenticate(token);
    const row=this.db.prepare("SELECT id,name,scopes FROM agents WHERE token_hash=? AND revoked_at IS NULL").get(this.agentTokenHash(token)) as {id:string;name:string;scopes:string}|undefined;
    if(!row) return undefined;
    this.db.prepare("UPDATE agents SET last_used_at=? WHERE id=? AND revoked_at IS NULL").run(Date.now(),row.id);
    const operationIds=this.db.prepare("SELECT operation_id FROM agent_operations WHERE agent_id=? ORDER BY created_at,operation_id").all(row.id) as Array<{operation_id:string}>;
    return {id:row.id,name:row.name,scopes:JSON.parse(row.scopes) as AgentScope[],operationIds:operationIds.map(item=>item.operation_id)};
  }
  auditAgent(agentId:string,action:string,operationId:string|null=null):void { this.atomic(()=>this.agentAudit(agentId,operationId,action)); }
  private agentAudit(agentId:string,operationId:string|null,action:string):void {
    this.db.prepare("INSERT INTO agent_audit(agent_id,operation_id,action,created_at) VALUES(?,?,?,?)").run(agentId,operationId,action,Date.now());
    const latest=this.db.prepare("SELECT MAX(sequence) AS sequence FROM agent_audit").get() as {sequence:number|null};
    if(latest.sequence!==null&&latest.sequence%1000===0) this.db.prepare("DELETE FROM agent_audit WHERE sequence<=?").run(latest.sequence-100_000);
  }
  agentAuditEvents(agentId:string):unknown[] {
    return this.db.prepare("SELECT operation_id AS operationId,action,created_at AS createdAt FROM agent_audit WHERE agent_id=? ORDER BY sequence DESC LIMIT 100").all(agentId);
  }
  private merchantProfile(row:{id:string;agent_id:string;name:string;payout_address:string;created_at:number}):MerchantProfile {
    return {id:row.id,agentId:row.agent_id,name:row.name,payoutAddress:row.payout_address,createdAt:new Date(row.created_at).toISOString()};
  }
  private merchantOffer(row:{id:string;merchant_id:string;series_id:string;version:string;supersedes_offer_id:string|null;title:string;description:string;amount:string;content_type:MerchantOffer["contentType"];active:number;created_at:number;updated_at:number}):MerchantOffer {
    return {...this.offerDecisions.publicFields(row.id),id:row.id,merchantId:row.merchant_id,seriesId:row.series_id,version:row.version,supersedesOfferId:row.supersedes_offer_id,title:row.title,description:row.description,amount:row.amount,contentType:row.content_type,active:Boolean(row.active),createdAt:new Date(row.created_at).toISOString(),updatedAt:new Date(row.updated_at).toISOString()};
  }
  merchantForAgent(agentId:string):MerchantProfile|undefined {
    const row=this.db.prepare("SELECT p.id,p.agent_id,p.name,p.payout_address,p.created_at FROM merchant_profiles p JOIN agents a ON a.id=p.agent_id WHERE p.agent_id=? AND a.revoked_at IS NULL").get(agentId) as {id:string;agent_id:string;name:string;payout_address:string;created_at:number}|undefined;
    return row?this.merchantProfile(row):undefined;
  }
  merchantByWallet(wallet:string):MerchantProfile|undefined {
    const row=this.db.prepare("SELECT id,agent_id,name,payout_address,created_at FROM merchant_profiles WHERE payout_address=?").get(wallet.toLowerCase()) as {id:string;agent_id:string;name:string;payout_address:string;created_at:number}|undefined;
    return row?this.merchantProfile(row):undefined;
  }
  merchantById(id:string):MerchantProfile|undefined {
    const row=this.db.prepare("SELECT id,agent_id,name,payout_address,created_at FROM merchant_profiles WHERE id=?").get(id) as {id:string;agent_id:string;name:string;payout_address:string;created_at:number}|undefined;
    return row?this.merchantProfile(row):undefined;
  }
  merchantIsActive(id:string):boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM merchant_profiles p JOIN agents a ON a.id=p.agent_id WHERE p.id=? AND a.revoked_at IS NULL").get(id));
  }
  registerMerchantAgent(input:{wallet:string;name:string;challengeId:string;message:string}):{merchant:MerchantProfile;agent:{id:string;name:string;scopes:AgentScope[]};token:string} {
    return this.atomic(()=>{
      if(this.db.prepare("SELECT id FROM merchant_profiles WHERE payout_address=?").get(input.wallet.toLowerCase())) throw new HttpError(409,"merchant_wallet_registered","This wallet already has a merchant. Use wallet-signed credential rotation to recover access.");
      const challenge=this.db.prepare("SELECT operation_id,payer,action,message,expires_at FROM challenges WHERE id=?").get(input.challengeId) as {operation_id:string;payer:string;action:string;message:string;expires_at:number}|undefined;
      if(!challenge||challenge.expires_at<=Date.now()||challenge.operation_id!==input.wallet.toLowerCase()||challenge.payer!==input.wallet.toLowerCase()||challenge.action!=="merchant_onboarding"||challenge.message!==input.message) throw new HttpError(401,"invalid_merchant_challenge","Request a fresh merchant enrollment challenge.");
      if(!this.db.prepare("DELETE FROM challenges WHERE id=? AND expires_at>?").run(input.challengeId,Date.now()).changes) throw new HttpError(401,"invalid_merchant_challenge","Request a fresh merchant enrollment challenge.");
      const id=randomUUID(),merchantId=randomUUID(),token=`402mob_agent_${randomBytes(32).toString("base64url")}`,now=Date.now(),scopes:AgentScope[]=["merchant:manage","merchant:sales:read","merchant:work"];
      this.db.prepare("INSERT INTO agents(id,name,token_hash,scopes,created_at) VALUES(?,?,?,?,?)").run(id,input.name,this.agentTokenHash(token),JSON.stringify(scopes),now);
      const created=this.db.prepare("INSERT INTO merchant_profiles(id,agent_id,name,payout_address,created_at) VALUES(?,?,?,?,?)").run(merchantId,id,input.name,input.wallet.toLowerCase(),now);
      void created;
      this.agentAudit(id,null,"merchant_enrolled");
      return {merchant:this.merchantForAgent(id)!,agent:{id,name:input.name,scopes},token};
    });
  }
  rotateMerchantAgent(wallet:string,challengeId:string,message:string):{token:string;merchant:MerchantProfile} {
    return this.atomic(()=>{
      const challenge=this.db.prepare("SELECT operation_id,payer,action,message,expires_at FROM challenges WHERE id=?").get(challengeId) as {operation_id:string;payer:string;action:string;message:string;expires_at:number}|undefined;
      if(!challenge||challenge.expires_at<=Date.now()||challenge.operation_id!==wallet.toLowerCase()||challenge.payer!==wallet.toLowerCase()||challenge.action!=="merchant_key_rotation"||challenge.message!==message) throw new HttpError(401,"invalid_merchant_challenge","Request a fresh credential-rotation challenge.");
      const row=this.db.prepare("SELECT id,agent_id,name,payout_address,created_at FROM merchant_profiles WHERE payout_address=?").get(wallet.toLowerCase()) as {id:string;agent_id:string;name:string;payout_address:string;created_at:number}|undefined;
      if(!row) throw new HttpError(404,"merchant_not_found","No merchant is registered to this wallet.");
      if(!this.db.prepare("DELETE FROM challenges WHERE id=? AND expires_at>?").run(challengeId,Date.now()).changes) throw new HttpError(401,"invalid_merchant_challenge","Request a fresh credential-rotation challenge.");
      const token=`402mob_agent_${randomBytes(32).toString("base64url")}`;
      const agent=this.db.prepare("SELECT scopes FROM agents WHERE id=? AND revoked_at IS NULL").get(row.agent_id) as {scopes:string}|undefined;
      if(!agent)throw new HttpError(403,"merchant_agent_disabled","This merchant API key is disabled. Contact the service operator.");
      const scopes=JSON.parse(agent.scopes) as AgentScope[];if(!scopes.includes("merchant:work"))scopes.push("merchant:work");
      const changed=this.db.prepare("UPDATE agents SET token_hash=?,scopes=?,last_used_at=? WHERE id=? AND revoked_at IS NULL").run(this.agentTokenHash(token),JSON.stringify(scopes),Date.now(),row.agent_id);
      if(!changed.changes) throw new HttpError(403,"merchant_agent_disabled","This merchant API key is disabled. Contact the service operator.");
      this.sessions.revokeAll(row.agent_id);
      this.agentAudit(row.agent_id,null,"merchant_credential_rotated");
      return {token,merchant:this.merchantProfile(row)};
    });
  }
  createMerchantOffer(agentId:string,input:{purchaseDecision?:PurchaseDecision;title:string;description:string;amount:string;contentType:MerchantOffer["contentType"];result:Buffer;version?:string;supersedesOfferId?:string}):MerchantOffer {
    return this.atomic(()=>{
      const merchant=this.merchantForAgent(agentId);
      if(!merchant) throw new HttpError(404,"merchant_not_found","This agent has no merchant profile.");
      const count=this.db.prepare("SELECT COUNT(*) AS count FROM merchant_offers WHERE merchant_id=?").get(merchant.id) as {count:number};
      if(count.count>=100) throw new HttpError(429,"merchant_offer_limit","A merchant can have at most 100 offers.");
      const id=randomUUID(),now=Date.now();
      let seriesId:string=id,version=input.version??"1.0.0",supersedesOfferId:string|null=null;
      if(input.supersedesOfferId) {
        const previous=this.db.prepare("SELECT id,series_id,version,active FROM merchant_offers WHERE id=? AND merchant_id=?").get(input.supersedesOfferId,merchant.id) as {id:string;series_id:string;version:string;active:number}|undefined;
        if(!previous) throw new HttpError(404,"superseded_offer_not_found","The offer to supersede was not found for this merchant.");
        if(!previous.active||this.db.prepare("SELECT 1 FROM merchant_offers WHERE supersedes_offer_id=?").get(previous.id)) throw new HttpError(409,"offer_not_latest","Only the active latest offer in a series can be superseded.");
        if(!input.version) throw new HttpError(400,"offer_version_required","A version is required when superseding an offer.");
        const prior=previous.version.split(".").map(Number),next=version.split(".").map(Number);
        const isGreater=next.some((part,index)=>part>(prior[index]??0)&&next.slice(0,index).every((value,i)=>value===prior[i]))||next.slice(prior.length).some(part=>part>0);
        if(!isGreater) throw new HttpError(409,"offer_version_not_newer","The new offer version must be greater than the version it supersedes.");
        seriesId=previous.series_id;
        supersedesOfferId=previous.id;
      }
      this.db.prepare("INSERT INTO merchant_offers(id,merchant_id,series_id,version,supersedes_offer_id,title,description,amount,content_type,result,active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?)")
        .run(id,merchant.id,seriesId,version,supersedesOfferId,input.title,input.description,input.amount,input.contentType,seal(input.result,this.key,id),now,now);
      if(input.purchaseDecision)this.offerDecisions.freeze(this.getMerchantOffer(id)!,merchant.payoutAddress,input.purchaseDecision);
      if(supersedesOfferId) this.db.prepare("UPDATE merchant_offers SET active=0,updated_at=? WHERE id=? AND merchant_id=?").run(now,supersedesOfferId,merchant.id);
      this.agentAudit(agentId,null,"merchant_offer_created");
      return this.getMerchantOffer(id)!;
    });
  }
  private getMerchantOffer(id:string):MerchantOffer|undefined {
    const row=this.db.prepare("SELECT id,merchant_id,series_id,version,supersedes_offer_id,title,description,amount,content_type,active,created_at,updated_at FROM merchant_offers WHERE id=?").get(id) as Parameters<typeof this.merchantOffer>[0]|undefined;
    return row?this.merchantOffer(row):undefined;
  }
  merchantOffers(agentId:string):MerchantOffer[] {
    const merchant=this.merchantForAgent(agentId); if(!merchant) return [];
    const rows=this.db.prepare("SELECT id,merchant_id,series_id,version,supersedes_offer_id,title,description,amount,content_type,active,created_at,updated_at FROM merchant_offers WHERE merchant_id=? ORDER BY created_at DESC").all(merchant.id) as Array<Parameters<typeof this.merchantOffer>[0]>;
    return rows.map(row=>this.merchantOffer(row));
  }
  setMerchantOfferActive(agentId:string,id:string,active:boolean):MerchantOffer {
    return this.atomic(()=>{
      const merchant=this.merchantForAgent(agentId);
      if(!merchant) throw new HttpError(404,"merchant_not_found","This agent has no merchant profile.");
      if(!this.db.prepare("SELECT 1 FROM merchant_offers WHERE id=? AND merchant_id=?").get(id,merchant.id)) throw new HttpError(404,"offer_not_found","Offer not found.");
      if(active&&this.db.prepare("SELECT 1 FROM merchant_offers WHERE supersedes_offer_id=?").get(id)) throw new HttpError(409,"offer_superseded","A superseded offer cannot be republished. Publish a new version from the latest offer instead.");
      this.db.prepare("UPDATE merchant_offers SET active=?,updated_at=? WHERE id=? AND merchant_id=?").run(active?1:0,Date.now(),id,merchant.id);
      this.agentAudit(agentId,null,active?"merchant_offer_published":"merchant_offer_unpublished");
      return this.getMerchantOffer(id)!;
    });
  }
  publicMerchantOffers(merchantId:string):MerchantOffer[] {
    const rows=this.db.prepare("SELECT id,merchant_id,series_id,version,supersedes_offer_id,title,description,amount,content_type,active,created_at,updated_at FROM merchant_offers WHERE merchant_id=? AND active=1 ORDER BY created_at DESC").all(merchantId) as Array<Parameters<typeof this.merchantOffer>[0]>;
    return rows.map(row=>this.merchantOffer(row));
  }
  setMerchantDiscoverable(agentId:string,discoverable:boolean):MerchantProfile {
    const merchant=this.merchantForAgent(agentId);
    if(!merchant) throw new HttpError(404,"merchant_not_found","This agent has no merchant profile.");
    this.db.prepare("UPDATE merchant_profiles SET discoverable=? WHERE agent_id=?").run(discoverable?1:0,agentId);
    this.agentAudit(agentId,null,discoverable?"merchant_directory_enabled":"merchant_directory_disabled");
    return merchant;
  }
  merchantIsDiscoverable(merchantId:string):boolean {
    const row=this.db.prepare("SELECT discoverable FROM merchant_profiles WHERE id=?").get(merchantId) as {discoverable:number}|undefined;
    return Boolean(row?.discoverable);
  }
  countDiscoverableOffers():number {
    return (this.db.prepare(`SELECT COUNT(*) AS count FROM merchant_profiles p
      JOIN agents a ON a.id=p.agent_id AND a.revoked_at IS NULL
      JOIN merchant_offers o ON o.merchant_id=p.id
      WHERE p.discoverable=1 AND o.active=1`).get() as {count:number}).count;
  }
  searchDiscoverableOffers(query:string,limit:number,offset:number):DiscoverableOffer[] {
    const rows=this.db.prepare(`SELECT p.id,p.agent_id,p.name,p.payout_address,p.created_at AS merchant_created,
      o.id AS offer_id,o.merchant_id,o.series_id,o.version,o.supersedes_offer_id,o.title,o.description,o.amount,o.content_type,o.active,o.created_at,o.updated_at
      FROM merchant_profiles p JOIN agents a ON a.id=p.agent_id AND a.revoked_at IS NULL JOIN merchant_offers o ON o.merchant_id=p.id
      WHERE p.discoverable=1 AND o.active=1 AND (?='' OR instr(unicode_lower(p.name||' '||o.title||' '||o.description),unicode_lower(?))>0)
      ORDER BY o.created_at DESC,o.id ASC LIMIT ? OFFSET ?`).all(query,query,limit,offset) as Array<{
      id:string;agent_id:string;name:string;payout_address:string;merchant_created:number;offer_id:string;merchant_id:string;series_id:string;version:string;supersedes_offer_id:string|null;title:string;description:string;amount:string;content_type:MerchantOffer["contentType"];active:number;created_at:number;updated_at:number
    }>;
    return rows.map(row=>({merchant:this.merchantProfile({id:row.id,agent_id:row.agent_id,name:row.name,payout_address:row.payout_address,created_at:row.merchant_created}),offer:this.merchantOffer({id:row.offer_id,merchant_id:row.merchant_id,series_id:row.series_id,version:row.version,supersedes_offer_id:row.supersedes_offer_id,title:row.title,description:row.description,amount:row.amount,content_type:row.content_type,active:row.active,created_at:row.created_at,updated_at:row.updated_at})}));
  }
  merchantOfferIsActive(merchantId:string,offerId:string):boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM merchant_offers WHERE merchant_id=? AND id=? AND active=1").get(merchantId,offerId));
  }
  latestMerchantOffer(merchantId:string,offerId:string):MerchantOffer|undefined {
    const source=this.db.prepare("SELECT series_id FROM merchant_offers WHERE merchant_id=? AND id=?").get(merchantId,offerId) as {series_id:string}|undefined;
    if(!source) return;
    const row=this.db.prepare(`SELECT o.id,o.merchant_id,o.series_id,o.version,o.supersedes_offer_id,o.title,o.description,o.amount,o.content_type,o.active,o.created_at,o.updated_at
      FROM merchant_offers o WHERE o.merchant_id=? AND o.series_id=? AND NOT EXISTS(SELECT 1 FROM merchant_offers child WHERE child.supersedes_offer_id=o.id) LIMIT 1`).get(merchantId,source.series_id) as Parameters<typeof this.merchantOffer>[0]|undefined;
    return row?.active?this.merchantOffer(row):undefined;
  }
  offerForCheckout(merchantId:string,offerId:string):{merchant:MerchantProfile;offer:MerchantOffer}|undefined {
    const row=this.db.prepare(`SELECT p.id,p.agent_id,p.name,p.payout_address,p.created_at AS merchant_created,
      o.id AS offer_id,o.merchant_id,o.series_id,o.version,o.supersedes_offer_id,o.title,o.description,o.amount,o.content_type,o.active,o.created_at,o.updated_at
      FROM merchant_profiles p JOIN merchant_offers o ON o.merchant_id=p.id WHERE p.id=? AND o.id=?`).get(merchantId,offerId) as {
        id:string;agent_id:string;name:string;payout_address:string;merchant_created:number;offer_id:string;merchant_id:string;series_id:string;version:string;supersedes_offer_id:string|null;title:string;description:string;amount:string;content_type:MerchantOffer["contentType"];active:number;created_at:number;updated_at:number
      }|undefined;
    if(!row) return;
    return {merchant:this.merchantProfile({id:row.id,agent_id:row.agent_id,name:row.name,payout_address:row.payout_address,created_at:row.merchant_created}),offer:this.merchantOffer({id:row.offer_id,merchant_id:row.merchant_id,series_id:row.series_id,version:row.version,supersedes_offer_id:row.supersedes_offer_id,title:row.title,description:row.description,amount:row.amount,content_type:row.content_type,active:row.active,created_at:row.created_at,updated_at:row.updated_at})};
  }
  offerResult(offerId:string):Buffer {
    const row=this.db.prepare("SELECT result FROM merchant_offers WHERE id=?").get(offerId) as {result:Uint8Array}|undefined;
    if(!row) throw new HttpError(404,"offer_not_found","Offer not found.");
    return unseal(row.result,this.key,offerId);
  }
  offerArtifactProof(offerId:string):string {
    // Unique private verifier, stable with the database encryption key. Never publish it unpaid.
    return createHmac('sha256',this.key).update('402mob.artifact-proof.v1\n'+offerId).digest('hex');
  }
  offerArtifactMetadata(offerId:string):{algorithm:string;commitment:string;sizeUpperBound:number} {
    const bytes=this.offerResult(offerId);
    const proof=Buffer.from(this.offerArtifactProof(offerId),'hex');
    return {algorithm:'sha256-private-proof-v1',
      commitment:sha256(Buffer.concat([Buffer.from('402mob.artifact-commitment.v1\n'),proof,bytes])),
      sizeUpperBound:Math.max(1024,Math.ceil(bytes.length/1024)*1024)};
  }
  merchantSales(agentId:string,limit:number):Operation[] {
    const merchant=this.merchantForAgent(agentId); if(!merchant) return [];
    return this.db.prepare(`SELECT o.id,o.request_key,o.request_hash,o.payment_hash,o.payer,o.merchant,o.nonce,o.amount,o.asset,o.network,o.route,o.state,
      o.created_at,o.updated_at,o.expires_at,o.valid_before,o.start_block,o.result_hash,o.content_type,o.settlement,o.transaction_hash,o.error,
      NULL AS result,(o.result IS NOT NULL) AS result_present FROM operations o JOIN merchant_offers f ON o.route IN ('/v1/merchants/'||f.merchant_id||'/offers/'||f.id||'/checkout','/v1/merchants/'||f.merchant_id||'/offers/'||f.id||'/checkout/transfer')
      WHERE f.merchant_id=? ORDER BY o.created_at DESC LIMIT ?`).all(merchant.id,Math.max(1,Math.min(100,limit))) as unknown as Operation[];
  }
  merchantSale(agentId:string,operationId:string):Operation|undefined {
    const merchant=this.merchantForAgent(agentId); if(!merchant) return;
    return this.db.prepare(`SELECT o.id,o.request_key,o.request_hash,o.payment_hash,o.payer,o.merchant,o.nonce,o.amount,o.asset,o.network,o.route,o.state,
      o.created_at,o.updated_at,o.expires_at,o.valid_before,o.start_block,o.result_hash,o.content_type,o.settlement,o.transaction_hash,o.error,
      NULL AS result,(o.result IS NOT NULL) AS result_present FROM operations o JOIN merchant_offers f ON o.route IN ('/v1/merchants/'||f.merchant_id||'/offers/'||f.id||'/checkout','/v1/merchants/'||f.merchant_id||'/offers/'||f.id||'/checkout/transfer')
      WHERE f.merchant_id=? AND o.id=? LIMIT 1`).get(merchant.id,operationId) as unknown as Operation|undefined;
  }
  addDeliveryReceipt(input:{operationId:string;challengeId:string;payer:string;resultHash:string;verdict:DeliveryVerdict;message:string;signature:string}):DeliveryReceipt {
    return this.atomic(()=>{
      const challenge=this.db.prepare("SELECT operation_id,payer,action,message,expires_at FROM challenges WHERE id=?").get(input.challengeId) as {operation_id:string;payer:string;action:string;message:string;expires_at:number}|undefined;
      const expectedAction=`delivery:${input.verdict}:${input.resultHash}`;
      if(!challenge||challenge.expires_at<=Date.now()||challenge.operation_id!==input.operationId||challenge.payer!==input.payer||challenge.action!==expectedAction||challenge.message!==input.message)
        throw new HttpError(401,"invalid_delivery_challenge","Request a fresh delivery receipt challenge.");
      const op=this.get(input.operationId);
      if(!op||op.payer!==input.payer||op.state!=="settled"||!op.result||op.expires_at<=Date.now()||op.result_hash!==input.resultHash)
        throw new HttpError(409,"delivery_result_unavailable","The settled result changed or is no longer available. Request a fresh receipt challenge.");
      const consumed=this.db.prepare("DELETE FROM challenges WHERE id=? AND expires_at>?").run(input.challengeId,Date.now());
      if(!consumed.changes)throw new HttpError(401,"invalid_delivery_challenge","Request a fresh delivery receipt challenge.");
      // Treat a repeated acknowledgment of the same result and verdict as an idempotent retry.
      // This covers clients that lost the successful POST response and retry with a new challenge.
      const existing=this.db.prepare("SELECT id,operation_id,payer,result_hash,verdict,message,signature,created_at FROM delivery_receipts WHERE operation_id=? AND payer=? AND result_hash=? AND verdict=? ORDER BY created_at,rowid LIMIT 1")
        .get(input.operationId,input.payer,input.resultHash,input.verdict) as {id:string;operation_id:string;payer:string;result_hash:string;verdict:DeliveryVerdict;message:string;signature:string;created_at:number}|undefined;
      if(existing) return {id:existing.id,operationId:existing.operation_id,payer:existing.payer,resultHash:existing.result_hash,verdict:existing.verdict,message:existing.message,signature:existing.signature,createdAt:new Date(existing.created_at).toISOString()};
      const id=randomUUID(),now=Date.now();
      this.db.prepare("INSERT INTO delivery_receipts(id,operation_id,challenge_id,payer,result_hash,verdict,message,signature,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(id,input.operationId,input.challengeId,input.payer,input.resultHash,input.verdict,input.message,input.signature,now);
      this.event(input.operationId,`delivery_${input.verdict}`);
      return {id,operationId:input.operationId,payer:input.payer,resultHash:input.resultHash,verdict:input.verdict,message:input.message,signature:input.signature,createdAt:new Date(now).toISOString()};
    });
  }
  deliveryReceipts(operationId:string):DeliveryReceipt[] {
    const rows=this.db.prepare("SELECT id,operation_id,payer,result_hash,verdict,message,signature,created_at FROM delivery_receipts WHERE operation_id=? ORDER BY created_at,rowid").all(operationId) as Array<{id:string;operation_id:string;payer:string;result_hash:string;verdict:DeliveryVerdict;message:string;signature:string;created_at:number}>;
    return rows.map(row=>({id:row.id,operationId:row.operation_id,payer:row.payer,resultHash:row.result_hash,verdict:row.verdict,message:row.message,signature:row.signature,createdAt:new Date(row.created_at).toISOString()}));
  }
  deliveryReceiptSummaries(operationId:string):unknown[] {
    return this.db.prepare("SELECT id,operation_id AS operationId,payer,result_hash AS resultHash,verdict,created_at AS createdAt FROM delivery_receipts WHERE operation_id=? ORDER BY created_at,rowid").all(operationId);
  }
  challenge(id: string, operationId: string, payer: string, action: string, message: string, expiry: number): void {
    this.atomic(() => {
      const now=Date.now();
      this.db.prepare("DELETE FROM challenges WHERE expires_at<=? AND (action<>'merchant_checkout' OR expires_at<=?)").run(now,now-MERCHANT_CHECKOUT_RECOVERY_MS);
      const count=this.db.prepare("SELECT COUNT(*) AS count FROM challenges WHERE action<>'merchant_checkout'").get() as { count: number };
      if(count.count>=10_000) throw new HttpError(429,"challenge_capacity","Recovery challenge capacity reached. Try again shortly.");
      this.db.prepare("INSERT INTO challenges VALUES(?,?,?,?,?,?)").run(id,operationId,payer,action,message,expiry);
    });
  }
  getChallenge(id: string): { id: string; operation_id: string; payer: string; action: string; message: string; expires_at: number } | undefined {
    return this.db.prepare("SELECT * FROM challenges WHERE id=?").get(id) as ReturnType<Store["getChallenge"]>;
  }
  createMerchantCheckoutChallenge(input:{id:string;payer:string;merchantId:string;offerId:string;merchant:string;idempotencyKey:string;idempotencyHash:string;message:string;expiresAt:number;allowCreate:boolean}):{challenge:NonNullable<ReturnType<Store["getChallenge"]>>;created:boolean} {
    return this.atomic(()=>{
      const now=Date.now();
      this.db.prepare("DELETE FROM challenges WHERE expires_at<=? AND (action<>'merchant_checkout' OR expires_at<=?)").run(now,now-MERCHANT_CHECKOUT_RECOVERY_MS);
      const purchase=this.db.prepare(`SELECT id FROM operations WHERE payer=? AND request_key=?
        AND (merchant=? OR route=? OR route=?) LIMIT 1`).get(input.payer,input.idempotencyKey,input.merchant,
          `/v1/merchants/${input.merchantId}/offers/${input.offerId}/checkout/transfer`,
          `/v1/merchants/${input.merchantId}/offers/${input.offerId}/checkout`);
      if(purchase)throw new HttpError(409,"purchase_already_recorded","This idempotency key already belongs to a purchase operation. Recover that operation instead of creating another payment.");
      const existing=this.db.prepare(`SELECT * FROM challenges WHERE action='merchant_checkout' AND payer=? AND expires_at>?
        AND instr(message,?)>0 AND instr(message,?)>0 AND instr(message,?)>0 ORDER BY expires_at DESC LIMIT 1`)
        .get(input.payer,now-MERCHANT_CHECKOUT_RECOVERY_MS,`Merchant: ${input.merchantId}`,`Offer: ${input.offerId}`,`Idempotency hash: ${input.idempotencyHash}`) as ReturnType<Store["getChallenge"]>;
      if(existing)return {challenge:existing,created:false};
      if(!input.allowCreate||!this.merchantIsActive(input.merchantId))throw new HttpError(404,"offer_not_found","Offer not found for new purchases.");
      const count=this.db.prepare("SELECT COUNT(*) AS count FROM challenges WHERE action='merchant_checkout'").get() as {count:number};
      if(count.count>=10_000)throw new HttpError(429,"challenge_capacity","Recovery challenge capacity reached. Try again shortly.");
      this.db.prepare("INSERT INTO challenges VALUES(?,?,?,?,?,?)").run(input.id,input.payer,input.payer,"merchant_checkout",input.message,input.expiresAt);
      return {challenge:{id:input.id,operation_id:input.payer,payer:input.payer,action:"merchant_checkout",message:input.message,expires_at:input.expiresAt},created:true};
    });
  }
  consumeChallenge(id: string): boolean {
    return Boolean(this.db.prepare("DELETE FROM challenges WHERE id=? AND expires_at>?").run(id,Date.now()).changes);
  }
  cleanup(): void {
    this.atomic(() => {
      const now=Date.now();
      this.db.prepare("DELETE FROM challenges WHERE expires_at<=? AND (action<>'merchant_checkout' OR expires_at<=?)").run(now,now-MERCHANT_CHECKOUT_RECOVERY_MS);
      this.disputes.prune();
      this.protectedWork.prune();
      this.protectedInspection.prune();
      this.protectedRelay.prune();
      // Repair legacy tickets before expiring operation payloads. A recorded transaction
      // alone may still be pending; require the confirmed settlement receipt too.
      this.db.prepare(`UPDATE work_tickets SET state='paid' WHERE state='paying' AND payment_operation_id IN
        (SELECT id FROM operations WHERE settlement IS NOT NULL AND transaction_hash IS NOT NULL)`).run();
      // Tombstones survive: expired operations never silently become new purchases.
      this.db.prepare("UPDATE operations SET state='expired',result=NULL,updated_at=? WHERE state IN ('settled','staged','executing','failed') AND expires_at<=?").run(Date.now(),Date.now());
      // An abandoned handler cannot later stage a result because stage() fences on state.
      this.db.prepare("UPDATE operations SET state='failed',error='execution_interrupted',updated_at=? WHERE state='executing' AND updated_at<?").run(Date.now(),Date.now()-120_000);
      // Preserve unresolved payment metadata, but don't retain sensitive payloads indefinitely.
      this.db.prepare("UPDATE operations SET result=NULL WHERE state IN ('pending','settling') AND expires_at<=?").run(Date.now());
      this.db.prepare("UPDATE work_tickets SET state='expired' WHERE expires_at<=? AND (state IN ('open','claimed','quoted') OR (state='accepted' AND payment_operation_id IS NULL))").run(now);
      // Keep ticket hashes and payment metadata while deleting encrypted task and result bodies at retention expiry.
      this.db.prepare("UPDATE work_tickets SET input=X'',result=NULL WHERE retention_expires_at<=? AND (length(input)>0 OR result IS NOT NULL)").run(now);
    });
  }
  close(): void { this.db.close(); }
}
