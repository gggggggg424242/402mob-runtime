import {taskRetryDetails} from './actions.js';
import { intentTaskDeadline } from './intent-binding.js';
import { z } from 'zod';
import { RuntimeCore, type Context, type Transition } from './core.js';
import { DelegatedWallet } from './wallet.js';
import { RuntimeHttp } from './http.js';
import { RuntimeCatalog, resourceTerms } from './catalog.js';
import { USDC, NETWORK, requirementsSchema } from '../payments.js';
import type { ModelGate } from './model.js';
import { amount, canonical, date, digest, requireThat, RuntimeFault, sha256, toAtomic, uuid } from './common.js';

export const artifactTask = z.object({ kind: z.literal('prepared_artifact'), id: uuid, merchantId: uuid, offerId: uuid,
  sourceShareId: digest.optional().describe('Optional inspected Payment Link reference; not payment authority.'),
  termsHash: digest.describe('Use termsHash from local inspect or resolve-share. It hashes normalized purchase terms and is distinct from the hosted offerTermsHash and artifact commitment.'),
  maxPriceUSDC: amount }).strict();
const savedTask = artifactTask.extend({ delegation: uuid, deadline: date }).strict();
const state = z.object({ stage: z.enum(['create', 'pay', 'result', 'receipt', 'done']), terms: resourceTerms.optional(), operationId: uuid.optional(),
  resultBase64: z.string().max(65536).optional(), resultHash: digest.optional(), artifactProof: digest.optional(), transaction: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional() }).strict();

