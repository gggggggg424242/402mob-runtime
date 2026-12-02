import {randomUUID} from 'node:crypto';
import {retryNotBefore,type RetryAdvice} from './retry-advice.js';
import {adapterId,serviceAdapter,checkAdapterNegotiation} from './service-adapters.js';
import {SellerLedger} from './seller-ledger.js';
import { z } from 'zod';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { RuntimeStore } from './store.js';
import { RuntimeCore, type Context, type Profile, type Transition } from './core.js';
import { RuntimeHttp, RemoteHttpFault } from './http.js';
import { address, amount, canonical, digest, origin, requireThat, sha256, toAtomic, uuid, faultCode } from './common.js';
import { challenge, privateTicket, quoteHash, ticketResponse, unexpired } from './protocol.js';
import { USDC } from '../payments.js';
import type { ChainReader } from './chain.js';
import type { ModelGate } from './model.js';

export const sellerSettings = z.object({ origin: z.string(), name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/), priceUSDC: amount,
  capability: adapterId.optional(), capacity: z.number().int().min(1).max(10).default(1) }).strict();
const sellerConfig = sellerSettings.extend({ privateKey: z.string().regex(/^0x[0-9a-f]{64}$/i), merchantId: uuid.optional(), apiKey: z.string().min(16).max(128).optional() }).strict();
const sellerState = z.object({ stage: z.enum(['inspect', 'quote', 'funding', 'deliver', 'done']), ownsClaim: z.boolean().default(false),
  operationId: uuid.optional(), transaction: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(), quoteTermsHash: digest.optional(), negotiationId: uuid.optional(), acceptedRevision: z.number().int().positive().optional(), negotiationTermsHash: digest.optional(),
  output: z.unknown().optional(), outputHash: digest.optional() }).strict();
const detail = z.object({ ticket: privateTicket });
const eventPage = z.object({ merchantId: uuid, items: z.array(z.object({ sequence: z.number().int().positive(), ticketId: uuid })).max(100), nextCursor: z.number().int().nonnegative(), hasMore: z.boolean() });

