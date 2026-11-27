export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const BASE_CHAIN = '0x2105';
const FUNDING_KEY = '402mob.wallet.funding.v1';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const fail = code => { throw new Error(code); };
const evmAddress = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value) && !/^0x0{40}$/i.test(value) ? value.toLowerCase() : fail('invalid_wallet_address');
const quantity = value => typeof value === 'string' && /^0x[0-9a-f]{1,64}$/i.test(value) ? BigInt(value) : fail('invalid_wallet_response');
const chain = value => '0x' + quantity(value).toString(16);
const account = values => Array.isArray(values) && values.length ? evmAddress(values[0]) : null;
const word = value => value.replace(/^0x/i, '').padStart(64, '0');
export function fundingAtomic(value) {
  if (!/^(?!0(?:\.0{1,6})?$)(0|[1-9][0-9]{0,5})(\.[0-9]{1,6})?$/.test(value)) fail('invalid_amount');
  const [whole, fraction = ''] = value.split('.'); return BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
}
export function fundingTransaction(from, to, atomic) {
  from = evmAddress(from); to = evmAddress(to);
  if (from === to || !/^[1-9][0-9]{0,11}$/.test(atomic)) fail('invalid_funding_terms');
  return { from, to: USDC, value: '0x0', chainId: BASE_CHAIN, data: '0xa9059cbb' + word(to) + word(BigInt(atomic).toString(16)) };
}

/** Provider names are unverified display text. Never load icons or use names to route funds. */
export function discoverBrowserWallets(target, changed = () => {}) {
  const found = new Map(), legacyIds = new WeakMap(); let sequence = 0;
  const usable = provider => { try { return provider && typeof provider.request === 'function'; } catch { return false; } };
  const announce = event => {
    try {
      const { info, provider } = event.detail;
      if (typeof info.uuid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(info.uuid) ||
          typeof info.name !== 'string' || typeof info.rdns !== 'string' || !usable(provider) || found.size >= 10) return;
      const id = info.uuid.toLowerCase();
      if ([...found.values()].some(entry => entry.provider === provider) || found.has(id)) return;
      const name = info.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 64) || 'Browser wallet';
      found.set(id, { id, name, provider, pendingRequestIsRejection: info.rdns === 'io.metamask' }); changed();
    } catch { /* Ignore malformed announcements without invoking the provider. */ }
  };
  target.addEventListener('eip6963:announceProvider', announce);
  const list = () => {
    const entries = [...found.values()], seen = new Set(entries.map(entry => entry.provider));
    let injected = [];
    try { injected = Array.isArray(target.ethereum?.providers) ? target.ethereum.providers : [target.ethereum]; } catch { /* Other announced wallets remain usable. */ }
    for (const provider of injected.slice(0, 10)) {
      if (!usable(provider) || seen.has(provider)) continue;
      if (!legacyIds.has(provider)) legacyIds.set(provider, 'legacy-' + sequence++);
      // Legacy injection has no reliable brand identity or provider-specific error contract.
      entries.push({ id: legacyIds.get(provider), name: 'Browser wallet (legacy)', provider, pendingRequestIsRejection: false }); seen.add(provider);
    }
    return entries;
  };
  return { list, scan: () => { target.dispatchEvent(new Event('eip6963:requestProvider')); changed(); },
    stop: () => target.removeEventListener('eip6963:announceProvider', announce) };
}

/** Non-secret, tab-scoped intent journal. No signer key or owner/agent bearer token is stored. */
export class FundingJournal {
  constructor(storage) { this.storage = storage; }
  read() {
    let raw; try { raw = this.storage.getItem(FUNDING_KEY); } catch { return fail('funding_storage_unavailable'); }
    if (!raw) return null;
    try {
      const r = JSON.parse(raw);
      if (![1, 2].includes(r.version) || !/^[0-9a-f-]{36}$/i.test(r.id) || r.asset !== USDC || r.chainId !== BASE_CHAIN ||
        !['unknown', 'submitted', 'confirming', 'confirmed', 'reverted', 'cancelled'].includes(r.status) || !Number.isSafeInteger(r.createdAt) ||
        !(r.hash === null || /^0x[0-9a-f]{64}$/i.test(r.hash))) throw Error();
      if (r.version === 2) { quantity(r.nonce); quantity(r.startBlock); }
      fundingTransaction(r.from, r.to, r.amountAtomic); return r;
    } catch { return fail('funding_record_invalid'); }
  }
  write(record) {
    try { const raw = JSON.stringify(record); this.storage.setItem(FUNDING_KEY, raw); if (this.storage.getItem(FUNDING_KEY) !== raw) throw Error(); }
    catch { fail('funding_storage_unavailable'); }
  }
  clear() { try { this.storage.removeItem(FUNDING_KEY); if (this.storage.getItem(FUNDING_KEY) !== null) throw Error(); } catch { fail('funding_storage_unavailable'); } }
}

