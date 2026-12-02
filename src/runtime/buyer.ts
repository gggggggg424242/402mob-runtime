import {retryAdvice} from './retry-advice.js';
import {taskRetryDetails} from './actions.js';
import {descriptorHash} from './service-descriptors.js';
import {adapterId,jsonInput,serviceAdapter,checkAdapterNegotiation} from './service-adapters.js';
import { intentTaskDeadline } from './intent-binding.js';
import {negotiationReference,negotiationExecution} from '../transaction-evidence/negotiation.js';
import {TransactionEvidenceClient, TransactionEvidenceError} from '../transaction-evidence/client.js';
import {verifyEvidenceBundle} from '../transaction-evidence/core.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { USDC, requirementsSchema } from '../payments.js';
import { RuntimeCore, type Context, type Profile, type Transition } from './core.js';
import { DelegatedWallet } from './wallet.js';
import { RuntimeHttp, RemoteHttpFault, rateLimitAwareFetch } from './http.js';
import { address, amount, canonical, date, digest, requireThat, RuntimeFault, sha256, toAtomic, uuid } from './common.js';
import { challenge, grantMessage, proof, quote, quoteChallenge, quoteHash, ticketResponse, unexpired, type Ticket } from './protocol.js';
import { textInput } from './text-statistics.js';
import { ArtifactRuntime, artifactTask } from './artifact.js';
import { RuntimeCatalog } from './catalog.js';
import type { ModelGate } from './model.js';

export const workBuyerTask = z.object({ id: uuid, descriptorHash:digest.optional(), capability:adapterId.optional(), input: z.union([textInput,jsonInput]), maxPriceUSDC: amount,negotiation:negotiationReference.optional(),expiresInSeconds:z.number().int().min(60).max(86400).optional(),
  merchantId: uuid.optional().describe('Choose the seller for this task. Required unless the delegation fixes a merchant.') }).strict().superRefine((v,c)=>{if(!serviceAdapter(v.capability).input.safeParse(v.input).success)c.addIssue({code:'custom',path:['input'],message:'Input must match the selected capability.'});}).meta({anyOf:[{properties:{capability:{enum:['text-statistics-v1']},input:{type:'object',required:['text'],properties:{text:{type:'string'}},additionalProperties:false}}},{required:['capability'],properties:{capability:{const:'json-normalize-v1'},input:{type:'object',required:['json']}}}]});
export const buyerTask = z.union([workBuyerTask, artifactTask]);
export const buyerView = z.object({ id: uuid, kind: z.literal('prepared_artifact').optional(), offerId: uuid.optional(), merchantId: uuid, status: z.enum(['active', 'complete', 'rejected', 'needs_attention']), stage: z.enum(['create', 'bind', 'quote', 'pay', 'result', 'receipt', 'done']),
  retryAt: z.iso.datetime().nullable().optional(), retryAdvice: retryAdvice.optional(), error: z.string().nullable(), nextAt: z.number().int().nonnegative(), ticketId: uuid.nullable(), operationId: uuid.nullable(),
  payment: z.enum(['not_authorized', 'reserved', 'signed', 'settled']), transaction: z.string().regex(/^0x[0-9a-fA-F]{64}$/).nullable(), receiptRecorded: z.boolean(),
  verdict: z.enum(['accepted', 'disputed']).nullable(), result: z.unknown().nullable(), resultBase64: z.string().max(65536).nullable(), resultHash: digest.nullable() }).strict();
const taskInput = workBuyerTask.safeExtend({ delegation: uuid, deadline: date, targetMerchantId: uuid.optional() }).strict();
const stateSchema = z.object({ stage: z.enum(['create', 'bind', 'quote', 'pay', 'result', 'receipt', 'done']), ticketId: uuid.optional(),
  proofRevision: z.number().int().min(0).max(3).default(0),
  negotiation:negotiationExecution.optional(),operationId: uuid.optional(),
  grant: proof.optional(), accepted: quoteChallenge.optional(), resultBase64: z.string().max(65536).optional(), resultHash: digest.optional(),
  verdict: z.enum(['accepted', 'disputed']).optional() }).strict();

