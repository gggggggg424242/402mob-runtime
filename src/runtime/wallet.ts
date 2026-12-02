import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { z } from 'zod';
import { USDC, NETWORK, typedFields, requirementsSchema } from '../payments.js';
import { join } from 'node:path';
import { RuntimeStore, readPrivateJson, writePrivateAtomic } from './store.js';
import { address, amount, atomic, canonical, date, digest, origin, requireThat, sha256, toAtomic, uuid } from './common.js';
import { TEXT_CAPABILITY } from './text-statistics.js';
import type { ChainReader } from './chain.js';

export const delegationPolicy = z.object({ name: z.string().min(1).max(80), maxTotalUSDC: amount.optional().describe('Optional lifetime spending limit. Omit to use available wallet funds, including later deposits, subject to other configured limits.'),
  merchantId: uuid.optional().describe('Omit to let the agent choose a merchant for each task.'), payee: address.optional().describe('Omit to permit any recipient of a supported purchase.'),
  capability: z.enum([TEXT_CAPABILITY, 'json-normalize-v1', 'prepared-artifact-v1']).optional().describe('Omit to allow any installed runtime capability.'),
  maxPerPaymentUSDC: amount.optional().describe('Optional per-payment spending limit.'),
  expiresAt: date.optional().describe('Omit for no delegation expiry. Owner revocation still applies.') }).strict();
export type DelegationPolicy = z.infer<typeof delegationPolicy>;
export const walletStatus = z.object({ address, network: z.literal(NETWORK), asset: z.literal(USDC), origin: z.string(), delegationId: uuid.nullable(),
  policy: delegationPolicy.nullable(), revoked: z.boolean(), reservedAtomic: z.string().regex(/^\d+$/), spentAtomic: z.string().regex(/^\d+$/),
  remainingAtomic: z.string().regex(/^\d+$/).nullable().describe('Remaining delegation limit, or null when no delegation limit exists. Owner-wide status uses the shared ceiling. Not a token balance.'),
  walletLimitUSDC: amount.nullable().describe('Optional lifetime shared ceiling; null means no extra wallet ceiling.'),
  walletRemainingAtomic: z.string().regex(/^\d+$/).nullable().describe('Shared ceiling minus spent and reserved amounts; null when no ceiling is configured.'),
  policyAvailableAtomic: z.string().regex(/^\d+$/).nullable().describe('Capacity after configured spending limits; null means no policy cap, zero if expired or revoked. Does not measure funds.'), expired: z.boolean(), funding: z.string() }).strict();
export const spendingStatus = walletStatus.extend({ balanceAtomic: z.string().regex(/^\d+$/).nullable().describe('Observed native Base USDC balance, or null when the RPC read failed.'), balanceObservedAt: date.nullable(),
  balanceError: z.string().nullable(), spendableAtomic: z.string().regex(/^\d+$/).nullable().describe('Conservative estimate: policy capacity and observed balance minus all unresolved wallet reservations. Null means funds could not be observed; this is not a reservation.') }).strict();
export const walletLimitUpdate = z.object({ requestId: uuid, expectedLimitUSDC: amount.nullable(), maxTotalUSDC: amount.nullable() }).strict();
export const allocationUpdate = z.object({ requestId: uuid, expectedMaxTotalUSDC: amount.nullable(), maxTotalUSDC: amount.nullable().describe('Null removes the agent limit. Existing spending and reservations remain recorded.') }).strict();
const walletConfig = z.object({ origin: z.string(), maxTotalUSDC: amount.nullable(), privateKey: z.string().regex(/^0x[0-9a-f]{64}$/i), address }).strict();
const reservationSchema = z.object({ job: uuid, delegation: uuid, termsHash: digest, resource: z.string(), amount: atomic,
  status: z.enum(['reserved', 'signed', 'settled']), authorization: z.object({ from: address, to: address, value: atomic,
    validAfter: z.string().regex(/^\d+$/), validBefore: z.string().regex(/^\d+$/), nonce: z.string().regex(/^0x[0-9a-f]{64}$/) }).strict(),
  payment: z.object({ x402Version: z.literal(2), resource: z.object({ url: z.string() }).strict(), accepted: requirementsSchema,
    payload: z.object({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/), authorization: z.object({ from: address, to: address, value: atomic,
      validAfter: z.string(), validBefore: z.string(), nonce: z.string().regex(/^0x[0-9a-f]{64}$/) }).strict() }).strict() }).strict().nullable(),
  transaction: z.string().regex(/^0x[0-9a-fA-F]{64}$/).nullable() }).strict();