/** The selected browser wallet holds the customer key. This adapter can only fund the selected agent address in Base USDC. */
export class BrowserWallet {
  constructor(provider, journal, changed = () => {}, options = {}) {
    this.pendingRequestIsRejection = options.pendingRequestIsRejection === true;
    this.provider = provider; this.journal = journal; this.changed = changed; this.revision = 0; this.generation = 0; this.closed = false;
    this.state = { account: null, chainId: null, usdcAtomic: null, ethAtomic: null }; this.review = null; this.busy = false;
    this.listeners = { accountsChanged: values => this.update({ account: account(values) }), chainChanged: value => this.update({ chainId: chain(value) }),
      disconnect: () => this.update({ account: null, chainId: null }) };
    for (const [name, fn] of Object.entries(this.listeners)) {
      const guarded = value => { if (!this.closed) { try { fn(value); } catch { this.update({ account: null, chainId: null }); } } };
      this.listeners[name] = guarded; this.provider.on?.(name, guarded);
    }
  }
  update(values) { this.revision++; this.review = null; this.state = { ...this.state, ...values, usdcAtomic: null, ethAtomic: null }; this.changed(); }
  assertCurrent(revision, generation = this.generation) { if (this.closed || revision !== this.revision || generation !== this.generation) fail('browser_wallet_changed'); }
  async identity() { return { account: account(await this.provider.request({ method: 'eth_accounts' })), chainId: chain(await this.provider.request({ method: 'eth_chainId' })) }; }
  async connect() {
    const generation = this.generation;
    await this.provider.request({ method: 'eth_requestAccounts' });
    if (this.closed || generation !== this.generation) fail('browser_wallet_changed');
    await this.refresh(); if (!this.state.account) fail('browser_wallet_account_required'); return this.state;
  }
  async refresh() {
    const revision = this.revision, generation = this.generation;
    const identity = await this.identity(); this.assertCurrent(revision, generation);
    if (identity.account !== this.state.account || identity.chainId !== this.state.chainId) this.update(identity);
    else { this.state = { ...identity, usdcAtomic: null, ethAtomic: null }; this.changed(); }
    if (!identity.account || identity.chainId !== BASE_CHAIN) return this.state;
    const current = this.revision;
    const [usdc, eth] = await Promise.all([
      this.provider.request({ method: 'eth_call', params: [{ to: USDC, data: '0x70a08231' + word(identity.account) }, 'latest'] }),
      this.provider.request({ method: 'eth_getBalance', params: [identity.account, 'latest'] }),
    ]);
    const after = await this.identity(); this.assertCurrent(current, generation);
    if (after.account !== identity.account || after.chainId !== BASE_CHAIN) { this.update(after); fail('browser_wallet_changed'); }
    this.state = { ...identity, usdcAtomic: quantity(usdc).toString(), ethAtomic: quantity(eth).toString() }; this.changed(); return this.state;
  }
  async switchBase() {
    const generation = this.generation;
    try { await this.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BASE_CHAIN }] }); }
    catch (error) {
      if (error.code !== 4902 || this.closed || generation !== this.generation) throw error;
      await this.provider.request({ method: 'wallet_addEthereumChain', params: [{ chainId: BASE_CHAIN, chainName: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.base.org'], blockExplorerUrls: ['https://basescan.org'] }] });
      if (this.closed || generation !== this.generation) fail('browser_wallet_changed');
      await this.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BASE_CHAIN }] });
    }
    if (this.closed || generation !== this.generation) fail('browser_wallet_changed');
    return this.refresh();
  }
  async prepareFunding(to, value) {
    if (this.busy || this.journal.read()) fail('funding_record_exists');
    this.review = null; const amountAtomic = fundingAtomic(value).toString();
    await this.refresh();
    if (!this.state.account || this.state.chainId !== BASE_CHAIN) fail('browser_wallet_base_required');
    const tx = fundingTransaction(this.state.account, to, amountAtomic);
    if (BigInt(this.state.usdcAtomic) < BigInt(amountAtomic)) fail('browser_wallet_usdc_insufficient');
    if (BigInt(this.state.ethAtomic) === 0n) fail('browser_wallet_gas_required');
    return this.review = Object.freeze({ id: crypto.randomUUID(), from: tx.from, to: evmAddress(to), amountAtomic, revision: this.revision, preparedAt: Date.now() });
  }
  async sendFunding(review, verifyRecipient) {
    if (this.busy || !review || review !== this.review || this.journal.read()) fail('funding_review_required');
    this.busy = true;
    try {
      this.assertCurrent(review.revision);
      if (Date.now() - review.preparedAt > 120000) fail('funding_review_expired');
      await this.refresh(); this.assertCurrent(review.revision);
      if (this.state.account !== review.from || this.state.chainId !== BASE_CHAIN) fail('browser_wallet_changed');
      if (BigInt(this.state.usdcAtomic) < BigInt(review.amountAtomic)) fail('browser_wallet_usdc_insufficient');
      if (BigInt(this.state.ethAtomic) === 0n) fail('browser_wallet_gas_required');
      const recipient = evmAddress(await verifyRecipient()); this.assertCurrent(review.revision);
      if (recipient !== review.to) fail('funding_recipient_changed');
      const startBlock = chain(await this.provider.request({ method: 'eth_blockNumber' }));
      const nonce = chain(await this.provider.request({ method: 'eth_getTransactionCount', params: [review.from, 'pending'] }));
      this.assertCurrent(review.revision);
      if (Date.now() - review.preparedAt > 120000) fail('funding_review_expired');
      const tx = { ...fundingTransaction(review.from, review.to, review.amountAtomic), nonce };
      const record = { version: 2, id: review.id, from: review.from, to: review.to, amountAtomic: review.amountAtomic, asset: USDC, chainId: BASE_CHAIN, nonce, startBlock, createdAt: Date.now(), status: 'unknown', hash: null };
      // Persist intent before invoking the wallet. Unknown results must never trigger an automatic second send.
      this.journal.write(record); this.review = null; this.changed();
      let hash;
      try { hash = await this.provider.request({ method: 'eth_sendTransaction', params: [tx] }); }
      catch (error) { if (error.code === 4001 || error.code === 4200 || error.code === -32002 && this.pendingRequestIsRejection) this.journal.clear(); else fail('funding_outcome_unknown'); throw error; }
      if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) fail('funding_outcome_unknown');
      const submitted = { ...record, status: 'submitted', hash };
      // Keep the hash available to the caller even if storage fails after broadcast.
      try { this.journal.write(submitted); } catch { const e = new Error('funding_hash_not_saved'); e.record = submitted; throw e; }
      return submitted;
    } finally { this.busy = false; this.changed(); }
  }
  async checkFunding(hashInput) {
    if (this.busy) fail('funding_request_pending');
    this.busy = true;
    try {
      const record = this.journal.read(); if (!record) fail('funding_record_missing');
      const hash = hashInput || record.hash;
      if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) fail('funding_hash_required');
      // Old records have no nonce/broadcast boundary. Their original returned hash is the only safe anchor.
      if (record.version === 1 && (!record.hash || hash.toLowerCase() !== record.hash.toLowerCase())) fail('funding_legacy_recovery_required');
      const revision = this.revision;
      if (chain(await this.provider.request({ method: 'eth_chainId' })) !== BASE_CHAIN) fail('browser_wallet_base_required');
      const tx = await this.provider.request({ method: 'eth_getTransactionByHash', params: [hash] });
      const expected = fundingTransaction(record.from, record.to, record.amountAtomic);
      if (!tx) fail('funding_transaction_unavailable');
      if ((tx.hash && tx.hash.toLowerCase() !== hash.toLowerCase()) || evmAddress(tx.from) !== expected.from ||
        quantity(tx.value) !== 0n || (tx.chainId && chain(tx.chainId) !== BASE_CHAIN)) fail('funding_transaction_mismatch');
      if (record.version === 2 && quantity(tx.nonce) !== quantity(record.nonce)) fail('funding_nonce_mismatch');
      const transfer = evmAddress(tx.to) === USDC.toLowerCase() && tx.input?.toLowerCase() === expected.data;
      const cancellation = record.version === 2 && evmAddress(tx.to) === expected.from && tx.input === '0x';
      if (!transfer && !cancellation) fail('funding_transaction_mismatch');
      const receipt = await this.provider.request({ method: 'eth_getTransactionReceipt', params: [hash] });
      let status = 'submitted';
      if (receipt) {
        if (receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()) fail('funding_transaction_mismatch');
        if (record.version === 2 && quantity(receipt.blockNumber) <= quantity(record.startBlock)) fail('funding_transaction_predates_intent');
        if (receipt.status === '0x0') status = 'reverted';
        else if (receipt.status === '0x1' && cancellation) status = 'cancelled';
        else if (receipt.status === '0x1') {
          const matches = receipt.logs?.filter(log => log.address?.toLowerCase() === USDC.toLowerCase() &&
            log.topics?.length === 3 && log.topics[0]?.toLowerCase() === TRANSFER_TOPIC &&
            log.topics[1]?.toLowerCase() === '0x' + word(record.from) && log.topics[2]?.toLowerCase() === '0x' + word(record.to) &&
            log.data?.toLowerCase() === '0x' + word(BigInt(record.amountAtomic).toString(16)));
          if (matches?.length !== 1) fail('funding_transfer_mismatch');
          status = 'confirmed';
        } else fail('invalid_wallet_response');
        const tip = quantity(await this.provider.request({ method: 'eth_blockNumber' }));
        if (tip < quantity(receipt.blockNumber) + 2n) status = 'confirming';
      }
      if (chain(await this.provider.request({ method: 'eth_chainId' })) !== BASE_CHAIN) fail('browser_wallet_base_required');
      this.assertCurrent(revision);
      if (this.journal.read()?.id !== record.id) fail('funding_record_changed');
      const next = { ...record, hash, status }; this.journal.write(next); this.changed(); return next;
    } finally { this.busy = false; this.changed(); }
  }
  disconnect() {
    this.closed = true; this.generation++; this.update({ account: null, chainId: null });
    for (const [name, fn] of Object.entries(this.listeners)) this.provider.removeListener?.(name, fn);
  }
}