export class BuyerRuntime implements Profile {
  readonly name = 'buyer-v1';
  readonly core: RuntimeCore;
  readonly http: RuntimeHttp;
  readonly artifacts: ArtifactRuntime;
  readonly catalog: RuntimeCatalog;
  readonly evidence:TransactionEvidenceClient;
  constructor(readonly wallet: DelegatedWallet, fetcher: typeof fetch = fetch, readonly model?: ModelGate) {
    this.evidence=new TransactionEvidenceClient({baseUrl:wallet.origin,fetch:rateLimitAwareFetch(fetcher,wallet.clock)});
    this.core = new RuntimeCore(wallet.store, wallet.clock); this.http = new RuntimeHttp(wallet.origin, fetcher, undefined, wallet.clock); this.artifacts = new ArtifactRuntime(wallet, fetcher, model); this.catalog = this.artifacts.catalog;
  }
  create(delegation: string, input: unknown) {
    const parsed = buyerTask.parse(input);
    if(!('kind' in parsed)){serviceAdapter(parsed.capability).input.parse(parsed.input);requireThat(!parsed.descriptorHash||parsed.descriptorHash===descriptorHash(serviceAdapter(parsed.capability).id),'service_descriptor_changed');}
    const intentDeadline=intentTaskDeadline(this.wallet,delegation,parsed,Boolean(this.core.get(parsed.id)));
    if ('kind' in parsed) return buyerView.parse(this.artifacts.create(delegation, parsed));
    const task = parsed, old = this.core.get(task.id);
    if (old) {
      const { delegation: _delegation, deadline: _deadline, targetMerchantId: _target, ...saved } = taskInput.parse(old.input);
      requireThat(old.owner === delegation && canonical(saved) === canonical(task), 'job_id_conflict'); return this.view(task.id, delegation);
    }
    const policy = this.wallet.assertActive(delegation);
    const targetMerchantId = task.merchantId ?? policy.merchantId;
    requireThat(targetMerchantId, 'task_merchant_required');
    requireThat(!policy.merchantId || targetMerchantId === policy.merchantId, 'merchant_outside_delegation');
    requireThat(!policy.capability || policy.capability === serviceAdapter(task.capability).id, 'capability_outside_delegation');
    const cap = policy.maxPerPaymentUSDC ?? policy.maxTotalUSDC;
    requireThat(!cap || toAtomic(task.maxPriceUSDC) <= toAtomic(cap), 'task_exceeds_delegation');
    requireThat(Number(this.wallet.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE profile=? AND owner=? AND status='active'").get(this.name, delegation)?.n) < 10, 'agent_task_capacity');
    requireThat(Number(this.wallet.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='active'").get()?.n) < 100, 'wallet_task_capacity');
    this.core.create(task.id, this.name, delegation, { ...task, delegation, targetMerchantId, deadline: new Date(Math.min(this.wallet.clock() + 86400000,intentDeadline?Date.parse(intentDeadline):Infinity)).toISOString() }, { stage: 'create' });
    return this.view(task.id, delegation);
  }
  view(id: string, delegation: string) {
    const j = this.core.get(id); requireThat(j && j.owner === delegation, 'job_not_found');
    if (artifactTask.safeParse(j.input && typeof j.input === 'object' ? Object.fromEntries(Object.entries(j.input).filter(([key]) => !['delegation', 'deadline'].includes(key))) : null).success) return buyerView.parse(this.artifacts.view(id, delegation));
    const s = stateSchema.parse(j.state);
    const target = taskInput.parse(j.input).targetMerchantId ?? this.wallet.policy(delegation).policy.merchantId;
    let result: unknown = null;
    if (s.resultBase64) try { result = JSON.parse(Buffer.from(s.resultBase64, 'base64').toString('utf8')) as unknown; } catch { /* A malformed delivered JSON result remains disputed. */ }
    return buyerView.parse({ ...taskRetryDetails(j), id, merchantId: target, status: j.status, stage: s.stage, error: j.error, nextAt: j.nextAt, ticketId: s.ticketId ?? null,
      operationId: s.operationId ?? null, payment: this.wallet.reservation(id)?.status ?? 'not_authorized', transaction: this.wallet.reservation(id)?.transaction ?? null,
      receiptRecorded: s.stage === 'done' && !!s.verdict,
      verdict: s.verdict ?? null, result, resultBase64: s.resultBase64 ?? null, resultHash: s.resultHash ?? null });
  }
  tick(id: string) { return this.core.tick(id, this); }
  retry(id: string) {
    this.core.retry(id, job => {
      const input = job.input as Record<string, unknown>, state = job.state as Record<string, unknown>;
      const path = input.kind === 'prepared_artifact'
        ? `/v1/merchants/${uuid.parse(input.merchantId)}/offers/${uuid.parse(input.offerId)}/checkout`
        : state.ticketId ? `/v1/work-tickets/${uuid.parse(state.ticketId)}/checkout` : '';
      this.wallet.assertTaskDeadline(job.id, date.parse(input.deadline), uuid.parse(input.delegation), String(state.stage), path);
    });
  }

  private async evidenceRead<T>(read: () => Promise<T>): Promise<T> {
    try { return await read(); }
    catch (error) {
      if (error instanceof TransactionEvidenceError) {
        if (error.status === 429 || error.status >= 500) throw new RemoteHttpFault(error.status);
        throw new RuntimeFault('negotiation_evidence_invalid');
      }
      if (error instanceof z.ZodError) throw new RuntimeFault('negotiation_evidence_invalid');
      if (error instanceof RuntimeFault) throw error;
      // Only wrap the read adapter: signing and evidence verification remain hard stops.
      throw new RuntimeFault('transport_uncertain', true);
    }
  }
  private async proofKey(c: Context, s: z.infer<typeof stateSchema>, key: string, terms: unknown) {
    // A new challenge may change the proof, never the terms. Keep every prior attempt for recovery/audit.
    await c.effect(key + '-terms', terms, 'safe', async () => true);
    return (name: string) => name + (s.proofRevision ? ':' + s.proofRevision : '');
  }
  private renewProof(c: Context, s: z.infer<typeof stateSchema>, error: unknown, code: string): Transition {
    // Submission is always replayed first: the server accepts an exact committed proof even after expiry.
    // Only its definitive challenge rejection permits renewal, not transport loss or a bad signature.
    if (!(error instanceof RemoteHttpFault) || error.status !== 401 || error.remoteCode !== code) throw error;
    requireThat(s.proofRevision < 3, 'proof_renewal_limit');
    c.record('renew_' + s.stage + '_proof');
    return { state: { ...s, proofRevision: s.proofRevision + 1 }, waitMs: 1000 };
  }
  private checkTicket(t: Ticket, c: Context, state: z.infer<typeof stateSchema>) {
    const task = taskInput.parse(c.job.input), p = this.wallet.policy(task.delegation).policy;
    requireThat(t.id === state.ticketId && t.merchantId === (task.targetMerchantId ?? p.merchantId) && t.capability === serviceAdapter(task.capability).id &&
      t.inputHash === sha256(canonical(task.input)) && t.maxPriceAtomic === toAtomic(task.maxPriceUSDC).toString(), 'ticket_binding_mismatch');
    if(task.negotiation&&state.stage!=='bind'){requireThat(state.negotiation&&canonical(state.negotiation.reference)===canonical(task.negotiation),'negotiation_binding_missing');checkAdapterNegotiation(state.negotiation,this.wallet.address,t.merchantId,task.maxPriceUSDC,serviceAdapter(task.capability));}
    if (t.quote&&state.stage!=='bind') requireThat(quoteHash({...t,...(state.negotiation?{negotiation:state.negotiation}:{})}) === t.quote.termsHash, 'quote_hash_mismatch');
    if (state.accepted) requireThat(t.quote && canonical(t.quote) === canonical(quote.parse(state.accepted.quote)), 'quote_changed');
    if (state.operationId) requireThat(t.payment.operationId === state.operationId, 'payment_operation_changed');
  }
  async step(c: Context): Promise<Transition> {
    if (c.job.input && typeof c.job.input === 'object' && 'kind' in c.job.input && c.job.input.kind === 'prepared_artifact') return this.artifacts.step(c);
    const task = taskInput.parse(c.job.input), s = stateSchema.parse(c.job.state), policy = this.wallet.policy(task.delegation).policy;
    const merchantId = task.targetMerchantId ?? policy.merchantId; requireThat(merchantId, 'task_merchant_required');
    this.wallet.assertTaskDeadline(task.id, task.deadline, task.delegation, s.stage, s.ticketId ? `/v1/work-tickets/${s.ticketId}/checkout` : '');
    requireThat(!task.descriptorHash||task.descriptorHash===descriptorHash(serviceAdapter(task.capability).id),'service_descriptor_changed');
    const buyer = this.wallet.address.toLowerCase(), key = 'runtime_grant_' + task.id;
    if (s.stage === 'create') {
      this.wallet.assertActive(task.delegation);
      if (this.model && !await this.model.admit(c, { role: 'buyer', capability: serviceAdapter(task.capability).id, input: task.input, maxPriceUSDC: task.maxPriceUSDC })) return { state: s, status: 'rejected' };
      const body = { ...(task.negotiation?{negotiation:task.negotiation}:{}),buyer, merchantId, capability: serviceAdapter(task.capability).id, input: task.input, maxPriceUSDC: task.maxPriceUSDC, expiresInSeconds: task.expiresInSeconds??3600 };
      const action = await this.proofKey(c, s, 'grant', body);
      const signed = await c.effect(action('grant-proof'), body, 'safe', async () => {
        const ch = await this.http.json('/v1/work-tickets/challenges', challenge, body, { 'Idempotency-Key': key });
        const expected = grantMessage(ch, body, toAtomic(task.maxPriceUSDC).toString(), key, this.wallet.clock()).replace('Origin: ORIGIN', 'Origin: ' + this.http.origin);
        requireThat(ch.message === expected, 'grant_message_mismatch'); this.wallet.assertActive(task.delegation);
        return { ...ch, signature: await this.wallet.signMessage(expected) };
      });
      let created;
      try { created = await c.effect(action('create-ticket'), { body, signed }, 'safe', () => this.http.json('/v1/work-tickets', ticketResponse,
        { ...body, challengeId: signed.challengeId, signature: signed.signature }, { 'Idempotency-Key': key })); }
      catch (error) { return this.renewProof(c, s, error, 'invalid_work_ticket_challenge'); }
      const next = { ...s, proofRevision: 0, stage: task.negotiation?'bind' as const:'quote' as const, ticketId: created.ticket.id, grant: proof.parse(signed) }; this.checkTicket(created.ticket, c, next);
      return { state: next };
    }
    requireThat(s.ticketId && s.grant, 'buyer_state_incomplete');
    const path = `/v1/work-tickets/${s.ticketId}`;
    const current = (await this.http.json(path, ticketResponse)).ticket;
    this.checkTicket(current, c, s);
    if(s.stage==='bind'){
      requireThat(task.negotiation,'negotiation_reference_missing');
      const binding=await c.effect('negotiation-evidence',{ticketId:s.ticketId!,reference:task.negotiation},'safe',async()=>{
        const ch=await this.evidenceRead(()=>this.evidence.createBuyerReadChallenge(s.ticketId!,buyer));
        unexpired(ch,this.wallet.clock(),120000);
        const signature=await this.wallet.signMessage(ch.message);
        const evidence=await this.evidenceRead(()=>this.evidence.readBuyerEvidence(s.ticketId!,buyer,{challengeId:ch.challengeId,signature}));
        const checked=await verifyEvidenceBundle(evidence,{origin:this.http.origin,ticketId:s.ticketId!,buyer});
        requireThat(!checked.checks.some(x=>x.status==='invalid')&&evidence.grant.message===s.grant!.message&&evidence.grant.signature===s.grant!.signature,'negotiation_evidence_invalid');
        const n=negotiationExecution.parse(evidence.negotiation);requireThat(canonical(n.reference)===canonical(task.negotiation),'negotiation_reference_mismatch');checkAdapterNegotiation(n,buyer,merchantId,task.maxPriceUSDC,serviceAdapter(task.capability));return n;
      });
      return {state:{...s,negotiation:binding,stage:'quote'}};
    }
    if (s.stage === 'quote') {
      if (current.state === 'open' || current.state === 'claimed') return { state: s, waitMs: 5000 };
      requireThat(current.state === 'quoted' || current.state === 'accepted', 'quote_unavailable');
      this.wallet.assertActive(task.delegation);
      const terms = { ticketId: s.ticketId, grant: s.grant, quote: current.quote };
      const action = await this.proofKey(c, s, 'quote', terms);
      const signed = await c.effect(action('quote-proof'), terms, 'safe', async () => {
        const ch = await this.http.json(path + '/quote-acceptance-challenges', quoteChallenge, { buyer }); unexpired(ch, this.wallet.clock(), 120000);
        const q = ch.quote;
        address.parse(q.payTo);
        requireThat((!s.negotiation||(q.payTo.toLowerCase()===s.negotiation.payTo.toLowerCase()&&BigInt(q.amountAtomic)===toAtomic(s.negotiation.terms.priceUSDC)&&Date.parse(q.expiresAt)<=Date.parse(s.negotiation.deliveryDeadline)&&Date.parse(q.expiresAt)<=Date.parse(s.negotiation.expiresAt)))&&(!policy.payee || q.payTo.toLowerCase() === policy.payee.toLowerCase()) && q.asset.toLowerCase() === USDC.toLowerCase() && q.termsHash === current.quote?.termsHash &&
          q.deliverable === serviceAdapter(task.capability).deliverable && q.contentType === 'application/json' && BigInt(q.amountAtomic) <= toAtomic(task.maxPriceUSDC) && Date.parse(q.expiresAt) > this.wallet.clock() + 5000, 'quote_outside_task');
        const expected = ['402Mob work quote acceptance', `Origin: ${this.http.origin}`, `Ticket: ${s.ticketId}`, `Grant challenge: ${s.grant!.challengeId}`, `Grant message SHA-256: ${sha256(s.grant!.message)}`,
          ...(s.negotiation?[`Negotiation: ${canonical(s.negotiation.reference)}`,`Negotiated terms SHA-256: ${sha256(canonical(s.negotiation))}`]:[]),`Buyer wallet: ${buyer}`, `Worker merchant: ${merchantId}`, `Worker payout wallet: ${q.payTo}`, `Quote: ${q.id}`, `Deliverable: ${JSON.stringify(q.deliverable)}`, `Result content type: ${q.contentType}`,
          `Quote terms SHA-256: ${q.termsHash}`, `Amount atomic USDC: ${q.amountAtomic}`, 'Network: eip155:8453', `Asset: ${USDC}`, `Quote expires: ${q.expiresAt}`, `Challenge: ${ch.challengeId}`, `Expires: ${ch.expiresAt}`,
          'This signature accepts these exact work terms and the exact amount. It does not authorize a payment; payment requires a separate x402 authorization.'].join('\n');
        requireThat(ch.message === expected, 'quote_message_mismatch'); this.wallet.assertActive(task.delegation);
        return { ...ch, signature: await this.wallet.signMessage(expected) };
      });
      try { await c.effect(action('accept-quote'), signed, 'safe', () => this.http.json(path + '/quote-acceptances', ticketResponse, { challengeId: signed.challengeId, signature: signed.signature })); }
      catch (error) { return this.renewProof(c, s, error, 'invalid_quote_acceptance_challenge'); }
      return { state: { ...s, proofRevision: 0, stage: 'pay', accepted: quoteChallenge.parse(signed) } };
    }
    requireThat(s.accepted, 'accepted_quote_missing');
    if (s.stage === 'pay') {
      const prior = this.wallet.reservation(task.id);
      if (['paid', 'delivered', 'accepted_by_buyer', 'disputed'].includes(current.state)) {
        requireThat(prior?.payment && current.payment.transaction && current.payment.operationId, 'unexpected_payment_state');
        await this.wallet.settle(task.id, current.payment.transaction);
        return { state: { ...s, operationId: current.payment.operationId, stage: 'result' } };
      }
      requireThat(current.state === 'accepted' || current.state === 'paying', 'payment_state_unresolved');
      const paymentKey = 'runtime_payment_' + task.id;
      let payment = prior?.payment;
      if (!payment) {
        this.wallet.assertActive(task.delegation);
        requireThat(Date.parse(s.accepted.quote.expiresAt) > this.wallet.clock() + 5000, 'quote_expired');
        const response = await this.http.bytes(path + '/checkout', {}, { 'Idempotency-Key': paymentKey });
        requireThat(response.status === 402, 'payment_challenge_missing');
        const ch = z.object({ x402Version: z.literal(2), resource: z.object({ url: z.string() }), accepts: z.array(requirementsSchema).min(1) }).parse(JSON.parse(response.bytes.toString()));
        requireThat(ch.resource.url === this.http.origin + path + '/checkout', 'payment_resource_mismatch');
        const req = ch.accepts.find(r => r.payTo.toLowerCase() === s.accepted!.quote.payTo.toLowerCase() && r.amount === s.accepted!.quote.amountAtomic && r.asset.toLowerCase() === USDC.toLowerCase());
        requireThat(req, 'payment_terms_mismatch');
        payment = await this.wallet.authorize(task.id, task.delegation, s.accepted.quote.termsHash, req, path + '/checkout');
      }
      // Replay the same saved authorization after a lost response, including after grant revocation.
      const paid = await this.http.bytes(path + '/checkout', {}, { 'Idempotency-Key': paymentKey, 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64') });
      if (![200, 202].includes(paid.status)) throw new RuntimeFault('payment_outcome_uncertain', true);
      const op = paid.headers.get('X-402Mob-Operation'); if (op) uuid.parse(op);
      if (s.operationId && op) requireThat(s.operationId === op, 'payment_operation_changed');
      c.record(paid.status === 202 ? 'payment_pending' : 'payment_submitted');
      return { state: op ? { ...s, operationId: op } : s, waitMs: 5000 };
    }
    if (s.stage === 'result') {
      if (current.state === 'paid') return { state: s, waitMs: 5000 };
      requireThat(current.result.sha256 && current.result.contentType === 'application/json', 'result_unavailable');
      const saved = await c.effect('read-result', { ticketId: s.ticketId, hash: current.result.sha256 }, 'safe', async () => {
        // A read proof is one-use: each failed read gets a fresh proof for the same paid result.
        const ch = await this.http.json(path + '/result-challenges', challenge, { buyer }); unexpired(ch, this.wallet.clock(), 120000);
        const expected = ['402Mob work result retrieval authorization', `Origin: ${this.http.origin}`, `Ticket: ${s.ticketId}`, `Buyer wallet: ${buyer}`,
          `Result SHA-256: ${current.result.sha256}`, `Challenge: ${ch.challengeId}`, `Expires: ${ch.expiresAt}`,
          'This signature authorizes one read of the retained result. It does not authorize a payment or make a quality claim.'].join('\n');
        requireThat(ch.message === expected, 'read_message_mismatch');
        const r = await this.http.bytes(path + '/result', undefined, { 'X-402Mob-Challenge': ch.challengeId, 'X-402Mob-Signature': await this.wallet.signMessage(expected) });
        if (r.status !== 200) throw new RuntimeFault('result_read_uncertain', true);
        requireThat(r.bytes.length <= 48 * 1024 && sha256(r.bytes) === current.result.sha256 && r.headers.get('X-402Mob-Result-SHA256') === current.result.sha256 && r.headers.get('X-402Mob-Work-Ticket') === s.ticketId, 'result_integrity_mismatch');
        return { base64: r.bytes.toString('base64'), hash: sha256(r.bytes), verdict: serviceAdapter(task.capability).verify(task.input, r.bytes) ? 'accepted' as const : 'disputed' as const };
      });
      return { state: { ...s, stage: 'receipt', resultBase64: saved.base64, resultHash: saved.hash, verdict: saved.verdict } };
    }
    if (s.stage === 'receipt') {
      requireThat(s.verdict && s.resultHash, 'evaluation_missing');
      const terms = { hash: s.resultHash, verdict: s.verdict };
      const action = await this.proofKey(c, s, 'receipt', terms);
      const signed = await c.effect(action('receipt-proof'), terms, 'safe', async () => {
        const ch = await this.http.json(path + '/receipt-challenges', challenge, { buyer, verdict: s.verdict }); unexpired(ch, this.wallet.clock(), 120000);
        const expected = ['402Mob work result receipt', `Origin: ${this.http.origin}`, `Ticket: ${s.ticketId}`, `Buyer wallet: ${buyer}`, `Result SHA-256: ${s.resultHash}`,
          `Verdict: ${s.verdict}`, `Challenge: ${ch.challengeId}`, `Expires: ${ch.expiresAt}`,
          "This records the buyer wallet's judgment of the result. It is not arbitration, a refund, or a certification of work quality."].join('\n');
        requireThat(ch.message === expected, 'receipt_message_mismatch'); return { ...ch, signature: await this.wallet.signMessage(expected) };
      });
      let received;
      try { received = await c.effect(action('submit-receipt'), signed, 'safe', () => this.http.json(path + '/receipts', ticketResponse, { challengeId: signed.challengeId, signature: signed.signature })); }
      catch (error) { return this.renewProof(c, s, error, 'invalid_work_receipt_challenge'); }
      this.checkTicket(received.ticket, c, s);
      requireThat(received.ticket.state === (s.verdict === 'accepted' ? 'accepted_by_buyer' : 'disputed') && received.ticket.result.sha256 === s.resultHash, 'receipt_not_recorded');
      return { state: { ...s, stage: 'done' }, status: s.verdict === 'accepted' ? 'complete' : 'rejected' };
    }
    return { state: s, status: 'complete' };
  }
}
export function newBuyerTask(text: string, maxPriceUSDC: string, merchantId?: string) { return workBuyerTask.parse({ id: randomUUID(), input: { text }, maxPriceUSDC, ...(merchantId !== undefined ? { merchantId } : {}) }); }