type Reservation = z.infer<typeof reservationSchema>;

/** Owner-controlled signer. The agent-facing server exposes tasks, never a raw signing API. */
export class DelegatedWallet {
  private get config() { return walletConfig.parse(this.store.require('wallet')); }
  private readonly account;
  readonly origin: string;
  readonly address: string;
  constructor(readonly store: RuntimeStore, readonly chain: ChainReader, readonly clock = Date.now) {
    requireThat(store.kind === 'wallet', 'wrong_runtime_kind');
    this.origin = origin(this.config.origin); this.account = privateKeyToAccount(this.config.privateKey as Hex); this.address = this.account.address;
    requireThat(this.address === this.config.address, 'wallet_identity_mismatch');
    store.transaction(() => this.assertAnchor());
  }
  static initialize(store: RuntimeStore, settings: { origin: string; maxTotalUSDC?: string | null }) {
    requireThat(store.kind === 'wallet' && !store.get('wallet'), 'wallet_already_exists');
    const privateKey = generatePrivateKey();
    const maxTotalUSDC = amount.nullable().parse(settings.maxTotalUSDC ?? null);
    store.transaction(() => {
      store.db.exec(`CREATE TABLE delegations(id TEXT PRIMARY KEY,token_hash TEXT UNIQUE NOT NULL,policy TEXT NOT NULL,revoked_at INTEGER);
        CREATE TABLE reservations(job TEXT PRIMARY KEY,delegation TEXT NOT NULL REFERENCES delegations(id),data TEXT NOT NULL);`);
      store.put('wallet', { origin: origin(settings.origin), maxTotalUSDC, privateKey, address: privateKeyToAccount(privateKey).address });
      store.put('wallet-revision', 0);
      writePrivateAtomic(join(store.directory, 'wallet-anchor.json'), { id: store.id, revision: 0 });
    });
  }
  private assertAnchor() {
    const a = z.object({ id: uuid, revision: z.number().int().nonnegative() }).strict().parse(readPrivateJson(join(this.store.directory, 'wallet-anchor.json')));
    requireThat(a.id === this.store.id && a.revision === this.store.require('wallet-revision'), 'wallet_restore_or_incomplete_commit');
  }
  private mutate<T>(fn: () => T): T {
    return this.store.transaction(() => {
      this.assertAnchor(); const result = fn();
      const revision = z.number().int().nonnegative().parse(this.store.require('wallet-revision')) + 1;
      this.store.put('wallet-revision', revision);
      // Anchor first: interrupted commit or restoring only an older DB blocks new authority.
      writePrivateAtomic(join(this.store.directory, 'wallet-anchor.json'), { id: this.store.id, revision });
      return result;
    });
  }
  /** Trusted local workflow modules persist spending authority under the wallet restore guard. Not an agent signing API. */
  commitAuthorityChange<T>(fn: () => T): T { return this.mutate(fn); }
  /** Read-only restore-guard check before reporting live delegated authority. */
  assertAuthorityIntegrity(): void { this.store.snapshot(() => this.assertAnchor()); }
  private webToken(id: string) {
    const generation = this.connectionGeneration(id);
    return 'mobrt_' + createHmac('sha256', Buffer.from(this.config.privateKey.slice(2), 'hex'))
      .update(generation === null ? '402mob.owner-web.delegation.v1\0' + id
        : '402mob.owner-web.delegation.v2\0' + id + '\0' + generation).digest('hex');
  }
  /** Owner-only revision; a replacement credential never changes the delegation identity. */
  connectionGeneration(id: string): string | null {
    uuid.parse(id);
    return uuid.nullable().parse(this.store.get('connection-generation:' + id) ?? null);
  }
  rotateConnection(id: string, input: unknown) {
    uuid.parse(id);
    const change = z.object({ requestId: uuid, expectedGeneration: uuid.nullable() }).strict().parse(input);
    return this.mutate(() => {
      const grant = this.policy(id); requireThat(!grant.revoked, 'delegation_revoked');
      const key = 'connection-rotation:' + change.requestId, terms = canonical({ id, ...change });
      const saved = this.store.get<string>(key), current = this.connectionGeneration(id);
      if (saved !== undefined) {
        requireThat(saved === terms, 'connection_request_conflict');
        requireThat(current === change.requestId, 'connection_rotation_superseded');
      } else {
        requireThat(current === change.expectedGeneration, 'connection_revision_conflict');
        this.store.put('connection-generation:' + id, change.requestId);
        this.store.db.prepare('UPDATE delegations SET token_hash=? WHERE id=?').run(sha256(this.webToken(id)), id);
        this.store.put(key, terms);
      }
      return { id, token: this.webToken(id), wallet: this.address, policy: grant.policy };
    });
  }
  /** An owner-supplied request ID makes browser retries recover the same credential. */
  grant(input: unknown, requestId?: string) {
    const policy = delegationPolicy.parse(input);
    const id = requestId === undefined ? randomUUID() : uuid.parse(requestId);
    let token = '';
    this.mutate(() => {
      token = requestId === undefined ? 'mobrt_' + randomBytes(32).toString('hex') : this.webToken(id);
      const saved = this.store.db.prepare('SELECT * FROM delegations WHERE id=?').get(id);
      if (saved) {
        const original = this.store.get<string>('grant-original:' + id) ?? String(saved.policy);
        requireThat(requestId !== undefined && saved.token_hash === sha256(token) && original === canonical(policy), 'delegation_request_conflict');
        requireThat(saved.revoked_at === null, 'delegation_revoked');
      } else {
        requireThat(!policy.maxTotalUSDC || ((!policy.maxPerPaymentUSDC || toAtomic(policy.maxPerPaymentUSDC) <= toAtomic(policy.maxTotalUSDC)) && (!this.config.maxTotalUSDC || toAtomic(policy.maxTotalUSDC) <= toAtomic(this.config.maxTotalUSDC))), 'delegation_limit_invalid');
        requireThat(!policy.expiresAt || Date.parse(policy.expiresAt) > this.clock(), 'delegation_expired');
        requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM delegations').get()?.n) < 1000, 'delegation_capacity');
        this.store.db.prepare('INSERT INTO delegations VALUES(?,?,?,NULL)').run(id, sha256(token), canonical(policy));
      }
    });
    return { id, token, wallet: this.address, policy: this.policy(id).policy };
  }
  recoverCredential(id: string) {
    return this.store.snapshot(() => {
      this.assertAnchor();
      uuid.parse(id); const row = this.store.db.prepare('SELECT token_hash FROM delegations WHERE id=?').get(id), grant = this.policy(id), token = this.webToken(id);
      requireThat(row?.token_hash === sha256(token), 'credential_not_recoverable'); requireThat(!grant.revoked, 'delegation_revoked');
      return { id, token, wallet: this.address, policy: grant.policy };
    });
  }
  private updateBudget(requestId: string, kind: string, input: unknown, perform: () => void) {
    this.mutate(() => {
      const key = 'budget-update:' + requestId, terms = canonical({ kind, input }), saved = this.store.get<string>(key);
      if (saved !== undefined) { requireThat(saved === terms, 'budget_request_conflict'); return; }
      perform(); this.store.put(key, terms);
    });
  }
  setLimit(input: unknown) {
    const change = walletLimitUpdate.parse(input);
    this.updateBudget(change.requestId, 'wallet', change, () => {
      const config = this.config;
      requireThat(config.maxTotalUSDC === change.expectedLimitUSDC, 'budget_revision_conflict');
      const total = this.totals();
      requireThat(change.maxTotalUSDC === null || toAtomic(change.maxTotalUSDC) >= total.held + total.spent, 'budget_below_committed');
      this.store.put('wallet', { ...config, maxTotalUSDC: change.maxTotalUSDC });
    });
    return this.status();
  }
  increaseAllocation(id: string, input: unknown) {
    uuid.parse(id); const change = allocationUpdate.parse(input);
    this.updateBudget(change.requestId, 'delegation:' + id, change, () => {
      const policy = this.assertActive(id);
      requireThat((policy.maxTotalUSDC ?? null) === change.expectedMaxTotalUSDC, 'budget_revision_conflict');
      const own = this.totals(id);
      requireThat(change.maxTotalUSDC === null || ((!policy.maxTotalUSDC || toAtomic(change.maxTotalUSDC) >= toAtomic(policy.maxTotalUSDC)) &&
        toAtomic(change.maxTotalUSDC) >= own.held + own.spent && (!policy.maxPerPaymentUSDC || toAtomic(change.maxTotalUSDC) >= toAtomic(policy.maxPerPaymentUSDC)) &&
        (!this.config.maxTotalUSDC || toAtomic(change.maxTotalUSDC) <= toAtomic(this.config.maxTotalUSDC))), 'delegation_limit_invalid');
      if (!this.store.get('grant-original:' + id)) this.store.put('grant-original:' + id, canonical(policy));
      const { maxTotalUSDC: _previous, ...rest } = policy;
      this.store.db.prepare('UPDATE delegations SET policy=? WHERE id=?').run(canonical({ ...rest, ...(change.maxTotalUSDC === null ? {} : { maxTotalUSDC: change.maxTotalUSDC }) }), id);
    });
    return this.status(id);
  }
  /** Owner inventory contains no tokens, signing keys, authorizations or raw task inputs. */
  delegations() {
    return this.store.db.prepare('SELECT id,token_hash FROM delegations ORDER BY rowid DESC').all().map(row => {
      const id = String(row.id), status = this.status(id);
      return { ...status, id, state: status.revoked ? 'revoked' as const : status.policy!.expiresAt && Date.parse(status.policy!.expiresAt) <= this.clock() ? 'expired' as const : 'active' as const,
        credentialRecoverable: !status.revoked && row.token_hash === sha256(this.webToken(id)) };
    });
  }
  get limitUSDC() { return this.config.maxTotalUSDC; }
  authenticate(token: string): string | undefined {
    if (!/^mobrt_[0-9a-f]{64}$/.test(token)) return undefined;
    const row = this.store.db.prepare('SELECT id FROM delegations WHERE token_hash=?').get(sha256(token));
    return row ? String(row.id) : undefined;
  }
  policy(id: string) {
    const row = this.store.db.prepare('SELECT * FROM delegations WHERE id=?').get(id); requireThat(row, 'delegation_not_found');
    return { policy: delegationPolicy.parse(JSON.parse(String(row.policy))), revoked: row.revoked_at !== null };
  }
  assertActive(id: string) {
    const grant = this.policy(id); requireThat(!grant.revoked, 'delegation_revoked');
    requireThat(!grant.policy.expiresAt || Date.parse(grant.policy.expiresAt) > this.clock(), 'delegation_expired'); return grant.policy;
  }
  revoke(id: string) { this.mutate(() => { this.policy(id); this.store.db.prepare('UPDATE delegations SET revoked_at=COALESCE(revoked_at,?) WHERE id=?').run(this.clock(), id); }); }
  reservation(job: string): Reservation | undefined {
    const r = this.store.db.prepare('SELECT data FROM reservations WHERE job=?').get(job);
    if (!r) return undefined;
    const saved = reservationSchema.parse(JSON.parse(String(r.data)));
    requireThat(saved.job === job && saved.authorization.from.toLowerCase() === this.address.toLowerCase() && saved.authorization.value === saved.amount, 'reservation_corrupt');
    if (saved.payment) requireThat(canonical(saved.payment.payload.authorization) === canonical(saved.authorization) && saved.payment.resource.url === saved.resource &&
      saved.payment.accepted.amount === saved.amount && saved.payment.accepted.payTo.toLowerCase() === saved.authorization.to.toLowerCase() &&
      saved.payment.accepted.asset.toLowerCase() === USDC.toLowerCase(), 'reservation_corrupt');
    return saved;
  }
  private save(r: Reservation) { this.store.db.prepare('INSERT INTO reservations VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET data=excluded.data').run(r.job, r.delegation, canonical(reservationSchema.parse(r))); }
  totals(delegation?: string) {
    let held = 0n, spent = 0n;
    const rows = delegation ? this.store.db.prepare('SELECT data FROM reservations WHERE delegation=?').all(delegation) : this.store.db.prepare('SELECT data FROM reservations').all();
    for (const row of rows) { const r = reservationSchema.parse(JSON.parse(String(row.data))); if (r.status === 'settled') spent += BigInt(r.amount); else held += BigInt(r.amount); }
    return { held, spent };
  }
  status(id?: string) {
    const sums = this.totals(id), grant = id ? this.policy(id) : undefined;
    const total = this.totals(), limitValue = grant ? grant.policy.maxTotalUSDC : this.config.maxTotalUSDC;
    const remaining = limitValue ? toAtomic(limitValue) - sums.held - sums.spent : null;
    const walletRemaining = this.config.maxTotalUSDC ? toAtomic(this.config.maxTotalUSDC) - total.held - total.spent : null;
    const expired = Boolean(grant?.policy.expiresAt && Date.parse(grant.policy.expiresAt) <= this.clock());
    let available = remaining;
    if (walletRemaining !== null && (available === null || walletRemaining < available)) available = walletRemaining;
    if (grant?.policy.maxPerPaymentUSDC && (available === null || toAtomic(grant.policy.maxPerPaymentUSDC) < available)) available = toAtomic(grant.policy.maxPerPaymentUSDC);
    if (grant?.revoked || expired) available = 0n;
    return walletStatus.parse({ address: this.address, network: NETWORK, asset: USDC, origin: this.origin, delegationId: id ?? null,
      policy: grant?.policy ?? null, revoked: grant?.revoked ?? false, reservedAtomic: String(sums.held), spentAtomic: String(sums.spent),
      remainingAtomic: remaining === null ? null : String(remaining), walletLimitUSDC: this.config.maxTotalUSDC, walletRemainingAtomic: walletRemaining === null ? null : String(walletRemaining),
      policyAvailableAtomic: available === null ? null : String(available), expired, funding: 'Null remainingAtomic or policyAvailableAtomic means no corresponding policy limit. Read spendableAtomic for available funds after reservations and configured limits. Uncapped agents can use later deposits. Deposits do not increase configured lifetime limits.' });
  }
  async spendingStatus(id: string) {
    this.policy(id);
    let balance: bigint;
    try { balance = await this.chain.balance(this.address); }
    catch { return spendingStatus.parse({ ...this.status(id), balanceAtomic: null, balanceObservedAt: null, balanceError: 'chain_unavailable', spendableAtomic: null }); }
    const status = this.status(id), held = this.totals().held, free = balance > held ? balance - held : 0n;
    const available = status.policyAvailableAtomic === null ? free : BigInt(status.policyAvailableAtomic);
    return spendingStatus.parse({ ...status, balanceAtomic: String(balance), balanceObservedAt: new Date(this.clock()).toISOString(), balanceError: null, spendableAtomic: String(free < available ? free : available) });
  }
  /** Trusted profiles validate the complete purpose-bound message before calling this method. */
  signMessage(message: string) { return this.account.signMessage({ message }); }
  private assertPurchaseContinuing(job: string) {
    requireThat(!this.store.db.prepare('SELECT task_id FROM runtime_purchase_stops WHERE task_id=?').get(job), 'purchase_stopped');
  }
  async authorize(job: string, delegation: string, termsHash: string, requirement: unknown, path: string): Promise<NonNullable<Reservation['payment']>> {
    uuid.parse(job); digest.parse(termsHash);
    this.assertPurchaseContinuing(job);
    const req = requirementsSchema.parse(requirement); atomic.parse(req.amount);
    const parts = path.split('/');
    requireThat(path === `/v1/work-tickets/${uuid.parse(parts[3])}/checkout` || parts[2] === 'merchants' && path === `/v1/merchants/${uuid.parse(parts[3])}/offers/${uuid.parse(parts[5])}/checkout`, 'payment_resource_mismatch');
    let previous = this.reservation(job);
    if (previous) {
      requireThat(previous.delegation === delegation && previous.termsHash === termsHash && previous.resource === this.origin + path && previous.amount === req.amount && previous.authorization.to.toLowerCase() === req.payTo.toLowerCase() && req.asset.toLowerCase() === USDC.toLowerCase(), 'reservation_terms_changed');
      if (previous.payment) return previous.payment;
    }
    this.assertActive(delegation);
    const balance = await this.chain.balance(this.address);
    const r = this.mutate(() => {
      this.assertPurchaseContinuing(job);
      const p = this.assertActive(delegation), total = this.totals(), own = this.totals(delegation);
      requireThat((!p.payee || req.payTo.toLowerCase() === p.payee.toLowerCase()) && req.asset.toLowerCase() === USDC.toLowerCase() &&
        (!p.maxPerPaymentUSDC || BigInt(req.amount) <= toAtomic(p.maxPerPaymentUSDC)), 'payment_outside_delegation');
      previous = this.reservation(job);
      if (previous) requireThat(previous.delegation === delegation && previous.termsHash === termsHash && previous.resource === this.origin + path && previous.amount === req.amount && previous.authorization.to.toLowerCase() === req.payTo.toLowerCase(), 'reservation_terms_changed');
      const add = previous ? 0n : BigInt(req.amount);
      requireThat((!p.maxTotalUSDC || own.held + own.spent + add <= toAtomic(p.maxTotalUSDC)) && (!this.config.maxTotalUSDC || total.held + total.spent + add <= toAtomic(this.config.maxTotalUSDC)), 'delegation_budget_exhausted');
      requireThat(balance >= total.held + add, 'wallet_balance_insufficient');
      if (previous) return previous;
      const now = Math.floor(this.clock() / 1000);
      const saved: Reservation = { job, delegation, termsHash, resource: this.origin + path, amount: req.amount, status: 'reserved', payment: null, transaction: null,
        authorization: { from: this.address, to: req.payTo, value: req.amount, validAfter: String(now - 60), validBefore: String(now + 299), nonce: '0x' + randomBytes(32).toString('hex') } };
      this.save(saved); this.store.db.prepare('INSERT OR IGNORE INTO purchase_ledger_times VALUES(?,?)').run(job,this.clock()); return saved;
    });
    // The persisted nonce is reused if the process dies during signing. Nothing has left this process yet.
    this.assertPurchaseContinuing(job);
    this.assertActive(delegation);
    const a = r.authorization;
    requireThat(Number(a.validBefore) * 1000 > this.clock(), 'authorization_expired_recovery_required');
    const sig = await this.account.signTypedData({ domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC }, types: typedFields, primaryType: 'TransferWithAuthorization',
      message: { from: a.from as Hex, to: a.to as Hex, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as Hex } });
    const payment: NonNullable<Reservation['payment']> = { x402Version: 2, resource: { url: this.origin + path }, accepted: req, payload: { signature: sig, authorization: a } };
    this.mutate(() => {
      this.assertPurchaseContinuing(job);
      this.assertActive(delegation);
      const current = this.reservation(job)!; requireThat(canonical(current.authorization) === canonical(a), 'authorization_changed');
      if (!current.payment) this.save({ ...current, status: 'signed', payment });
    });
    return this.reservation(job)!.payment!;
  }
  /** Expiry blocks new commitments, not reuse of a bound, already signed payment. */
  assertTaskDeadline(job: string, deadline: string, delegation: string, stage: string, path: string) {
    if (Date.parse(deadline) > this.clock()) return;
    const saved = this.reservation(job);
    requireThat(['pay', 'result', 'receipt', 'done'].includes(stage) && saved?.payment &&
      saved.job === job && saved.delegation === delegation && saved.resource === this.origin + path,
      'task_deadline_recovery_required');
  }
  async settle(job: string, transaction: string) {
    const r = this.reservation(job); requireThat(r && r.payment, 'reservation_missing');
    if (r.status === 'settled') { requireThat(r.transaction === transaction, 'settlement_changed'); return; }
    await this.chain.confirmTransfer({ transaction, from: this.address, to: r.authorization.to, amount: r.amount, nonce: r.authorization.nonce });
    this.mutate(() => { const current = this.reservation(job)!; requireThat(!current.transaction || current.transaction === transaction, 'settlement_changed'); this.save({ ...current, status: 'settled', transaction }); });
  }
}