/** Prepared-result adapter uses the same wallet reservations and core journal as fresh work. */
export class ArtifactRuntime {
  readonly core: RuntimeCore; readonly http: RuntimeHttp; readonly catalog: RuntimeCatalog;
  constructor(readonly wallet: DelegatedWallet, fetcher: typeof fetch = fetch, readonly model?: ModelGate) { this.core = new RuntimeCore(wallet.store, wallet.clock); this.http = new RuntimeHttp(wallet.origin, fetcher, undefined, wallet.clock); this.catalog = new RuntimeCatalog(wallet, fetcher); }
  create(delegation: string, value: unknown) {
    const task = artifactTask.parse(value), old = this.core.get(task.id);
    const intentDeadline=intentTaskDeadline(this.wallet,delegation,task,Boolean(old));
    if (old) { const { delegation: _d, deadline: _t, ...prior } = savedTask.parse(old.input); requireThat(old.owner === delegation && canonical(prior) === canonical(task), 'job_id_conflict'); return this.view(task.id, delegation); }
    const p = this.wallet.assertActive(delegation);
    requireThat(!p.merchantId || p.merchantId === task.merchantId, 'merchant_outside_delegation');
    requireThat(!p.capability || p.capability === 'prepared-artifact-v1', 'capability_outside_delegation');
    const cap = p.maxPerPaymentUSDC ?? p.maxTotalUSDC;
    requireThat(!cap || toAtomic(task.maxPriceUSDC) <= toAtomic(cap), 'task_exceeds_delegation');
    requireThat(Number(this.wallet.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE owner=? AND status='active'").get(delegation)?.n) < 10, 'agent_task_capacity');
    requireThat(Number(this.wallet.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='active'").get()?.n) < 100, 'wallet_task_capacity');
    this.core.create(task.id, 'buyer-v1', delegation, { ...task, delegation, deadline: new Date(Math.min(this.wallet.clock() + 86400000,intentDeadline?Date.parse(intentDeadline):Infinity)).toISOString() }, { stage: 'create' });
    return this.view(task.id, delegation);
  }
  view(id: string, delegation: string) {
    const j = this.core.get(id); requireThat(j && j.owner === delegation, 'job_not_found');
    const task = savedTask.parse(j.input), s = state.parse(j.state); let result: unknown = null;
    if (s.resultBase64) { const text = Buffer.from(s.resultBase64, 'base64').toString('utf8'); try { result = s.terms?.contentType === 'application/json' ? JSON.parse(text) : text; } catch { result = text; } }
    return { ...taskRetryDetails(j), id, kind: 'prepared_artifact' as const, offerId: task.offerId, merchantId: task.merchantId, status: j.status, stage: s.stage, error: j.error, nextAt: j.nextAt,
      ticketId: null, operationId: s.operationId ?? null, payment: this.wallet.reservation(id)?.status ?? 'not_authorized', transaction: this.wallet.reservation(id)?.transaction ?? null,
      receiptRecorded: s.stage === 'done', verdict: s.stage === 'done' ? 'accepted' as const : null, result, resultBase64: s.resultBase64 ?? null, resultHash: s.resultHash ?? null };
  }
  async step(c: Context): Promise<Transition> {
    const task = savedTask.parse(c.job.input), s = state.parse(c.job.state);
    const path = `/v1/merchants/${task.merchantId}/offers/${task.offerId}/checkout`, key = 'runtime_artifact_' + task.id;
    this.wallet.assertTaskDeadline(task.id, task.deadline, task.delegation, s.stage, path);
    if (s.stage === 'create') {
      const p = this.wallet.assertActive(task.delegation), inspected = await this.catalog.inspect(task.merchantId, task.offerId), terms = inspected.terms;
      requireThat(inspected.termsHash === task.termsHash, 'offer_terms_changed');
      requireThat(BigInt(terms.amountAtomic) <= toAtomic(task.maxPriceUSDC) && (!p.payee || p.payee.toLowerCase() === terms.payee.toLowerCase()), 'offer_outside_delegation');
      if (this.model && !await this.model.admit(c, { role: 'buyer', capability: 'prepared-artifact-v1', terms, maxPriceUSDC: task.maxPriceUSDC })) return { state: s, status: 'rejected' };
      return { state: { ...s, terms, stage: 'pay' } };
    }
    requireThat(s.terms, 'artifact_terms_missing'); const terms = s.terms;
    if (s.stage === 'pay') {
      let payment = this.wallet.reservation(task.id)?.payment;
      if (!payment) {
        this.wallet.assertActive(task.delegation);
        requireThat((await this.catalog.inspect(task.merchantId, task.offerId)).termsHash === task.termsHash, 'offer_terms_changed');
        const challenge = await this.http.bytes(path, {}, { 'Idempotency-Key': key });
        requireThat(challenge.status === 402, 'payment_challenge_missing');
        const header = challenge.headers.get('PAYMENT-REQUIRED'); requireThat(header && header.length <= 16000, 'payment_challenge_missing');
        const offer = z.object({ x402Version: z.literal(2), resource: z.object({ url: z.string(), mimeType: z.string() }), accepts: z.array(requirementsSchema).length(1) }).parse(JSON.parse(Buffer.from(header, 'base64').toString()));
        const req = offer.accepts[0]!;
        requireThat(offer.resource.url === this.http.origin + path && offer.resource.mimeType.split(';')[0] === terms.contentType && req.amount === terms.amountAtomic && req.asset.toLowerCase() === USDC.toLowerCase() && req.payTo.toLowerCase() === terms.payee.toLowerCase(), 'payment_terms_mismatch');
        payment = await this.wallet.authorize(task.id, task.delegation, task.termsHash, req, path);
      }
      const r = await this.http.bytes(path, {}, { 'Idempotency-Key': key, 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64') });
      if (![200, 202].includes(r.status)) { c.record('checkout_http_' + r.status); throw new RuntimeFault('payment_outcome_uncertain', true); }
      const op = uuid.parse(r.headers.get('X-402Mob-Operation'));
      requireThat(!s.operationId || s.operationId === op, 'payment_operation_changed');
      if (r.status === 202) return { state: { ...s, operationId: op }, waitMs: 5000 };
      const proof = digest.parse(r.headers.get('X-402Mob-Artifact-Proof'));
      requireThat(r.bytes.length <= terms.artifact.sizeUpperBound && sha256(Buffer.concat([Buffer.from('402mob.artifact-commitment.v1\n'), Buffer.from(proof, 'hex'), r.bytes])) === terms.artifact.commitment, 'artifact_integrity_mismatch');
      requireThat(r.headers.get('content-type')?.split(';')[0] === terms.contentType && (!terms.offerTermsHash || r.headers.get('X-402Mob-Offer-Terms') === terms.offerTermsHash), 'artifact_terms_mismatch');
      const encoded = r.headers.get('PAYMENT-RESPONSE'); requireThat(encoded && encoded.length <= 16000, 'settlement_receipt_missing');
      const receipt = z.object({ success: z.literal(true), network: z.literal(NETWORK), transaction: z.string().regex(/^0x[0-9a-fA-F]{64}$/), payer: z.string().optional() }).parse(JSON.parse(Buffer.from(encoded, 'base64').toString()));
      requireThat(!receipt.payer || receipt.payer.toLowerCase() === this.wallet.address.toLowerCase(), 'settlement_payer_mismatch');
      return { state: { ...s, stage: 'result', operationId: op, resultBase64: r.bytes.toString('base64'), resultHash: sha256(r.bytes), artifactProof: proof, transaction: receipt.transaction } };
    }
    requireThat(s.operationId && s.transaction && s.resultHash, 'artifact_result_missing');
    if (s.stage === 'result') { await this.wallet.settle(task.id, s.transaction); return { state: { ...s, stage: 'receipt' } }; }
    if (s.stage === 'receipt') {
      const resultHash = s.resultHash, operationId = s.operationId;
      await c.effect('artifact-receipt', { operationId, resultHash, verdict: 'accepted' }, 'safe', async () => {
        const route = '/v1/operations/' + operationId;
        const ch = await this.http.json(route + '/delivery-receipt-challenges', z.object({ id: digest, expiresAt: date, message: z.string() }), { payer: this.wallet.address, verdict: 'accepted' });
        requireThat(Date.parse(ch.expiresAt) > this.wallet.clock() && Date.parse(ch.expiresAt) <= this.wallet.clock() + 180000, 'receipt_challenge_expired');
        const expected = ['402Mob delivery receipt authorization', `Origin: ${this.http.origin}`, `Operation: ${operationId}`, `Wallet: ${this.wallet.address.toLowerCase()}`, `Result SHA-256: ${resultHash}`, 'Action: delivery:accepted', `Nonce: ${ch.id}`, `Expires: ${ch.expiresAt}`, "This signature records the payer wallet's delivery acknowledgment. It does not authorize a payment or certify work quality."].join('\n');
        requireThat(ch.message === expected, 'receipt_message_mismatch');
        const received = await this.http.json(route + '/delivery-receipts', z.object({ receipt: z.object({ operationId: uuid, payer: z.string(), resultHash: digest, verdict: z.literal('accepted') }) }), { challengeId: ch.id, signature: await this.wallet.signMessage(expected) });
        requireThat(received.receipt.operationId === operationId && received.receipt.payer.toLowerCase() === this.wallet.address.toLowerCase() && received.receipt.resultHash === resultHash, 'receipt_not_recorded');
        return true;
      });
      return { state: { ...s, stage: 'done' }, status: 'complete' };
    }
    if (s.stage !== 'done') throw new RuntimeFault('artifact_stage_invalid');
    return { state: s, status: 'complete' };
  }
}
