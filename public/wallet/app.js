import { USDC, BASE_CHAIN, BrowserWallet, FundingJournal, discoverBrowserWallets } from './browser-wallet.js?v=1';
export { USDC };
export function localGateway(value) {
  const u = new URL(value);
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname) || !u.port || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('local_gateway_required');
  return u.origin;
}
export function initialGateway(pageUrl) {
  const page = new URL(pageUrl);
  return page.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(page.hostname) && page.pathname === '/'
    ? localGateway(page.origin) : 'http://127.0.0.1:4032';
}
export function formatUSDC(value) {
  if (!/^\d+$/.test(String(value))) throw new Error('invalid_amount');
  const n = BigInt(value), fraction = String(n % 1000000n).padStart(6, '0').replace(/0+$/, '');
  return String(n / 1000000n) + (fraction ? '.' + fraction : '.00');
}
export function amount(value) {
  if (!/^(?!0(?:\.0{1,6})?$)(0|[1-9][0-9]{0,5})(\.[0-9]{1,6})?$/.test(value)) throw new Error('invalid_amount');
  const [whole, part = ''] = value.split('.'); return BigInt(whole) * 1000000n + BigInt(part.padEnd(6, '0'));
}
export function delegationInput(values, requestId, now = Date.now()) {
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!id.test(requestId)) throw new Error('invalid_request_id');
  if (typeof values.name !== 'string' || !values.name || values.name.length > 80) throw new Error('invalid_agent_name');
  const policy = { name: values.name };
  for (const key of ['maxTotalUSDC', 'merchantId', 'payee', 'capability', 'maxPerPaymentUSDC', 'expiresAt']) {
    if (values[key] !== undefined && values[key] !== '') policy[key] = values[key];
  }
  if (policy.merchantId !== undefined && !id.test(policy.merchantId)) throw new Error('invalid_merchant_id');
  if (policy.payee !== undefined && (!/^0x[0-9a-f]{40}$/i.test(policy.payee) || /^0x0{40}$/i.test(policy.payee))) throw new Error('invalid_payee');
  if (policy.capability !== undefined && !['text-statistics-v1', 'json-normalize-v1', 'prepared-artifact-v1'].includes(policy.capability)) throw new Error('unsupported_capability');
  if (policy.maxTotalUSDC !== undefined) amount(policy.maxTotalUSDC);
  if (policy.maxPerPaymentUSDC !== undefined) {
    const perPayment = amount(policy.maxPerPaymentUSDC);
    if (policy.maxTotalUSDC !== undefined && perPayment > amount(policy.maxTotalUSDC)) throw new Error('delegation_limit_invalid');
  }
  if (policy.expiresAt !== undefined) {
    const expiry = new Date(policy.expiresAt);
    if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= now) throw new Error('delegation_expired');
    policy.expiresAt = expiry.toISOString();
  }
  return { requestId, policy };
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  let gateway = 'http://127.0.0.1:4032', session = null, state = null, epoch = 0, pending = null, sent = false, refreshing = null;
  let budgetTarget = null, budgetPending = null, agentConnection = null;
  let customer = null, fundingReview = null, fundingEpoch = null, fundingMemory = null;
  let fundingJournal;
  try { fundingJournal = new FundingJournal(window.sessionStorage); } catch { fundingJournal = new FundingJournal(null); }
  const messages = {
    local_gateway_required: 'Use the signer URL on localhost or 127.0.0.1, including its port.',
    signer_incompatible: 'This endpoint does not identify a Base USDC owner signer. Check the local runtime URL. No pairing code was submitted.',
    signer_upgrade_required: 'This signer uses the earlier wallet interface. Upgrade the runtime using the same wallet directory, or open its local console below. The pairing code has not been used.',
    pairing_invalid_or_expired: 'This pairing link was used or expired. Press Enter in the signer terminal for a fresh link.',
    owner_session_required: 'The owner session expired. Open a fresh pairing link from your signer.',
    wallet_response_unreadable: 'The signer’s response was incomplete. Refresh state, or recover the same delegation request.',
    schema_mismatch: 'The signer rejected the fields. Name-only connections need runtime 0.3.0 or later; upgrade and restart with the same wallet directory. Check any optional fields before retrying.',
    invalid_amount: 'Use a positive USDC amount with at most six decimal places; no commas or exponent notation.',
    delegation_limit_invalid: 'The per-payment limit must fit this agent’s total limit, and that total must fit the wallet’s lifetime limit.',
    delegation_expired: 'Choose an expiry in the future.', invalid_payee: 'Enter a nonzero Base receiving address.',
    invalid_merchant_id: 'Enter the seller’s merchant UUID.', invalid_agent_name: 'Use an agent label of 1–80 characters.',
    delegation_request_conflict: 'This request ID already belongs to different terms. Inspect existing delegations.',
    chain_unavailable: 'The signer could not read Base. Balance is unavailable; try Refresh again.',
    wrong_rpc_chain: 'The configured RPC is not Base mainnet. Check the signer configuration.',
    wallet_already_exists: 'This directory already holds a wallet with a different lifetime spending limit. Reconnect to inspect it.',
    local_connection_failed: 'Cannot reach the signer. Check it is running, allow localhost access in your browser, or open the local console link printed in the terminal.',
  };
  function notice(message, error = false) { $('notice').textContent = message; $('notice').dataset.error = String(error); }
  function fail(error) { if (error.message !== 'session_changed') notice(messages[error.message] || error.message, true); }
  function clear() {
    $('signer-upgrade').hidden = true; $('legacy-console').removeAttribute('href');
    budgetTarget = null; budgetPending = null; agentConnection = null; $('agent-connection').value = ''; $('connection-secret').open = false; $('budget-form').hidden = true; $('agent-setup').hidden = true; $('agent-setup-command').textContent = ''; $('agent-next-command').textContent = '';
    epoch++; session = null; state = null; pending = null; sent = false; refreshing = null;
    $('connection').hidden = false; $('create-wallet').hidden = true; $('owner-panels').hidden = true;
    $('wallet').hidden = true; $('permissions-prerequisite').hidden = false; $('activity-link').hidden = true;
    $('refresh').hidden = true; $('disconnect').hidden = true; $('grant-review').hidden = true; $('grant-form').hidden = false;
    $('delegation-list').replaceChildren(); $('activity-list').replaceChildren(); $('wallet-address').textContent = '';
    $('balance').textContent = '—'; $('pair-code').value = ''; $('grant-form').reset(); $('review-terms').replaceChildren();
    for (const id of ['reserved', 'spent', 'remaining']) $(id).textContent = '—';
    for (const id of ['wallet-context', 'merchant-info', 'grant-recovery']) $(id).textContent = '';
    $('wallet-limit').value = ''; $('balance-time').textContent = 'Balance has not been read.';
    fundingReview = null; fundingEpoch = null; renderCustomer();
  }
  async function api(path, body, authenticated = true) {
    const current = epoch, headers = { 'X-402Mob-Wallet': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (authenticated) { if (!session) throw new Error('owner_session_required'); headers.Authorization = 'Bearer ' + session.token; }
    let response;
    try { response = await fetch(gateway + path, { method: body === undefined ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), credentials: 'omit', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000), targetAddressSpace: 'loopback' }); }
    catch { throw new Error(current === epoch ? 'local_connection_failed' : 'session_changed'); }
    if (current !== epoch) throw new Error('session_changed');
    let data;
    try { data = await response.json(); }
    catch { throw new Error(current === epoch ? 'wallet_response_unreadable' : 'session_changed'); }
    if (current !== epoch) throw new Error('session_changed');
    if (!response.ok) {
      if (response.status === 401 && authenticated) { clear(); notice(messages.owner_session_required, true); }
      const error = new Error(data.error || 'wallet_request_failed'); error.status = response.status; throw error;
    }
    return data;
  }
  function element(tag, text, className) { const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n; }
  function button(text, action) { const b = element('button', text); b.type = 'button'; b.addEventListener('click', async () => { b.disabled = true; try { await action(); } catch (e) { fail(e); } finally { b.disabled = false; } }); return b; }
  function showConnection(credential) {
    if (!/^mobrt_[0-9a-f]{64}$/.test(credential.token)) throw new Error('invalid_credential_response');
    agentConnection = { id: credential.id, token: credential.token, gateway: localGateway(credential.gateway) };
    $('agent-connection').value = JSON.stringify(agentConnection, null, 2);
    $('connection-secret').open = false; $('agent-setup').hidden = false;
    $('agent-setup-command').textContent = '402mob-runtime buyer check';
    $('agent-next-command').textContent = '402mob-runtime buyer workers\n402mob-runtime buyer resources';
  }
  function download(credential) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(credential, null, 2) + '\n'], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = '402mob-agent-' + credential.id + '.json';
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  $('copy-agent-connection').addEventListener('click', async () => {
    if (!agentConnection) return;
    try { await navigator.clipboard.writeText(JSON.stringify(agentConnection, null, 2)); notice('Private connection copied. Pass it only to your agent.'); }
    catch { $('connection-secret').open = true; $('agent-connection').select(); notice('Copy the private connection shown below.'); }
  });
  $('download-agent-connection').addEventListener('click', () => { if (agentConnection) download(agentConnection); });
  function render(data) {
    state = data; $('connection').hidden = true; $('refresh').hidden = false; $('disconnect').hidden = false;
    if (agentConnection && data.delegations.some(d => d.id === agentConnection.id && d.state === 'revoked')) {
      agentConnection = null; $('agent-connection').value = ''; $('agent-setup').hidden = true;
    }
    $('create-wallet').hidden = data.initialized; $('owner-panels').hidden = !data.initialized;
    $('wallet').hidden = !data.initialized; $('permissions-prerequisite').hidden = data.initialized; $('activity-link').hidden = !data.initialized;
    renderCustomer();
    if (!data.initialized) return;
    const w = data.wallet;
    $('wallet-address').textContent = w.address;
    $('reserved').textContent = formatUSDC(w.reservedAtomic); $('spent').textContent = formatUSDC(w.spentAtomic); $('remaining').textContent = data.walletLimitUSDC === null ? 'No extra ceiling' : formatUSDC(w.walletRemainingAtomic ?? w.remainingAtomic);
    $('wallet-context').textContent = 'Shared ceiling: ' + (data.walletLimitUSDC === null ? 'none' : data.walletLimitUSDC + ' USDC lifetime') + ' · Service: ' + data.serviceOrigin + ' · Agent task API: ' + data.agentGateway;
    $('delegation-list').replaceChildren();
    for (const d of data.delegations) {
      const row = element('article', '', 'record'); row.append(element('h3', d.policy.name + ' / ' + d.state));
      row.append(element('p', 'Merchant: ' + (d.policy.merchantId || 'agent chooses') + ' · Recipient: ' + (d.policy.payee || 'seller payout')));
      row.append(element('p', 'Spending: ' + (d.policy.maxTotalUSDC ? d.policy.maxTotalUSDC + ' USDC lifetime' : 'available wallet balance, including later deposits') + ' · Per payment: ' + (d.policy.maxPerPaymentUSDC || 'no extra limit') + ' · Expires: ' + (d.policy.expiresAt ? new Date(d.policy.expiresAt).toLocaleString() : 'never')));
      row.append(element('p', 'Spent: ' + formatUSDC(d.spentAtomic) + ' · Pending: ' + formatUSDC(d.reservedAtomic) + (d.remainingAtomic === null ? '' : ' · Limit left: ' + formatUSDC(d.remainingAtomic)) + ' USDC'));
      row.append(element('p', 'Service: ' + (d.policy.capability || 'all supported services') + ' · Delegation ID: ' + d.id));
      const controls = element('div', '', 'actions');
      if (d.credentialRecoverable) controls.append(button(d.state === 'expired' ? 'Recovery connection' : 'Agent connection', async () => { showConnection(await api('/api/delegations/' + d.id + '/credential', {})); notice('Existing connection ready. Its permissions are unchanged.'); }));
      if (d.state === 'active') controls.append(button('Optional limit', () => openBudget(d)));
      if (d.state !== 'revoked') controls.append(button('Revoke spending', async () => { if (!window.confirm('Revoke new spending for ' + d.policy.name + '? Existing signed payments may still settle.')) return; render(await api('/api/delegations/' + d.id + '/revoke', {})); notice('New authorizations revoked. Existing payments and recovery records are retained.'); }));
      row.append(controls); $('delegation-list').append(row);
    }
    if (!data.delegations.length) $('delegation-list').append(element('p', 'No agent delegations yet.', 'note'));
    $('activity-list').replaceChildren();
    for (const job of data.activity) {
      const row = element('article', '', 'record'); row.append(element('h3', job.stage + ' / ' + job.status));
      row.append(element('p', 'Merchant: ' + job.merchantId));
      row.append(element('p', 'Job: ' + job.id + ' · Payment: ' + job.payment + ' · Receipt: ' + (job.verdict || 'not recorded')));
      if (job.ticketId) row.append(element('p', 'Ticket: ' + job.ticketId));
      if (job.operationId) row.append(element('p', 'Operation: ' + job.operationId));
      if (job.transaction) row.append(element('p', 'Transaction: ' + job.transaction));
      if (job.error) row.append(element('p', 'Error: ' + job.error));
      if (job.status === 'needs_attention') row.append(button('Retry same job', async () => { if (!window.confirm('Retry this retained job after correcting its error? Its existing terms and payment remain unchanged.')) return; render(await api('/api/jobs/' + job.id + '/retry', {})); notice('The same job was queued for retry.'); }));
      $('activity-list').append(row);
    }
    if (!data.activity.length) $('activity-list').append(element('p', 'No runtime jobs in this wallet yet.', 'note'));
  }
  async function refresh() {
    if (refreshing === epoch || !session) return; const current = epoch; refreshing = current;
    try {
      render(await api('/api/state')); $('balance').textContent = '—'; $('balance-time').textContent = 'Reading Base…';
      if (state.initialized) {
        const b = await api('/api/balance');
        if (b.address !== state.wallet.address || b.asset.toLowerCase() !== USDC.toLowerCase() || b.network !== 'eip155:8453') throw new Error('balance_identity_mismatch');
        $('balance').textContent = formatUSDC(b.balanceAtomic); $('balance-time').textContent = 'Balance observed ' + new Date(b.observedAt).toLocaleString();
      }
    } catch (e) { if (current === epoch) { $('balance').textContent = '—'; $('balance-time').textContent = 'Balance unavailable. No cached amount is shown.'; fail(e); } }
    finally { if (refreshing === current) refreshing = null; }
  }
  $('connect-form').addEventListener('submit', async event => {
    event.preventDefault(); const b = event.submitter; b.disabled = true;
    try {
      gateway = localGateway($('gateway').value.trim()); epoch++;
      $('signer-upgrade').hidden = true; $('legacy-console').removeAttribute('href');
      const code = $('pair-code').value.trim();
      const health = await api('/api/healthz', undefined, false);
      if (health?.protocol !== '402mob.owner-wallet-web.v1' || health.network !== 'eip155:8453' || typeof health.asset !== 'string' || health.asset.toLowerCase() !== USDC.toLowerCase()) throw new Error('signer_incompatible');
      if (health.consoleProtocol !== '402mob.wallet-console.v2') {
        // Leave the one-use code untouched so the matching local console can still pair.
        const fallback = new URL(gateway + '/');
        if (/^mobpair_[0-9a-f]{64}$/.test(code)) fallback.hash = new URLSearchParams({ gateway, pair: code }).toString();
        $('legacy-console').href = fallback.href; $('signer-upgrade').hidden = false;
        throw new Error('signer_upgrade_required');
      }
      session = await api('/api/session', { code }, false); $('pair-code').value = '';
      // Retain usable session controls even if the first state or create response is lost.
      $('connection').hidden = true; $('refresh').hidden = false; $('disconnect').hidden = false;
      const opened = await api('/api/state'); render(opened);
      if (!opened.initialized) {
        try { render(await api('/api/wallet', {})); }
        catch (error) { if (error.message !== 'wallet_already_exists') throw error; }
      }
      notice('Agent wallet connected. Session expires ' + new Date(session.expiresAt).toLocaleTimeString() + '.'); await refresh();
    } catch (e) { fail(e); } finally { b.disabled = false; }
  });
  $('create-form').addEventListener('submit', async event => { event.preventDefault(); const b = event.submitter; b.disabled = true;
    try { const maxTotalUSDC = $('wallet-limit').value.trim() || null; if (maxTotalUSDC !== null) amount(maxTotalUSDC); render(await api('/api/wallet', { maxTotalUSDC })); notice('Wallet created locally. Deposit native Base USDC to its address before purchasing.'); await refresh(); }
    catch (e) { fail(e); } finally { b.disabled = false; }
  });
  function openBudget(delegation) {
    if (budgetPending) { notice('Recover the pending budget update before preparing another.', true); return; }
    budgetTarget = delegation ? { id: delegation.id, expected: delegation.policy.maxTotalUSDC ?? null } : { id: null, expected: state.walletLimitUSDC };
    $('budget-title').textContent = delegation ? 'Optional spending limit for ' + delegation.policy.name : 'Optional wallet limit';
    $('budget-amount').value = ''; $('budget-amount').disabled = false; $('budget-submit').textContent = 'Review and apply'; $('budget-cancel').hidden = false;
    $('budget-help').textContent = 'Leave empty to remove this limit. A new limit includes past spending and pending payments; an existing limit can be increased or removed.';
    $('wallet-controls').open = true; $('budget-form').hidden = false;
  }
  $('edit-wallet-limit').addEventListener('click', () => openBudget(null));
  $('budget-cancel').addEventListener('click', () => { if (!budgetPending) { budgetTarget = null; $('budget-form').hidden = true; } });
  $('budget-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!budgetTarget) return; const b = $('budget-submit'); b.disabled = true;
    try {
      if (!budgetPending) {
        const next = $('budget-amount').value.trim() || null; if (next !== null) amount(next);
        if (budgetTarget.id && next !== null && budgetTarget.expected !== null && amount(next) < amount(budgetTarget.expected)) throw new Error('delegation_limit_invalid');
        if (!window.confirm((budgetTarget.id ? 'Set this agent’s lifetime spending limit to ' : 'Set the shared lifetime ceiling to ') + (next === null ? 'no extra ceiling' : next + ' USDC') + '? Existing spending and pending payments remain recorded.')) return;
        budgetPending = { path: budgetTarget.id ? '/api/delegations/' + budgetTarget.id + '/allocation' : '/api/wallet/limit', body: { requestId: crypto.randomUUID(), maxTotalUSDC: next, ...(budgetTarget.id ? { expectedMaxTotalUSDC: budgetTarget.expected } : { expectedLimitUSDC: budgetTarget.expected }) } };
      }
      $('budget-amount').disabled = true; $('budget-cancel').hidden = true;
      const updated = await api(budgetPending.path, budgetPending.body); budgetPending = null; budgetTarget = null; $('budget-form').hidden = true; render(updated); notice('Budget updated. Spending history and pending authorizations are unchanged.');
    } catch (e) {
      if (e.message === 'session_changed') return;
      if (e.status === 400 || e.status === 409) { budgetPending = null; $('budget-amount').disabled = false; $('budget-cancel').hidden = false; }
      else if (budgetPending) { b.textContent = 'Recover same update'; $('budget-help').textContent = 'Retry this exact update; do not create a replacement. Request: ' + budgetPending.body.requestId; }
      fail(e);
    } finally { b.disabled = false; }
  });
  $('inspect-merchant').addEventListener('click', async () => {
    const b = $('inspect-merchant'); b.disabled = true; const id = $('merchant-id').value.trim(); $('merchant-info').textContent = '';
    try { if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('invalid_merchant_id'); const merchant = await api('/api/merchants/' + id);
      if ($('merchant-id').value.trim() !== id) return;
      $('payee').value = merchant.payoutAddress; $('merchant-info').textContent = merchant.name + ' · ' + merchant.payoutAddress;
    } catch (e) { fail(e); } finally { b.disabled = false; }
  });
  $('merchant-id').addEventListener('input', () => { $('merchant-info').textContent = ''; $('payee').value = ''; });
  $('grant-form').addEventListener('submit', event => {
    event.preventDefault();
    try {
      pending = delegationInput({ name: $('agent-name').value.trim(), merchantId: $('merchant-id').value.trim(), payee: $('payee').value.trim(),
        capability: $('capability').value, maxPerPaymentUSDC: $('per-payment').value.trim(), maxTotalUSDC: $('total-limit').value.trim(), expiresAt: $('expires').value }, crypto.randomUUID());
      if (state.walletLimitUSDC !== null && pending.policy.maxTotalUSDC && amount(pending.policy.maxTotalUSDC) > amount(state.walletLimitUSDC)) throw new Error('delegation_limit_invalid');
      sent = false; $('review-terms').replaceChildren();
      for (const [label, value] of Object.entries({ Agent: pending.policy.name, Spending: pending.policy.maxTotalUSDC ? pending.policy.maxTotalUSDC + ' USDC lifetime' : 'Available wallet balance, including future deposits',
        ...(state.walletLimitUSDC !== null ? { 'Wallet limit': state.walletLimitUSDC + ' USDC lifetime' } : {}),
        ...(pending.policy.merchantId ? { Merchant: pending.policy.merchantId } : {}), ...(pending.policy.payee ? { Recipient: pending.policy.payee } : {}),
        ...(pending.policy.capability ? { Service: pending.policy.capability } : {}), ...(pending.policy.maxPerPaymentUSDC ? { 'Per payment': pending.policy.maxPerPaymentUSDC + ' USDC' } : {}),
        ...(pending.policy.expiresAt ? { Expiry: pending.policy.expiresAt } : {}) })) $('review-terms').append(element('dt', label), element('dd', value));
      $('grant-form').hidden = true; $('grant-review').hidden = false; $('cancel-grant').hidden = false; $('confirm-grant').textContent = 'Connect agent'; $('grant-recovery').textContent = '';
    } catch (e) { pending = null; fail(e); }
  });
  $('cancel-grant').addEventListener('click', () => { if (sent) return; pending = null; $('grant-review').hidden = true; $('grant-form').hidden = false; });
  $('confirm-grant').addEventListener('click', async () => {
    if (!pending) return; const b = $('confirm-grant'); b.disabled = true; sent = true; $('cancel-grant').hidden = true;
    try { showConnection(await api('/api/delegations', pending)); pending = null; sent = false; $('grant-review').hidden = true; $('grant-form').hidden = false; $('grant-form').reset();
      notice('Agent connection ready. Copy it to your agent; file export is optional.'); await refresh(); }
    catch (e) {
      if (e.message === 'session_changed') return;
      // Explicit rejection or confirmed revocation unlocks editing. Unknown outcomes retain the exact request.
      const rejected = e.status === 400 && e.message === 'schema_mismatch' || e.status === 409 && ['delegation_expired', 'delegation_limit_invalid', 'delegation_capacity', 'delegation_revoked'].includes(e.message);
      if (pending && rejected) {
        pending = null; sent = false; $('grant-review').hidden = true; $('grant-form').hidden = false; $('cancel-grant').hidden = false;
        $('grant-recovery').textContent = '';
      } else if (pending) { b.textContent = 'Recover same connection'; $('grant-recovery').textContent = 'Keep this request: ' + pending.requestId + '. Retry recovers the same delegation. After reloading, inspect the delegation list before creating another.'; }
      fail(e);
    }
    finally { b.disabled = false; }
  });
  $('refresh').addEventListener('click', refresh);
  $('disconnect').addEventListener('click', async () => {
    const logout = api('/api/logout', {}); clear();
    notice('Disconnected. Agent delegations remain active until revoked or expired.');
    try { await logout; } catch { /* Never restore an ended session, including if logout cannot reach the signer. */ }
  });
  $('copy-address').addEventListener('click', async () => { try { await navigator.clipboard.writeText(state.wallet.address); notice('Receiving address copied. Use native USDC on Base.'); } catch { notice('Select and copy the receiving address shown above.', true); } });

  const walletMessages = {
    browser_wallet_missing: 'No compatible browser wallet was detected. Enable an Ethereum wallet extension, then scan again.',
    browser_wallet_changed: 'The connected account or network changed. Refresh and review the deposit again.',
    browser_wallet_account_required: 'Choose an account in your wallet to connect.',
    browser_wallet_base_required: 'Switch your wallet to Base before funding or checking a transfer.',
    browser_wallet_usdc_insufficient: 'The connected wallet account has insufficient native Base USDC.',
    browser_wallet_gas_required: 'Your wallet account needs Base ETH to pay the deposit transaction gas.',
    funding_record_exists: 'Resolve the existing funding record before starting another deposit.',
    funding_review_required: 'Review the deposit again before requesting your wallet confirmation.',
    funding_review_expired: 'The deposit review expired. Review its terms again.',
    funding_recipient_changed: 'The paired agent wallet changed. Review its receiving address again.',
    funding_outcome_unknown: 'The wallet response was interrupted. Check your wallet activity and recover the transaction hash below; do not send again.',
    funding_hash_not_saved: 'The transaction was submitted, but its hash could not be saved in this tab. Copy the hash below before closing the page.',
    funding_hash_required: 'Paste the Base transaction hash from your wallet activity.',
    funding_transaction_unavailable: 'The transaction is not available yet. Keep this record and check again.',
    funding_transaction_mismatch: 'This transaction does not match the recorded sender, token, recipient and amount.',
    funding_nonce_mismatch: 'This transaction has a different nonce. Use the original deposit or its replacement.',
    funding_transaction_predates_intent: 'This transaction predates this deposit attempt. Check your wallet activity for the current transaction.',
    funding_legacy_recovery_required: 'This older record has no nonce binding. Only its original saved hash can be checked here. Keep the record and inspect your wallet activity before sending again.',
    funding_request_pending: 'A deposit or receipt check is already running. Wait for it to finish.',
    funding_transfer_mismatch: 'The receipt does not contain the recorded USDC transfer. Keep the record for inspection.',
    funding_storage_unavailable: 'Tab storage is unavailable. Connection still works; funding requires storage for safe recovery.',
    funding_record_invalid: 'This tab has an unreadable funding record. Inspect your wallet activity before clearing browser storage.',
    invalid_amount: messages.invalid_amount,
    invalid_funding_terms: 'Choose a different agent receiving address and a positive USDC amount.',
  };
  function customerNotice(text, error = false) { $('customer-notice').textContent = text; $('customer-notice').dataset.error = String(error); }
  function customerFail(error) {
    if (error.message === 'session_changed') return;
    if (error.record) fundingMemory = error.record;
    customerNotice(error.code === 4200 || error.code === -32601 ? 'This wallet does not support the requested method. Use a compatible Ethereum wallet, or select Base manually for a network change.' : error.code === 4001 ? 'The request was rejected in your wallet.' : error.code === -32002 ? 'A wallet request is already open. Finish it in the extension.' : walletMessages[error.message] || messages[error.message] || 'Your wallet could not complete the request. Check the extension and try refreshing.', true);
  }
  function renderCustomer() {
    const s = customer?.state, connected = Boolean(s?.account);
    $('customer-connected').hidden = !connected;
    $('browser-wallet-connect').hidden = connected; $('browser-wallet-disconnect').hidden = !customer;
    $('browser-wallet-select').disabled = Boolean(customer);
    $('customer-address').textContent = s?.account || '';
    $('customer-network').textContent = s?.chainId === BASE_CHAIN ? 'Base / 8453' : s?.chainId ? 'Network ' + BigInt(s.chainId).toString() : 'Not connected';
    $('customer-usdc').textContent = s?.usdcAtomic === null || s?.usdcAtomic === undefined ? '—' : formatUSDC(s.usdcAtomic) + ' USDC';
    $('customer-gas').textContent = s?.ethAtomic === null || s?.ethAtomic === undefined ? '' : BigInt(s.ethAtomic) > 0n ? 'Some Base ETH is available. Check your wallet’s gas estimate before confirming.' : 'Your wallet account needs Base ETH to pay the deposit gas fee.';
    $('browser-wallet-switch').hidden = !connected || s.chainId === BASE_CHAIN;
    if (fundingReview && (fundingReview !== customer?.review || fundingEpoch !== epoch)) fundingReview = null;
    $('funding-review').hidden = !fundingReview;
    $('funding-target').textContent = state?.initialized ? state.wallet.address : 'Open the agent wallet in step 02.';
    let record = fundingMemory;
    try { record ||= fundingJournal.read(); } catch (error) { customerFail(error); }
    $('funding-form').hidden = !connected || !state?.initialized || !session || s.chainId !== BASE_CHAIN || Boolean(fundingReview) || Boolean(record);
    $('funding-record').hidden = !record;
    if (record) {
      $('funding-record-text').textContent = record.status + ' · ' + formatUSDC(record.amountAtomic) + ' USDC · from ' + record.from + ' · to ' + record.to;
      $('funding-record-hash').textContent = record.hash || 'Hash not received. Check your wallet activity before sending again.';
      $('funding-hash-input').hidden = false;
      $('funding-check').disabled = !customer || s?.chainId !== BASE_CHAIN || customer.busy;
      $('funding-new').hidden = !['confirmed', 'reverted', 'cancelled'].includes(record.status);
    }
  }
  let discoveredWallets = [];
  const discovery = discoverBrowserWallets(window, () => {
    const selected = $('browser-wallet-select').value;
    const previous = discoveredWallets.find(w => w.id === selected)?.provider;
    $('browser-wallet-select').replaceChildren();
    const wallets = discovery.list();
    for (const [i, wallet] of wallets.entries()) { const option = element('option', wallet.name + (wallets.length > 1 ? ' / ' + (i + 1) : '')); option.value = wallet.id; $('browser-wallet-select').append(option); }
    const active = wallets.find(w => w.provider === (customer?.provider || previous));
    if (active) $('browser-wallet-select').value = active.id;
    else if (wallets.some(w => w.id === selected)) $('browser-wallet-select').value = selected;
    if (!wallets.length) { const option = element('option', 'No browser wallets detected'); option.value = ''; $('browser-wallet-select').append(option); }
    discoveredWallets = wallets;
  });
  $('browser-wallet-scan').addEventListener('click', () => { discovery.scan(); if (!discovery.list().length) customerFail(new Error('browser_wallet_missing')); });
  $('browser-wallet-connect').addEventListener('click', async () => {
    const b = $('browser-wallet-connect'); b.disabled = true;
    try {
      const chosen = discovery.list().find(w => w.id === $('browser-wallet-select').value);
      if (!chosen) throw new Error('browser_wallet_missing');
      customer?.disconnect(); customer = new BrowserWallet(chosen.provider, fundingJournal, renderCustomer, { pendingRequestIsRejection: chosen.pendingRequestIsRejection });
      await customer.connect(); customerNotice(customer.state.chainId === BASE_CHAIN ? 'Wallet connected on Base. Review a deposit to fund your agent wallet.' : 'Wallet connected. Switch to Base to view its USDC balance and fund your agent wallet.');
    } catch (error) { customerFail(error); } finally { b.disabled = false; renderCustomer(); }
  });
  $('browser-wallet-disconnect').addEventListener('click', () => { customer?.disconnect(); customer = null; fundingReview = null; renderCustomer(); customerNotice('Disconnected from this page. Manage saved site permissions in your wallet. Any funding record is retained.'); });
  for (const [id, action] of [['browser-wallet-refresh', () => customer?.refresh()], ['browser-wallet-switch', () => customer?.switchBase()]]) $(id).addEventListener('click', async () => {
    $(id).disabled = true; try { await action(); } catch (error) { customerFail(error); } finally { $(id).disabled = false; renderCustomer(); }
  });
  $('funding-form').addEventListener('submit', async event => {
    event.preventDefault(); event.submitter.disabled = true; const current = epoch, wallet = customer;
    try {
      const latest = await api('/api/state');
      if (!latest.initialized || latest.wallet.asset.toLowerCase() !== USDC.toLowerCase() || latest.wallet.network !== 'eip155:8453') throw new Error('funding_recipient_changed');
      const review = await wallet.prepareFunding(latest.wallet.address, $('funding-amount').value.trim());
      if (current !== epoch || wallet !== customer) throw new Error('session_changed');
      fundingReview = review; fundingEpoch = current;
      $('funding-review-terms').textContent = formatUSDC(review.amountAtomic) + ' USDC on Base\nFrom wallet: ' + review.from + '\nTo agent wallet: ' + review.to + '\nUSDC contract: ' + USDC;
      customerNotice('Review this deposit, then confirm its transaction in your wallet. Optional spending limits remain in effect.'); renderCustomer();
    } catch (error) { customerFail(error); } finally { event.submitter.disabled = false; }
  });
  $('funding-edit').addEventListener('click', () => { if (customer?.busy) return; fundingReview = null; renderCustomer(); });
  $('funding-confirm').addEventListener('click', async () => {
    const wallet = customer, review = fundingReview, current = epoch, b = $('funding-confirm'); b.disabled = true; $('funding-edit').disabled = true;
    try {
      if (!wallet || !review || fundingEpoch !== current) throw new Error('funding_review_required');
      const result = await wallet.sendFunding(review, async () => {
        const latest = await api('/api/state');
        if (current !== epoch || customer !== wallet || !latest.initialized || latest.wallet.asset.toLowerCase() !== USDC.toLowerCase() || latest.wallet.network !== 'eip155:8453') throw new Error('funding_recipient_changed');
        return latest.wallet.address;
      });
      customerNotice('Deposit submitted: ' + result.hash + '. Check its receipt before starting another deposit.');
    } catch (error) { customerFail(error); } finally { fundingReview = null; b.disabled = false; $('funding-edit').disabled = false; renderCustomer(); }
  });
  $('funding-check').addEventListener('click', async () => {
    const b = $('funding-check'); b.disabled = true;
    try {
      if (fundingMemory) { fundingJournal.write(fundingMemory); fundingMemory = null; }
      const result = await customer.checkFunding($('funding-hash').value.trim());
      $('funding-hash').value = '';
      customerNotice(result.status === 'confirmed' ? 'The exact Base USDC deposit has three confirmations.' : result.status === 'cancelled' ? 'A same-nonce cancellation has three confirmations. This deposit cannot settle.' : result.status === 'reverted' ? 'The transaction reverted; USDC was not transferred. Gas may have been spent.' : 'Deposit is ' + result.status + '. Keep its hash; if replaced in your wallet, check the replacement hash.');
      if (result.status === 'confirmed') { await customer.refresh(); await refresh(); }
    } catch (error) { customerFail(error); } finally { b.disabled = false; renderCustomer(); }
  });
  $('funding-new').addEventListener('click', () => {
    try { const record = fundingJournal.read(); if (!record || !['confirmed', 'reverted', 'cancelled'].includes(record.status)) throw new Error('funding_record_exists');
      fundingJournal.clear(); fundingMemory = null; $('funding-amount').value = ''; $('funding-hash').value = ''; renderCustomer(); customerNotice('Ready to review a new deposit.');
    } catch (error) { customerFail(error); }
  });
  discovery.scan(); renderCustomer();
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (fragment.has('pair') || fragment.has('gateway')) {
    history.replaceState(null, '', location.pathname + location.search);
    try { gateway = localGateway(fragment.get('gateway') || gateway); $('gateway').value = gateway; $('pair-code').value = fragment.get('pair') || ''; $('connection-manual').open = !$('pair-code').value; notice('Pairing details loaded. Click Open agent wallet to continue.'); } catch (e) { fail(e); }
  } else { $('gateway').value = initialGateway(location.href); }
  setInterval(() => { if (session && Date.parse(session.expiresAt) <= Date.now()) { clear(); notice(messages.owner_session_required, true); } else if (session && !document.hidden) void refresh(); }, 30000);
}