export function initializeSeller(store: RuntimeStore, input: unknown) {
  requireThat(store.kind === 'seller' && !store.get('seller'), 'seller_already_exists');
  const cfg = sellerSettings.parse(input);
  store.transaction(() => {
    store.db.exec('CREATE TABLE seller_slots(job TEXT PRIMARY KEY REFERENCES jobs(id))');
    store.put('seller', { ...cfg, origin: origin(cfg.origin), privateKey: generatePrivateKey() });
    store.put('seller-event-cursor', 0);
  });
}
export async function enrollSeller(store: RuntimeStore, discoverable: boolean, fetcher: typeof fetch = fetch) {
  const config = sellerConfig.parse(store.require('seller')), account = privateKeyToAccount(config.privateKey as Hex), http = new RuntimeHttp(config.origin, fetcher);
  if (!config.apiKey) {
    const schema = challenge.extend({ transactionProof: z.object({ proofAddress: address, network: z.literal('eip155:8453'), asset: z.string() }) });
    let c, rotate = false;
    try { c = await http.json('/v1/merchants/enrollment-challenges', schema, { wallet: account.address, name: config.name }); }
    catch (e) {
      // A lost enrollment response can leave the wallet registered. Rotation uses the same retained identity.
      if (!(e instanceof RemoteHttpFault) || e.status !== 409 || e.remoteCode !== 'merchant_wallet_registered') throw e;
      rotate = true; c = await http.json('/v1/merchants/credential-challenges', schema, { wallet: account.address });
    }
    unexpired(c, Date.now(), 300000);
    const issued = c.message.match(/^Issued: (.+)$/m)?.[1]; requireThat(issued && Math.abs(Date.now() - Date.parse(issued)) < 300000 && c.transactionProof.asset.toLowerCase() === USDC.toLowerCase(), 'enrollment_message_invalid');
    const expected = [rotate ? '402Mob merchant credential rotation' : '402Mob merchant enrollment', `Origin: ${http.origin}`, `Wallet: ${account.address.toLowerCase()}`,
      ...(rotate ? [] : [`Merchant name: ${config.name}`]), `Challenge: ${c.challengeId}`, `Issued: ${issued}`, `Expires: ${c.expiresAt}`, `Transaction proof address: ${c.transactionProof.proofAddress}`,
      'This creates or replaces a merchant API key. It does not authorize a payment.'].join('\n');
    requireThat(c.message === expected, 'enrollment_message_mismatch');
    const result = await http.json(rotate ? '/v1/merchants/credentials/rotate' : '/v1/merchants/enrollments',
      z.object({ apiKey: z.string().min(16).max(128), merchant: z.object({ id: uuid, payoutAddress: address }) }),
      { wallet: account.address, ...(rotate ? {} : { name: config.name }), challengeId: c.challengeId, signature: await account.signMessage({ message: expected }) });
    requireThat(result.merchant.payoutAddress.toLowerCase() === account.address.toLowerCase(), 'merchant_identity_mismatch');
    config.apiKey = result.apiKey; config.merchantId = result.merchant.id; store.put('seller', config);
  }
  const own = new RuntimeHttp(config.origin, fetcher, config.apiKey);
  const merchant = await own.json('/v1/agent/merchant', z.object({ merchant: z.object({ id: uuid, payoutAddress: address }) }));
  requireThat(merchant.merchant.id === config.merchantId && merchant.merchant.payoutAddress.toLowerCase() === account.address.toLowerCase(), 'merchant_identity_mismatch');
  const adapter=serviceAdapter(config.capability);
  const profile = { description: 'Deterministic '+adapter.id+' service for agent-to-agent work.', availability: 'accepting', discoverable,
    capabilities: [{ id: adapter.id, title: adapter.id, description: adapter.deliverable, inputDescription: adapter.inputDescription, resultDescription: adapter.resultDescription, resultContentTypes: ['application/json'], settlementModes: ['direct_prepayment'] }] };
  const response = await fetcher(http.origin + '/v1/agent/merchant/worker-profile', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey }, body: JSON.stringify(profile), redirect: 'error', signal: AbortSignal.timeout(15000) });
  await response.body?.cancel(); requireThat(response.status === 200, 'worker_profile_publish_failed');
  const visible = await own.json('/v1/agent/merchant/worker-profile', z.object({ workerProfile: z.object({ merchantId: uuid, description: z.string(), availability: z.string(), discoverable: z.boolean(), capabilities: z.array(z.unknown()) }) }));
  const { merchantId, ...published } = visible.workerProfile;
  requireThat(merchantId === config.merchantId && canonical(published) === canonical(profile), 'worker_profile_publish_unconfirmed');
  return { merchantId: config.merchantId, address: account.address, origin: http.origin, capability: adapter.id, priceUSDC: config.priceUSDC, discoverable };
}

