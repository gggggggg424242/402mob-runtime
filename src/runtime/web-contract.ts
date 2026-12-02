import { businessRouteReferences } from '../business-routes.js';
import { z } from 'zod';
import { USDC, NETWORK } from '../payments.js';
import { address, amount, date, uuid } from './common.js';
import { buyerView } from './buyer.js';
import { delegationPolicy, walletStatus, walletLimitUpdate, allocationUpdate } from './wallet.js';
import { runtimeDistribution } from './distribution.js';

export const WEB_WALLET_ORIGIN = 'https://wallet.evidence.contact';
export const WALLET_CONSOLE_PROTOCOL = '402mob.wallet-console.v2';
export const walletWebCsp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
export const emptyWebInput = z.object({}).strict();
export const walletCreateInput = z.object({ maxTotalUSDC: amount.nullable().optional() }).strict();
export const webGrantInput = z.object({ requestId: uuid, policy: delegationPolicy }).strict();
export const webSessionInput = z.object({ code: z.string().regex(/^mobpair_[0-9a-f]{64}$/) }).strict();
export const webSession = z.object({ token: z.string().regex(/^mobowner_[0-9a-f]{64}$/), expiresAt: date }).strict();
export const webCredential = z.object({ id: uuid, token: z.string().regex(/^mobrt_[0-9a-f]{64}$/), wallet: address,
  policy: delegationPolicy, gateway: z.string().url() }).strict();
export const webDelegation = walletStatus.extend({ id: uuid, state: z.enum(['active', 'expired', 'revoked']), credentialRecoverable: z.boolean().describe('True for a non-revoked credential with owner recovery support. Returns the current token after owner CLI rotation. Recovery preserves expiry; an expired credential can only access existing jobs. Unrotated legacy random CLI credentials and revoked credentials are not recoverable.') }).strict();
export const webActivity = buyerView.omit({ result: true, resultBase64: true }).extend({ delegationId: uuid }).strict();
export const webState = z.object({ initialized: z.boolean(), serviceOrigin: z.string().url(), agentGateway: z.string().url(),
  wallet: walletStatus.nullable(), walletLimitUSDC: amount.nullable(), delegations: z.array(webDelegation).max(1000), activity: z.array(webActivity).max(50) }).strict();
export const webBalance = z.object({ address, network: z.literal(NETWORK), asset: z.literal(USDC), balanceAtomic: z.string().regex(/^\d+$/), observedAt: date }).strict();
export const webHealth = z.object({ protocol: z.literal('402mob.owner-wallet-web.v1'), consoleProtocol: z.literal(WALLET_CONSOLE_PROTOCOL), network: z.literal(NETWORK), asset: z.literal(USDC) }).strict();
export const webMerchant = z.object({ id: uuid, name: z.string(), payoutAddress: address }).strict();
export const webError = z.object({ error: z.string() }).strict();

