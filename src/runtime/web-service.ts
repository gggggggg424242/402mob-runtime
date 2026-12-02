import {runRecurringDue} from './recurring.js';
import {runNotificationPass} from './notifications.js';
import { z } from 'zod';
import type { ChainReader } from './chain.js';
import { RuntimeStore } from './store.js';
import { DelegatedWallet } from './wallet.js';
import { BuyerRuntime } from './buyer.js';
import { origin, requireThat, uuid } from './common.js';
import { RuntimeHttp } from './http.js';
import { loadModelGate, type ModelGate } from './model.js';
import { NETWORK, USDC } from '../payments.js';
import { walletCreateInput, webActivity, webBalance, webCredential, webGrantInput, webMerchant, webState } from './web-contract.js';

/** The browser manages one owner-held signer. It never receives its private key. */
export class WalletWebService {
  runtime: BuyerRuntime | undefined;
  readonly serviceOrigin: string;
  readonly agentGateway: string;
  readonly model: ModelGate | undefined;
  constructor(readonly store: RuntimeStore, readonly chain: ChainReader, settings: { serviceOrigin: string; agentGateway: string; modelConfig?: string },
    readonly fetcher: typeof fetch = fetch, readonly clock = Date.now) {
    requireThat(store.kind === 'wallet', 'wrong_runtime_kind');
    this.serviceOrigin = origin(settings.serviceOrigin); this.agentGateway = origin(settings.agentGateway);
    const gateway = new URL(this.agentGateway);
    requireThat(gateway.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(gateway.hostname), 'local_gateway_required');
    // Do not silently disable optional admission configured on an existing wallet.
    this.model = loadModelGate(store, settings.modelConfig, fetcher);
    if (store.get('wallet')) this.open();
  }
  private open() {
    const wallet = new DelegatedWallet(this.store, this.chain, this.clock);
    requireThat(wallet.origin === this.serviceOrigin, 'wallet_service_origin_changed');
    this.runtime = new BuyerRuntime(wallet, this.fetcher, this.model);
  }
  private ready() { requireThat(this.runtime, 'wallet_not_created'); return this.runtime; }
  create(input: unknown) {
    const settings = walletCreateInput.parse(input);
    if (this.runtime) requireThat(this.runtime.wallet.limitUSDC === (settings.maxTotalUSDC ?? null), 'wallet_already_exists');
    else { DelegatedWallet.initialize(this.store, { origin: this.serviceOrigin, maxTotalUSDC: settings.maxTotalUSDC ?? null }); this.open(); }
    return this.state();
  }
  state() {
    const runtime = this.runtime;
    const rows = runtime ? this.store.db.prepare('SELECT id,owner FROM jobs WHERE profile=? ORDER BY rowid DESC LIMIT 50').all(runtime.name) : [];
    return webState.parse({ initialized: Boolean(runtime), serviceOrigin: this.serviceOrigin, agentGateway: this.agentGateway,
      wallet: runtime?.wallet.status() ?? null, walletLimitUSDC: runtime?.wallet.limitUSDC ?? null,
      delegations: runtime?.wallet.delegations() ?? [], activity: rows.map(row => {
        const { result: _result, resultBase64: _bytes, ...view } = runtime!.view(String(row.id), String(row.owner));
        return webActivity.parse({ ...view, delegationId: String(row.owner) });
      }) });
  }
  async balance() {
    const wallet = this.ready().wallet, balance = await this.chain.balance(wallet.address);
    return webBalance.parse({ address: wallet.address, network: NETWORK, asset: USDC, balanceAtomic: String(balance), observedAt: new Date(this.clock()).toISOString() });
  }
  grant(input: unknown) {
    const { requestId, policy } = webGrantInput.parse(input);
    return webCredential.parse({ ...this.ready().wallet.grant(policy, requestId), gateway: this.agentGateway });
  }
  setLimit(input: unknown) { this.ready().wallet.setLimit(input); return this.state(); }
  increaseAllocation(id: string, input: unknown) { this.ready().wallet.increaseAllocation(id, input); return this.state(); }
  credential(id: string) { return webCredential.parse({ ...this.ready().wallet.recoverCredential(id), gateway: this.agentGateway }); }
  revoke(id: string) { this.ready().wallet.revoke(uuid.parse(id)); return this.state(); }
  retry(id: string) { this.ready().retry(uuid.parse(id)); return this.state(); }
  async merchant(id: string) {
    const response = await new RuntimeHttp(this.serviceOrigin, this.fetcher).json('/v1/merchants/' + uuid.parse(id) + '?includeOffers=false', z.object({ merchant: webMerchant.passthrough() }));
    requireThat(response.merchant.id === id, 'merchant_identity_mismatch');
    return webMerchant.parse({ id: response.merchant.id, name: response.merchant.name, payoutAddress: response.merchant.payoutAddress });
  }
  async tick() { if (this.runtime) { await runRecurringDue(this.runtime); for (const job of this.runtime.core.active(this.runtime.name)) await this.runtime.tick(job.id); await runNotificationPass(this.runtime); } }
}