export class SellerRuntime implements Profile {
  readonly name = 'seller-v1';
  readonly core: RuntimeCore;
  readonly http: RuntimeHttp;
  readonly config;
  readonly address: string;
  constructor(readonly store: RuntimeStore, readonly chain: ChainReader, fetcher: typeof fetch = fetch, readonly clock = Date.now, readonly model?: ModelGate) {
    requireThat(store.kind === 'seller', 'wrong_runtime_kind'); this.config = sellerConfig.parse(store.require('seller'));
    requireThat(this.config.apiKey && this.config.merchantId, 'seller_enrollment_required');
    this.core = new RuntimeCore(store, clock); this.http = new RuntimeHttp(this.config.origin, fetcher, this.config.apiKey, clock);
    this.address = privateKeyToAccount(this.config.privateKey as Hex).address;
  }
  discoveryStatus() { return this.store.get<{ error: string; nextAt: number; failures?: number; stopped?: boolean; retryAdvice?: RetryAdvice } | null>('seller-feed-error') ?? null; }
  /** Owner-only intervention; agents cannot reset a discovery circuit or its server cooldown. */
  retryDiscovery() {
    this.store.transaction(() => {
      const failure = this.discoveryStatus(); requireThat(failure?.stopped, 'discovery_not_stopped');
      requireThat((this.store.get<{until:number}>('seller-feed-lease')?.until ?? 0) <= this.clock(), 'job_still_running');
      requireThat(retryNotBefore(failure.retryAdvice) <= this.clock(), 'retry_not_due');
      // Resume eligibility is not evidence of a successful feed observation.
      this.store.put('seller-feed-error', {error:failure.error,nextAt:this.clock(),failures:0,stopped:false});
    });
    return this.discoveryObservation();
  }
  private async discover() {
    // Commit event cursor only with all referenced jobs; admission failure never discards events.
    for (let i = 0; i < 10; i++) {
      const cursor = z.number().int().nonnegative().parse(this.store.require('seller-event-cursor'));
      const page = await this.http.json(`/v1/agent/work-events?after=${cursor}&limit=100`, eventPage);
      requireThat(page.merchantId === this.config.merchantId, 'event_merchant_mismatch');
      let last = cursor;
      for (const e of page.items) { requireThat(e.sequence > last, 'event_cursor_invalid'); last = e.sequence; }
      requireThat(page.nextCursor === last && (!page.hasMore || page.items.length > 0), 'event_cursor_invalid');
      // Each creation commits before the cursor. A crash repeats harmlessly with the same ticket IDs.
      for (const e of page.items) this.core.create(e.ticketId, this.name, this.config.merchantId!, { ticketId: e.ticketId }, { stage: 'inspect', ownsClaim: false });
      this.store.transaction(() => {
        const current = z.number().parse(this.store.require('seller-event-cursor'));
        this.store.put('seller-event-cursor', Math.max(current, page.nextCursor));
      });
      if (!page.hasMore) break;
    }
  }
  private async releaseExpiredSlots() {
    const rows = this.store.db.prepare("SELECT j.id,j.revision FROM seller_slots s JOIN jobs j ON j.id=s.job WHERE j.status='needs_attention' AND j.lease_until<=? LIMIT 10").all(this.clock());
    for (const row of rows) {
      const id = String(row.id), key = 'seller-slot-check:' + id;
      if ((this.store.get<number>(key) ?? 0) > this.clock()) continue;
      this.store.put(key, this.clock() + 60000);
      try {
        const t = (await this.http.json(`/v1/agent/work-tickets/${id}`, detail)).ticket;
        if (t.id !== id || t.merchantId !== this.config.merchantId || t.state !== 'expired' || t.payment.operationId) continue;
        this.store.transaction(() => {
          const changed = this.store.db.prepare("UPDATE jobs SET status='rejected',state=?,revision=revision+1,error=NULL WHERE id=? AND revision=? AND status='needs_attention' AND lease_until<=?")
            .run(canonical({ stage: 'done', ownsClaim: false }), id, row.revision!, this.clock());
          if (changed.changes) { this.store.db.prepare('DELETE FROM seller_slots WHERE job=?').run(id); this.core.event(id, 'transition', 'expired_unpaid_commitment_released'); }
        });
      } catch (error) {
        // Maintenance cannot release a slot on uncertainty, nor ignore an explicit server delay.
        if (error instanceof RemoteHttpFault && error.retryAdvice) this.store.put(key,
          error.retryAdvice.headerStatus === 'excessive' && !error.retryAdvice.notBefore ? Number.MAX_SAFE_INTEGER : Math.max(this.clock() + 60000, retryNotBefore(error.retryAdvice)));
      }
    }
  }
  discoveryObservation() {
    const failure = this.discoveryStatus();
    const observedAt = this.store.get<number>('seller-feed-observed-at') ?? null;
    return { status: failure ? 'error' as const : observedAt === null ? 'not_observed' as const : 'ok' as const,
      error: failure?.error ?? null, observedAt, retryAt: failure?.stopped ? null : failure?.nextAt ?? null, stopped: failure?.stopped ?? false, ...(failure?.retryAdvice ? {retryAdvice: failure.retryAdvice} : {}) };
  }
  async sync() { return (await this.syncWithStatus()).tasks; }
  async syncWithStatus() {
    const results = [], visited = new Set<string>();
    // Finish known commitments even when discovery is offline or the journal cannot admit new jobs.
    for (const job of this.core.active(this.name)) { visited.add(job.id); results.push(await this.core.tick(job.id, this)); }
    await this.releaseExpiredSlots();
    const lease = randomUUID();
    const attempted = this.store.transaction(() => {
      const previous = this.discoveryStatus(), active = this.store.get<{id:string;until:number} | null>('seller-feed-lease');
      if (previous?.stopped || (previous?.nextAt ?? 0) > this.clock() || (active?.until ?? 0) > this.clock()) return false;
      // At most ten 15-second requests per pass; a crash releases the feed after three minutes.
      this.store.put('seller-feed-lease', {id:lease, until:this.clock()+180000}); return true;
    });
    if (attempted) {
      let failure: ReturnType<SellerRuntime['discoveryStatus']> = null;
      try { await this.discover(); }
      catch (error) {
        const advice = error instanceof RemoteHttpFault ? error.retryAdvice : undefined, failures = (this.discoveryStatus()?.failures ?? 0) + 1;
        failure = { error: faultCode(error), failures,
          stopped: Boolean(advice && (!advice.automaticRetryAllowed || failures >= 4)),
          nextAt: Math.max(this.clock() + 60000, retryNotBefore(advice)), ...(advice ? {retryAdvice: advice} : {}) };
      }
      this.store.transaction(() => {
        const active = this.store.get<{id:string;until:number} | null>('seller-feed-lease');
        if (active?.id !== lease) return;
        if (active.until > this.clock()) { this.store.put('seller-feed-error', failure); this.store.put('seller-feed-observed-at', this.clock()); }
        this.store.put('seller-feed-lease', null);
      });
    }
    for (const job of this.core.active(this.name)) if (!visited.has(job.id)) results.push(await this.core.tick(job.id, this));
    return { tasks: results.map(j => ({ id: j.id, status: j.status, error: j.error, stage: sellerState.parse(j.state).stage })), discovery: { ...this.discoveryObservation(), attempted } };
  }
  async step(c: Context): Promise<Transition> {
    const adapter=serviceAdapter(this.config.capability);
    const s = sellerState.parse(c.job.state), id = uuid.parse(c.job.id), path = `/v1/agent/work-tickets/${id}`;
    const t = (await this.http.json(path, detail)).ticket;
    requireThat(t.id === id && t.merchantId === this.config.merchantId, 'ticket_identity_mismatch');
    if (t.state === 'expired') return { state: { ...s, stage: 'done' }, status: 'rejected' };
    if (['delivered', 'accepted_by_buyer', 'disputed'].includes(t.state)) {
      requireThat(s.outputHash && t.result.sha256 === s.outputHash, 'unrecognized_delivery');
      return { state: { ...s, stage: 'done' }, status: 'complete' };
    }
    if (t.capability !== adapter.id || !adapter.input.safeParse(t.input).success || BigInt(t.maxPriceAtomic) < toAtomic(this.config.priceUSDC)) return { state: { ...s, stage: 'done' }, status: 'rejected' };
    if(t.negotiation){checkAdapterNegotiation(t.negotiation,t.buyer,t.merchantId,this.config.priceUSDC,adapter);requireThat(t.negotiation.payTo.toLowerCase()===this.address.toLowerCase(),'negotiation_payout_mismatch');}
    requireThat(sha256(canonical(t.input)) === t.inputHash, 'input_integrity_mismatch');
    if (t.quote) requireThat(quoteHash(t) === t.quote.termsHash && t.quote.amountAtomic === String(toAtomic(this.config.priceUSDC)) && t.quote.deliverable === adapter.deliverable && t.quote.contentType === 'application/json', 'seller_quote_changed');
    if (t.quote) new SellerLedger(this).observeQuote(t);
    if (s.stage === 'inspect') {
      if (this.model && !await this.model.admit(c, { role: 'seller', capability: adapter.id, input: t.input, priceUSDC: this.config.priceUSDC })) return { state: s, status: 'rejected' };
      const attempted = this.store.db.prepare("SELECT key FROM actions WHERE job=? AND key='claim'").get(id);
      if (t.state === 'claimed' && !attempted && Date.parse(t.claimExpiresAt ?? '') > this.clock()) return { state: s, waitMs: 5000 };
      requireThat(t.state === 'open' || t.state === 'claimed', 'unrecognized_work_commitment');
      // Durable slots include uncertain/stopped commitments. Two processes cannot both claim the last slot.
      const slot = this.store.transaction(() => {
        this.store.db.prepare("DELETE FROM seller_slots WHERE job IN (SELECT id FROM jobs WHERE status IN ('complete','rejected'))").run();
        if (this.store.db.prepare('SELECT job FROM seller_slots WHERE job=?').get(id)) return true;
        if (Number(this.store.db.prepare('SELECT COUNT(*) n FROM seller_slots').get()?.n) >= this.config.capacity) return false;
        this.store.db.prepare('INSERT INTO seller_slots VALUES(?)').run(id); return true;
      });
      if (!slot) return { state: s, waitMs: 5000 };
      await c.effect('claim', { id }, 'safe', async () => {
        const fresh = (await this.http.json(path, detail)).ticket;
        if (fresh.state === 'claimed' && Date.parse(fresh.claimExpiresAt ?? '') > this.clock()) return { ticket: fresh };
        return this.http.json(path + '/claims', detail, { leaseSeconds: 600 });
      });
      return { state: { ...s, ownsClaim: true, stage: 'quote' } };
    }
    if (s.stage === 'quote') {
      await c.effect('quote', { id, price: this.config.priceUSDC, deliverable: adapter.deliverable }, 'safe', async () => {
        let fresh = (await this.http.json(path, detail)).ticket;
        if (fresh.quote && ['quoted', 'accepted', 'paying', 'paid'].includes(fresh.state)) {
          requireThat(fresh.quote.amountAtomic === String(toAtomic(this.config.priceUSDC)) && fresh.quote.deliverable === adapter.deliverable && fresh.quote.contentType === 'application/json', 'quote_recovery_mismatch');
          return { ticket: fresh };
        }
        // Reconcile before renewing: never replace a quote or claim over a payment commitment.
        if (fresh.state === 'open' || fresh.state === 'claimed' && Date.parse(fresh.claimExpiresAt ?? '') <= this.clock()) {
          requireThat(!fresh.quote && !fresh.payment.operationId, 'claim_renewal_unsafe');
          fresh = (await this.http.json(path + '/claims', detail, { leaseSeconds: 600 })).ticket;
          c.record('seller_claim_renewed');
        }
        const expiresInSeconds = Math.min(600, Math.floor((Date.parse(fresh.expiresAt) - this.clock()) / 1000) - 5);
        requireThat(expiresInSeconds >= 30, 'ticket_expiring');
        return this.http.json(path + '/quotes', ticketResponse, { priceUSDC: this.config.priceUSDC, deliverable: adapter.deliverable, contentType: 'application/json', expiresInSeconds });
      });
      return { state: { ...s, stage: 'funding' } };
    }
    if (s.stage === 'funding') {
      if (t.state !== 'paid') {
        if (t.state !== 'paying' && t.quote && Date.parse(t.quote.expiresAt) <= this.clock()) return { state: { ...s, ownsClaim: false }, status: 'rejected' };
        return { state: s, waitMs: 5000 };
      }
      requireThat(t.quote && t.payment.operationId && t.payment.transaction, 'funding_reference_missing');
      // An authenticated service state is not the only funding check: inspect Base's matching transfer.
      await this.chain.confirmTransfer({ transaction: t.payment.transaction, from: t.buyer, to: this.address, amount: t.quote.amountAtomic });
      c.assertLease();
      new SellerLedger(this).recordFunding(t);
      const executed = await c.effect('execute', { inputHash: t.inputHash, transaction: t.payment.transaction }, 'safe', async () => adapter.output.parse(adapter.execute(t.input)));
      const output = JSON.parse(canonical(executed)) as unknown;
      return { state: { ...s, stage: 'deliver', operationId: t.payment.operationId, transaction: t.payment.transaction, quoteTermsHash: t.quote.termsHash, ...(t.negotiation ? { negotiationId: t.negotiation.reference.negotiationId, acceptedRevision: t.negotiation.reference.acceptedRevision, negotiationTermsHash: t.negotiation.reference.termsHash } : {}), output, outputHash: sha256(JSON.stringify(output)) } };
    }
    requireThat(s.stage === 'deliver' && s.outputHash && sha256(JSON.stringify(s.output)) === s.outputHash && t.state === 'paid', 'delivery_state_mismatch');
    const delivered = await c.effect('deliver', { id, hash: s.outputHash }, 'safe', () => this.http.json(path + '/results', ticketResponse, { contentType: 'application/json', result: s.output }));
    requireThat(delivered.ticket.id === id && delivered.ticket.merchantId === this.config.merchantId && ['delivered', 'accepted_by_buyer', 'disputed'].includes(delivered.ticket.state) && delivered.ticket.result.sha256 === s.outputHash, 'delivery_not_recorded');
    return { state: { ...s, stage: 'done' }, status: 'complete' };
  }
}