export function walletWebManifest() {
  return { businessRoutes: businessRouteReferences(), protocol: '402mob.owner-wallet-web.v1', version: runtimeDistribution.version, availability: runtimeDistribution.npmPublished ? 'npm_and_standalone_archive' : 'standalone_archive', distribution: runtimeDistribution,
    consoleOrigin: WEB_WALLET_ORIGIN, hosting: 'static_console_only', guide: '/web-wallet.md', openapi: '/web-wallet.openapi.json',
    entrypoint: '402mob-runtime wallet web --dir PRIVATE_DIRECTORY', runtime: { node: '>=24', platforms: ['linux', 'darwin'] },
    network: NETWORK, asset: USDC, decimals: 6, custody: 'owner_controlled_local_signer',
    interfaces: { owner: 'http://127.0.0.1:4032', agent: 'http://127.0.0.1:4031', bind: '127.0.0.1', hostedSigningApi: false },
    optionalModel: { defaultEnabled: false, configuration: 'owner_cli_only', flag: '--model-config FILE', restartRequiresSameConfiguration: true, browserCanChangeConfiguration: false, authority: 'admission_only' },
    pairing: { oneUse: true, expiresSeconds: 300, sessionSeconds: 3600, exactOriginBound: true, browserTokenStorage: 'memory_only', linkPrefillsConnection: true, explicitOpenCreatesWalletIfAbsent: true,
      compatibilityCheck: { method: 'GET', path: '/api/healthz', consoleProtocol: WALLET_CONSOLE_PROTOCOL, beforeConsumingPairingCode: true, legacyFallback: 'local_console_served_by_existing_signer' } },
    delegation: { enforcement: 'local_software', movesFunds: false, keySharedWithAgent: false, requestIdReplay: true,
      requiredPolicyFields: ['name'], optionalPolicyFields: ['maxTotalUSDC', 'merchantId', 'payee', 'capability', 'maxPerPaymentUSDC', 'expiresAt'],
      defaults: { totalLimit: null, funds: 'available_wallet_balance_including_future_deposits', merchant: 'agent_chooses_per_task', payee: 'seller_payout', capability: 'all_supported', perPayment: null, expiry: null },
      existingRestrictionsPreserved: true, walletCeilingOptional: true, defaultWalletCeiling: null, ownerAllocationUpdates: true, updatesPreserveCredential: true,
      scopes: ['merchant', 'payee', 'capability', 'per_payment', 'lifetime_total', 'expiry'], capability: 'text-statistics-v1', capabilityFieldMeaning: 'legacy_fresh_work_capability_use_capabilities_for_full_inventory', capabilities: ['text-statistics-v1', 'json-normalize-v1', 'prepared-artifact-v1'],
      credentialDownload: true, credentialDownloadRequired: false, connectionMethods: ['http_bearer', 'cli_environment', 'cli_stdin_json', 'optional_credential_file'],
      environment: { token: 'MOB_RUNTIME_TOKEN', gateway: 'MOB_RUNTIME_GATEWAY' }, ownerCanRecoverWebCredentials: true, revokedCredentialsRecoverable: false,
      expiredCredentialRecovery: 'existing_jobs_only', credentialGateway: 'loopback_default_with_explicit_cli_override',
      revocationCancelsSignedPayments: false },
    features: ['create_wallet', 'receive_address', 'usdc_balance', 'inspect_merchant', 'create_delegation', 'revoke_delegation', 'runtime_activity', 'retry_same_job', 'connect_browser_wallet', 'fund_paired_wallet', 'recover_funding_transaction', 'update_wallet_ceiling', 'increase_allocation', 'remove_agent_limit', 'agent_connection_instructions', 'copy_agent_connection', 'optional_credential_export'],
    funding: 'Deposit native Base USDC manually or connect a browser wallet and confirm a transfer to the paired local wallet. The sending wallet needs Base ETH for gas. Creation and delegation do not transfer tokens.',
    browserWallet: { provider: 'eip1193_injected', discovery: ['eip6963', 'legacy_injection'], connectionRequiresPairing: false,
      providerSelection: 'explicit_user_choice', brandAllowlist: false, accountFlow: 'standard_evm_transactions',
      requiredMethods: ['eth_requestAccounts', 'eth_accounts', 'eth_chainId', 'eth_call', 'eth_getBalance', 'eth_getTransactionCount', 'eth_blockNumber', 'eth_sendTransaction', 'eth_getTransactionByHash', 'eth_getTransactionReceipt'],
      optionalMethods: ['wallet_switchEthereumChain', 'wallet_addEthereumChain'],
      transactionRequirements: ['explicit_sender_nonce', 'transaction_hash_response'],
      networkSwitchFallback: 'select_Base_in_extension_then_refresh',
      fundingRequiresPairing: true, transactionMethod: 'eth_sendTransaction', transferFunction: 'transfer(address,uint256)',
      recipient: 'paired_local_signer_wallet', accountAccessOnlyOnConnect: true, eachTransferRequiresConfirmation: true,
      agentCanSpendFromConnectedAccount: false, approvalOrPrivateKeyImport: false, reviewExpiresSeconds: 120,
      fundingRecord: { version: 2, storage: 'sessionStorage', scope: 'same_browser_tab', secretsStored: false,
        survivesReload: true, survivesTabClose: false, recoveryRequiresSignerPairing: false, automaticResubmission: false, confirmations: 3,
        binding: ['sender', 'recipient', 'amount', 'asset', 'chain', 'nonce', 'starting_block'],
        replacementRecovery: 'same_nonce_transfer_or_zero_value_self_cancellation',
        legacyRecovery: 'original_saved_hash_only',
        preSubmissionRejections: [4001, 4200],
        providerSpecificRejections: { 'io.metamask': [-32002] },
        unknownOutcome: 'Inspect browser wallet activity and recover the hash; keep the tab open until resolved.' } },
    notIncluded: ['browser_private_keys', 'vps_custody', 'onchain_session_keys', 'arbitrary_transfers', 'other_assets', 'token_minting', 'walletconnect_mobile_pairing', 'direct_browser_wallet_delegation'],
    browserConnection: 'The public HTTPS console connects to the owner signer on loopback. Browser localhost permission may be required; the signer also serves a same-origin local console.',
    liveValidation: '/wallet-delegation-live-validation.json',
    configuration: { caddy: 'deploy/Caddyfile', hostname: 'wallet.evidence.contact', dns: 'Point the subdomain at the web server before deploying the static console.' } };
}

export function walletWebOpenApi() {
  const schemas = { Empty: emptyWebInput, WalletCreate: walletCreateInput, WalletLimitUpdate: walletLimitUpdate, AllocationUpdate: allocationUpdate, DelegationCreate: webGrantInput, SessionInput: webSessionInput,
    Session: webSession, Credential: webCredential, State: webState, Balance: webBalance, Health: webHealth, Merchant: webMerchant,
    Error: webError, Ok: z.object({ ok: z.literal(true) }).strict() };
  const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
  const response = (name: string) => ({ description: name, content: { 'application/json': { schema: ref(name) } } });
  const errors = Object.fromEntries([400, 401, 403, 404, 409, 413, 415, 429, 500, 503].map(n => [String(n), response('Error')]));
  const originHeader = { in: 'header', name: 'Origin', required: false, schema: { type: 'string', format: 'uri' }, example: WEB_WALLET_ORIGIN,
    description: 'Exact configured web origin or the local console origin. Browsers supply this header. Authenticated requests must use the pairing origin; absent Origin is treated as the local console origin.' };
  const postHeaders = [{ ...originHeader, required: true }, { in: 'header', name: 'X-402Mob-Wallet', required: true,
    schema: { type: 'string', const: '1' }, example: '1', description: 'Required owner request marker; send the literal string 1.' }];
  const get = (operationId: string, output: string) => ({ operationId, parameters: [originHeader], responses: { '200': response(output), ...errors } });
  const post = (operationId: string, input: string, output: string) => ({ ...get(operationId, output), parameters: postHeaders, requestBody: { required: true, content: { 'application/json': { schema: ref(input) } } } });
  const id = [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }];
  return { openapi: '3.1.0', info: { title: '402Mob owner-controlled USDC wallet console', version: runtimeDistribution.version,
    description: 'Local owner management API on loopback, not hosted at wallet.evidence.contact. Pairing and every POST require an approved exact Origin, JSON and X-402Mob-Wallet: 1. Owner bearer sessions expire after one hour and are bound to the pairing origin. Agent tokens cannot use these routes. USDC only on Base; grants are software authority, not transfers. Optional browser-wallet deposits run through the browser provider, not an owner API funding route; connection grants no agent authority over the browser wallet account.' },
    servers: [{ url: 'http://127.0.0.1:4032' }], security: [{ ownerSession: [] }],
    paths: { '/api/healthz': { get: { ...get('walletWebHealth', 'Health'), security: [] } },
      '/api/session': { post: { ...post('pairOwnerBrowser', 'SessionInput', 'Session'), security: [] } },
      '/api/logout': { post: post('logoutOwnerBrowser', 'Empty', 'Ok') }, '/api/state': { get: get('ownerWalletState', 'State') },
      '/api/wallet': { post: post('createOwnerWallet', 'WalletCreate', 'State') }, '/api/wallet/limit': { post: post('updateWalletSpendingLimit', 'WalletLimitUpdate', 'State') }, '/api/balance': { get: get('ownerUsdcBalance', 'Balance') },
      '/api/merchants/{id}': { parameters: id, get: get('inspectDelegationMerchant', 'Merchant') },
      '/api/delegations': { post: { ...post('createOrRecoverDelegation', 'DelegationCreate', 'Credential'), description: 'Persist requestId before submission. Exact retries return the current credential for the same delegation, including after owner CLI token rotation; changed policy conflicts. Revoked credentials cannot be recovered. Name is the only required policy field; omitted maxTotalUSDC permits available wallet funds including later deposits.' } },
      '/api/delegations/{id}/allocation': { parameters: id, post: post('increaseAgentAllocation', 'AllocationUpdate', 'State') },
      '/api/delegations/{id}/credential': { parameters: id, post: post('recoverAgentCredential', 'Empty', 'Credential') },
      '/api/delegations/{id}/revoke': { parameters: id, post: post('revokeAgentSpending', 'Empty', 'State') },
      '/api/jobs/{id}/retry': { parameters: id, post: post('retryRetainedJob', 'Empty', 'State') } },
    components: { securitySchemes: { ownerSession: { type: 'http', scheme: 'bearer', description: 'Short-lived, origin-bound owner session from a one-use local pairing code. Keep in browser memory.' } },
      schemas: Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { target: 'draft-2020-12' })])) } };
}
