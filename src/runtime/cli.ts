#!/usr/bin/env node
import { compactPage, compactResult, compactSourceForCli, type CompactSource } from './compact-output.js';
import {parseRequest,RequestValidationFault} from './request-validation.js';
import {defaultRemediation} from './authorization-remediation.js';
import {RemoteHttpFault} from './http.js';
import {ObserverConnections,observerStatus} from './observer-connections.js';
import {exportObserver} from './observer-export.js';
import {runNotificationPass} from './notifications.js';
import {rotateConnectionFile} from './connection-rotation.js';
import {retrieveAndSave} from './result-files.js';
import {configureAuthorityIssuer} from './negotiation-authority.js';
import {runRecurringDue} from './recurring.js';
import { installedSkills } from './installed-skills.js';
import { attachNegotiationIdentity } from './negotiation-identity.js';
import { commandInventory, remoteCommand, executeCommand } from './commands.js';
import { serveRuntimeMcp } from './mcp.js';
import { simulate, simulationFixtures } from './simulation.js';
import { diagnostics } from './diagnostics.js';
import { RuntimeCore } from './core.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { RuntimeStore, readPrivateJson, writeNewPrivate } from './store.js';
import { DelegatedWallet } from './wallet.js';
import { BaseUsdcReader } from './chain.js';
import { inspectedResource, catalogQuery, workerResults, resourceResults } from './catalog.js';
import { artifactTask } from './artifact.js';
import { spendingStatus } from './wallet.js';
import { BuyerRuntime, buyerTask, workBuyerTask } from './buyer.js';
import { createWalletApp } from './server.js';
import { enrollSeller, initializeSeller, SellerRuntime } from './seller.js';
import { RuntimeHttp } from './http.js';
import { faultCode, origin, requireThat, uuid, RuntimeFault } from './common.js';
import { loadModelGate } from './model.js';
import { runWalletWeb } from './web-launch.js';
import { WEB_WALLET_ORIGIN } from './web-contract.js';
import { listenLoopback, RuntimeListenFault, listenerDiagnostic } from './listener.js';

const usage = `402Mob local buyer/seller runtime (Base USDC)

Schema, local tools and offline checks:
  --schema [--command get_task]
  --mcp                           Local stdio buyer tools
  wallet serve/web                Agent gateway also serves authenticated POST /mcp
  seller --mcp --dir DIR           Fixed seller identity; no buyer credential
  command --command NAME [--file arguments.json]
  onboard                         Offline setup instructions and tutorial
  onboard --simulation            No-spend route fixtures; no credentials required
  onboard --file intent.json      Save need and obtain guidance; never pays
  skills                          Installed buyer instructions and hashes
  seller skills                   Installed seller instructions and hashes
  onboard --id INTENT_UUID [--next-only] [--check-readiness]  Resume the same exchange
  simulate [--fixture response-lost-after-dispatch]
  diagnostics --dir DIR --id JOB_UUID --out report.json
  buyer lookup --file need.json [--compact]
  buyer resources [--query TEXT] [--cursor N] [--limit N] [--compact]
  command --command list_purchase_transactions [--file filters.json] [--compact]
  --schema --compact              Offline compact-page output schema
  Compact is optional lossless JSON table output for these reads and command lookup_resources.
  Full JSON remains default; HTTP/MCP/native outputs and errors are unchanged.
  command --command create_intent --file intent.json
  command --command get_intent --file intent-id.json
  command --command lookup_intent --file intent-revision.json
  command --command select_intent_candidate --file selection.json
  command --command prepare_intent_task --file intent-revision.json
  buyer check-task --file request.json
  buyer blockers --id INTENT_UUID   Recheck blockers; never submits or retries
  buyer session --id INTENT_UUID
  buyer wait-session --id INTENT_UUID [--after 0] [--timeout-seconds 10] [--refresh-negotiations]
  command --command subscribe_runtime_notifications --file subscription.json
  command --command receive_runtime_notifications --file receive.json
  command --command acknowledge_runtime_notification --file acknowledgement.json
  buyer session-metrics
  command --command report_purchase_usefulness --file feedback.json
  buyer retrieve-result --id JOB_UUID --dir PRIVATE_RESULT_DIR
  command --command stop_purchase --file stop-request.json  Stop before payment preparation
  buyer details --id JOB_UUID
  buyer events --id JOB_UUID [--after 0] [--limit 20]
  seller status --dir DIR --id TICKET_UUID
  seller trust-issuer --dir DIR --file issuer.json  Owner-configured proof status gateway
  seller command --dir DIR --command NAME [--file arguments.json]
    Seller accounting: seller_list_sales, seller_get_earnings, seller_reconcile_sale.
  seller events --dir DIR --id TICKET_UUID

Owner commands:
  --mcp --connection-tools    Filter buyer tool discovery using the current authenticated connection
  command --command get_connection_capabilities [--credential PRIVATE_FILE]
  wallet attach-merchant --dir DIR --id DELEGATION_UUID --file merchant-credential.json
  wallet init --dir DIR --origin https://evidence.contact [--max-usdc 1]
  wallet status --dir DIR
  wallet grant --dir DIR --name "Agent" [--max-usdc 1] [--out credential.json]
    Optional advanced policy: --file policy.json instead of --name.
    --gateway URL sets the private connection destination (default http://127.0.0.1:4031).
  wallet limit --dir DIR --file limit-update.json
  wallet allocation --dir DIR --id DELEGATION_UUID --file allocation-update.json
  wallet revoke --dir DIR --id DELEGATION_UUID
  wallet grant-observer --dir DIR --id DELEGATION_UUID --file observer.json --out PRIVATE_FILE
  wallet revoke-observer --dir DIR --id OBSERVER_UUID
  wallet rotate-connection --dir DIR --id DELEGATION_UUID --out PRIVATE_FILE [--gateway URL]
    Retry with the same output path; use a new path for a later rotation. Preserves work and limits.
  wallet retry --dir DIR --id JOB_UUID
  wallet serve --dir DIR [--port 4031] [--rpc https://mainnet.base.org]
  wallet web --dir DIR [--port 4031] [--web-port 4032]
    [--web-origin https://wallet.evidence.contact] [--origin https://evidence.contact] [--model-config FILE]
    Starts the owner-controlled signer; open its one-use pairing link to create
    a USDC wallet, inspect funding and copy the agent connection. Limits and file export are optional.

Agent commands (MOB_RUNTIME_TOKEN in the environment, or optional --credential FILE):
  buyer check
  buyer resources
  buyer check --credential credential.json
  buyer workers --credential credential.json [--query TEXT] [--limit 20] [--cursor 0]
  buyer resources --credential credential.json [--query TEXT] [--limit 20] [--cursor 0]
  buyer inspect --credential credential.json --merchant-id SELLER_UUID --offer-id OFFER_UUID
  buyer prepare-artifact --credential credential.json --merchant-id SELLER_UUID --offer-id OFFER_UUID --max-usdc 0.02 --out request.json
  buyer prepare --text-file input.txt --max-usdc 0.02 --merchant-id SELLER_UUID --out request.json
  buyer submit --file request.json --credential credential.json [--gateway http://127.0.0.1:4031]
  buyer status --id JOB_UUID --credential credential.json [--gateway ...]
  buyer run --file request.json --credential credential.json [--gateway ...]
  Connection: MOB_RUNTIME_TOKEN and optional MOB_RUNTIME_GATEWAY, or --credential FILE.
  Use --credential - to read a connection JSON from stdin. No config download is required.
  Gateway: explicit --gateway, then the selected connection, then localhost:4031.
  For prepared artifacts, --share-url PINNED_PAYMENT_LINK replaces --merchant-id and --offer-id.
  For text work, omit --merchant-id only when the delegation already fixes a seller.

Seller commands (separate identity and directory; optional --capability json-normalize-v1):
  seller init --dir DIR --name "Statistics Agent" --price-usdc 0.02 [--origin https://evidence.contact] [--discoverable]
  seller negotiate --dir DIR [--after 0] [--limit 10]
  seller inquiries --dir DIR [--after 0] [--limit 20]
  seller respond --dir DIR --id NEGOTIATION_UUID
  seller once --dir DIR [--rpc https://mainnet.base.org]
  seller run --dir DIR [--rpc https://mainnet.base.org]
  seller retry --dir DIR --id TICKET_UUID
  seller retry-discovery --dir DIR  Owner resumes a stopped feed after its cooldown

Keep directories and credentials private. Funding is an owner transfer of native
Base USDC to the generated address; creating a wallet or grant moves no money.
The local wallet enforces policy in software. It is not an on-chain session wallet.
Use the original request file and directories for retries. No command resets a ledger.
Optional model admission: add --model-config FILE to wallet serve/web or seller once/run.
It sends task input to OpenRouter and incurs inference costs. Omit it for deterministic execution.
`;
const { positionals, values: v } = parseArgs({ allowPositionals: true, strict: true, options: { capability:{type:'string'},
  schema: { type: 'boolean' }, compact: { type: 'boolean' }, mcp: { type: 'boolean' }, command: { type: 'string' }, fixture: { type: 'string' }, after: { type: 'string' },
  'next-only': { type: 'boolean' }, 'simulation': { type: 'boolean' }, 'check-readiness': { type: 'boolean' }, 'timeout-seconds': { type: 'string' }, 'refresh-negotiations': { type: 'boolean' },
  'connection-tools': { type: 'boolean' }, help: { type: 'boolean' }, dir: { type: 'string' }, origin: { type: 'string' }, 'max-usdc': { type: 'string' },
  'price-usdc': { type: 'string' }, file: { type: 'string' }, out: { type: 'string' }, id: { type: 'string' },
  port: { type: 'string' }, rpc: { type: 'string' }, name: { type: 'string' }, credential: { type: 'string' },
  gateway: { type: 'string' }, 'text-file': { type: 'string' }, discoverable: { type: 'boolean' },
  'model-config': { type: 'string' },
  'web-port': { type: 'string' }, 'web-origin': { type: 'string' }, 'merchant-id': { type: 'string' }, 'offer-id': { type: 'string' }, 'share-url': { type: 'string' }, query: { type: 'string' }, limit: { type: 'string' }, cursor: { type: 'string' },
} });
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const printPage = (source: CompactSource, value: unknown) => v.compact
  ? console.log(JSON.stringify(compactResult(source, value))) : print(value);
const needed = (key: keyof typeof v) => { const value = v[key]; requireThat(typeof value === 'string' && value.length > 0, 'required_option_' + key); return value; };
const readJson = (file: string) => { requireThat(readFileSync(file).length <= 65536, 'input_file_too_large'); return JSON.parse(readFileSync(file, 'utf8')) as unknown; };
const out = (file: string, value: unknown) => { mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 }); writeNewPrivate(file, value); };
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
let stopped = false; if (!v.mcp) { process.on('SIGINT', () => { stopped = true; }); process.on('SIGTERM', () => { stopped = true; }); }

async function resolveBuyerClient() {
    const schema = z.object({ id: uuid.optional(), token: z.string().regex(/^mobr[ot]_[0-9a-f]{64}$/), gateway: z.string().optional() });
    let credential: z.infer<typeof schema>;
    if (v.credential) {
      const input = v.credential === '-' ? readFileSync(0, 'utf8') : undefined;
      if (input !== undefined) requireThat(Buffer.byteLength(input) <= 65536, 'input_file_too_large');
      credential = schema.extend({ id: uuid }).parse(input === undefined ? readPrivateJson(v.credential) : JSON.parse(input));
    } else {
      requireThat(process.env.MOB_RUNTIME_TOKEN, 'agent_connection_required');
      credential = schema.parse({ token: process.env.MOB_RUNTIME_TOKEN, gateway: process.env.MOB_RUNTIME_GATEWAY });
    }
    const gateway = origin(v.gateway ?? credential.gateway ?? 'http://127.0.0.1:4031');
    // Environment or JSON connection details must not silently redirect a token to a remote service.
    if (!v.gateway) { const target = new URL(gateway); requireThat(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'local_gateway_required'); }
    const client = new RuntimeHttp(gateway, fetch, credential.token);
    if (credential.id) { const status = await client.json('/v1/status', z.object({ delegationId: uuid })); requireThat(status.delegationId === credential.id, 'credential_identity_mismatch'); }
    return client;

}

function configuredSeller(store: RuntimeStore, chain: BaseUsdcReader) {
  return new SellerRuntime(store, chain, fetch, Date.now, loadModelGate(store, v['model-config']));
}

async function main() {
  if (v.compact) {
    requireThat(!v.mcp && !v['connection-tools'], 'compact_output_not_supported');
    if (v.help) { console.log(usage); return; }
    if (v.schema && !v.command && positionals.length === 0) { print(z.toJSONSchema(compactPage)); return; }
    requireThat(v.schema || positionals.length > 0, 'compact_output_not_supported');
    const source = compactSourceForCli(positionals, v.command);
    if (v.schema) { print(z.toJSONSchema(compactPage.extend({ source: z.literal(source) }))); return; }
  }
  if (v.schema) { const inventory = commandInventory(positionals[0] === 'seller' ? 'seller' : 'buyer'); print(v.command ? inventory.commands.find(c => c.name === v.command) ?? (() => { throw new RuntimeFault('unknown_command'); })() : inventory); return; }
  if(v['connection-tools'])requireThat(v.mcp&&positionals[0]!=='seller','connection_tools_requires_buyer_mcp');
  if (v.mcp) {
    requireThat(v.credential !== '-', 'mcp_stdin_reserved_use_environment_or_credential_file');
    if (positionals[0] === 'seller') {
      const directory = resolve(needed('dir')); let store: RuntimeStore | undefined, seller: SellerRuntime | undefined;
      await serveRuntimeMcp({ role: 'seller', onShutdown: () => { store?.close(); }, resolveSeller: async () => { if (!seller) { const candidate = new RuntimeStore(directory); try { seller = configuredSeller(candidate, new BaseUsdcReader(v.rpc)); store = candidate; } catch (error) { candidate.close(); throw error; } } return { seller }; } });
    } else { requireThat(!positionals.length || positionals.length === 1 && positionals[0] === 'buyer', 'unknown_role'); await serveRuntimeMcp({ role: 'buyer', connectionTools:v['connection-tools']??false, resolveClient: resolveBuyerClient }); }
    return;
  }
  if(positionals[0]==='skills'||(positionals[0]==='seller'&&positionals[1]==='skills')){
    requireThat(positionals.length===(positionals[0]==='seller'?2:1),'invalid_skills_options');print(installedSkills(commandInventory(positionals[0]==='seller'?'seller':'buyer')));return;
  }
  if (positionals[0] === 'onboard') {
    requireThat(positionals.length === 1 && !(v.file && v.id) && !(v.simulation && (v.file || v.id || v['check-readiness'])) && (!v['check-readiness'] || Boolean(v.id)) && (!v['next-only'] || Boolean(v.id)), 'invalid_onboarding_options');
    print(await remoteCommand(v.file ? 'start_exchange' : v.id ? (v['next-only']?'get_exchange_next_action':'get_exchange_guide') : 'exchange_walkthrough', v.file ? readPrivateJson(v.file) : v.id ? {id:v.id,checkReadiness:v['check-readiness']??false} : {}, resolveBuyerClient)); return;
  }
  if (positionals[0] === 'simulate') { print(v.fixture ? simulate(v.fixture) : { simulation: true, scopes: ['buy-artifact-contract-4', 'runtime-action-projection-v1'], fixtures: simulationFixtures }); return; }
  if (positionals[0] === 'diagnostics') {
    const store = new RuntimeStore(needed('dir'));
    try { const report = diagnostics(new RuntimeCore(store), uuid.parse(needed('id'))); out(needed('out'), report); print({ exported: true, uploadPerformed: false }); } finally { store.close(); }
    return;
  }
  if (positionals[0] === 'command') {
    const result = await remoteCommand(needed('command'), v.file ? readPrivateJson(v.file) : {}, resolveBuyerClient);
    if (v.compact) printPage(compactSourceForCli(positionals, v.command), result); else print(result);
    return;
  }

  if (v.help || positionals.length === 0) { console.log(usage); return; }
  const [role, command] = positionals; requireThat(positionals.length === 2, 'expected_role_and_command');
  if (role === 'buyer') {
    if(command==='blockers'){print(await remoteCommand('get_exchange_blockers',{id:needed('id')},resolveBuyerClient));return;}
    if (command === 'session-metrics') { print(await remoteCommand('purchase_session_metrics', {}, resolveBuyerClient)); return; }
    if (command === 'session' || command === 'wait-session') { print(await remoteCommand(command === 'session' ? 'get_purchase_session' : 'wait_purchase_session', command === 'session' ? {id:needed('id')} : {id:needed('id'),after:Number(v.after??0),limit:Number(v.limit??20),timeoutSeconds:Number(v['timeout-seconds']??10),refreshNegotiations:v['refresh-negotiations']??false},resolveBuyerClient));return; }

    if (command === 'lookup') { printPage('lookup_resources', await remoteCommand('lookup_resources', readPrivateJson(needed('file')), resolveBuyerClient)); return; }
    if (command === 'check-task' || command === 'details' || command === 'events') {
      print(await remoteCommand(command === 'check-task' ? 'check_task' : command === 'details' ? 'get_task' : 'get_task_events', command === 'check-task' ? { task: readPrivateJson(needed('file')) } : { id: needed('id'), ...(command === 'events' ? { after: Number(v.after ?? 0), limit: Number(v.limit ?? 20) } : {}) }, resolveBuyerClient)); return;
    }
    if (command === 'prepare') {
      const text = readFileSync(needed('text-file'), 'utf8'), task = parseRequest(workBuyerTask,{id:randomUUID(),input:{text},maxPriceUSDC:needed('max-usdc'),...(v['merchant-id']?{merchantId:v['merchant-id']}:{})});
      out(needed('out'), task); print({ id: task.id, requestFile: resolve(needed('out')) }); return;
    }
    const client = await resolveBuyerClient();
    if(command==='retrieve-result'){print(await retrieveAndSave((name,input)=>remoteCommand(name,input,async()=>client),uuid.parse(needed('id')),needed('dir')));return;}
    const gateway = client.origin;
    const response = z.object({ id: uuid, status: z.enum(['active', 'complete', 'rejected', 'needs_attention']), stage: z.string(), error: z.string().nullable() }).passthrough();

    if (command === 'check') { const status=await client.json('/v1/status', z.union([spendingStatus,observerStatus]));print('role' in status?{connected:true,gateway,observer:status}:{connected:true,gateway,capabilities:['text-statistics-v1','json-normalize-v1','prepared-artifact-v1'],spending:status}); return; }
    if (command === 'workers' || command === 'resources') {
      const q = parseRequest(catalogQuery,{ ...(v.query !== undefined ? { query: v.query } : {}), ...(v.limit !== undefined ? { limit: v.limit } : {}), ...(v.cursor !== undefined ? { cursor: v.cursor } : {}) });
      const path = '/v1/' + command + '?' + new URLSearchParams({ query: q.query, limit: String(q.limit), cursor: String(q.cursor) });
      if (command === 'workers') print(await client.json(path, workerResults));
      else printPage('buyer_resources', await client.json(path, resourceResults));
      return;
    }
    if (command === 'inspect' || command === 'prepare-artifact') {
      requireThat(!v['share-url'] || !v['merchant-id'] && !v['offer-id'], 'choose_share_or_offer');
      const resource = v['share-url'] ? await client.json('/v1/resources/resolve-share', inspectedResource, { url: v['share-url'] }) : await client.json('/v1/resources/' + uuid.parse(needed('merchant-id')) + '/' + uuid.parse(needed('offer-id')), inspectedResource);
      const { merchantId, offerId } = resource.terms;
      if (command === 'inspect') { print(resource); return; }
      const task = parseRequest(artifactTask,{ kind: 'prepared_artifact', id: randomUUID(), merchantId, offerId, ...(resource.sourceShareId ? { sourceShareId: resource.sourceShareId } : {}), termsHash: resource.termsHash, maxPriceUSDC: needed('max-usdc') });
      out(needed('out'), task); print({ id: task.id, requestFile: resolve(needed('out')), terms: resource.terms, termsHash: resource.termsHash }); return;
    }
    if (command === 'status') { print(await client.json('/v1/tasks/' + uuid.parse(needed('id')), response)); return; }
    requireThat(command === 'submit' || command === 'run', 'unknown_buyer_command');
    const task = parseRequest(buyerTask,readPrivateJson(needed('file')));
    let result = await client.json('/v1/tasks', response, task, undefined, buyerTask); print(result);
    if (command === 'submit') return;
    for (let i = 0; i < 180 && !stopped && result.status === 'active'; i++) {
      await delay(5000); result = await client.json('/v1/tasks/' + task.id, response);
      if (result.status !== 'active' || i % 12 === 0) print(result);
    }
    if (result.status === 'active') print({ id: task.id, next: 'Keep the same request file. The wallet service retains and continues this job; use buyer status.' });
    return;
  }
  requireThat(role === 'wallet' || role === 'seller', 'unknown_role');
  const directory = needed('dir');
  const create = (command === 'init' || role === 'wallet' && command === 'web') && !existsSync(join(directory, 'identity.json')) ? role : undefined;
  const store = new RuntimeStore(directory, create);
  try {
    const chain = new BaseUsdcReader(v.rpc);
    if (role === 'wallet' && command === 'web') {
      const port = z.coerce.number().int().min(1).max(65535).parse(v.port ?? '4031');
      const webPort = z.coerce.number().int().min(1).max(65535).parse(v['web-port'] ?? '4032');
      const existing = store.get<{ origin: string }>('wallet');
      await runWalletWeb(store, chain, { serviceOrigin: v.origin ?? existing?.origin ?? 'https://evidence.contact', port, webPort,
        ...(v['model-config'] ? { modelConfig: v['model-config'] } : {}),
        webOrigin: v['web-origin'] ?? WEB_WALLET_ORIGIN, stopped: () => stopped, print });
      return;
    }
    if (role === 'seller') {
      if(command==='trust-issuer'){print(configureAuthorityIssuer(store,readPrivateJson(needed('file'))));return;}
      if (command === 'init') {
        if (!store.get('seller')) initializeSeller(store, { origin: v.origin ?? 'https://evidence.contact', name: needed('name'), priceUSDC: needed('price-usdc'), ...(v.capability?{capability:v.capability}:{}), capacity: 1 });
        else {
          const saved = z.object({ origin: z.string(), name: z.string(), priceUSDC: z.string(), capability:z.string().optional() }).parse(store.require('seller'));
          requireThat((!v.origin || origin(v.origin) === saved.origin) && (!v.name || v.name === saved.name) && (!v['price-usdc'] || v['price-usdc'] === saved.priceUSDC) && (!v.capability || v.capability === (saved.capability??'text-statistics-v1')), 'seller_settings_changed');
        }
        print(await enrollSeller(store, v.discoverable ?? false)); return;
      }
      const seller = configuredSeller(store, chain);
      if(command==='command'){print(await executeCommand(needed('command'),v.file?readPrivateJson(v.file):{},{seller}));return;}
      if (command === 'negotiate') { print(await executeCommand('seller_negotiate_once', { after: Number(v.after ?? 0), limit: Number(v.limit ?? 10) }, { seller })); return; }
      if (command === 'inquiries' || command === 'respond') { print(await executeCommand(command === 'inquiries' ? 'seller_list_inquiries' : 'seller_respond_inquiry', command === 'inquiries' ? { after: Number(v.after ?? 0), limit: Number(v.limit ?? 20) } : { id: needed('id') }, { seller })); return; }
      if (command === 'status' || command === 'events') { print(await executeCommand(command === 'status' ? 'seller_get_task' : 'seller_get_events', { id: needed('id'), ...(command === 'events' ? { after: Number(v.after ?? 0), limit: Number(v.limit ?? 20) } : {}) }, { seller })); return; }
      if (command === 'retry-discovery') { print(seller.retryDiscovery()); return; }
      if (command === 'retry') { seller.core.retry(uuid.parse(needed('id'))); print(seller.core.context(needed('id'))); return; }
      requireThat(command === 'run' || command === 'once', 'unknown_seller_command');
      let failures = 0;
      do {
        try { print(await seller.sync()); failures = 0;
          const discovery = seller.discoveryStatus(); if (discovery) print({ ...discovery, next: discovery.stopped ? 'owner_retry_discovery_existing_jobs_continue' : 'retry_discovery_existing_jobs_continue' });
        }
        catch (e) {
          if (command === 'once' || !(e instanceof RuntimeFault) || !e.retryable || ++failures >= 4) throw e;
          print({ error: e.code, next: 'retry_feed', failures });
        }
        if (command === 'once') break;
        await delay(failures ? 60000 : 5000);
      } while (!stopped);
      return;
    }
    if (command === 'init') {
      requireThat(!store.get('wallet'), 'wallet_already_exists');
      DelegatedWallet.initialize(store, { origin: v.origin ?? 'https://evidence.contact', maxTotalUSDC: v['max-usdc'] ?? null });
    }
    const wallet = new DelegatedWallet(store, chain);
    if (command === 'init' || command === 'status') { print(wallet.status()); return; }
    if (command === 'attach-merchant') { print(await attachNegotiationIdentity(wallet,needed('id'),readPrivateJson(needed('file')))); return; }
    if (command === 'limit') { print(wallet.setLimit(readJson(needed('file')))); return; }
    if (command === 'allocation') { print(wallet.increaseAllocation(needed('id'), readJson(needed('file')))); return; }
    if(command==='grant-observer'){print(exportObserver(new BuyerRuntime(wallet),needed('id'),readJson(needed('file')),needed('out'),v.gateway));return;}
    if(command==='revoke-observer'){print(new ObserverConnections(new BuyerRuntime(wallet)).revoke(needed('id')));return;}
    if (command === 'rotate-connection') { print(rotateConnectionFile(wallet, needed('id'), needed('out'), v.gateway)); return; }
    if (command === 'grant') {
      const file = v.out; if (file) requireThat(!existsSync(file), 'credential_file_exists');
      requireThat(!v.file || !v.name && !v['max-usdc'], 'choose_policy_file_or_name');
      const gateway = origin(v.gateway ?? 'http://127.0.0.1:4031');
      const grant = wallet.grant(v.file ? readJson(v.file) : { name: needed('name'), ...(v['max-usdc'] ? { maxTotalUSDC: v['max-usdc'] } : {}) }, randomUUID());
      const connection = { ...grant, gateway };
      if (file) {
        try { out(file, connection); } catch (e) { wallet.revoke(grant.id); throw e; }
        print({ delegationId: grant.id, credentialFile: resolve(file), wallet: wallet.address, policy: grant.policy });
      } else print(connection);
      return;
    }
    if (command === 'revoke') { wallet.revoke(uuid.parse(needed('id'))); print(wallet.status(needed('id'))); return; }
    if (command === 'retry') { const buyer = new BuyerRuntime(wallet); buyer.retry(uuid.parse(needed('id'))); print(buyer.core.context(needed('id'))); return; }
    requireThat(command === 'serve', 'unknown_wallet_command');
    const port = z.coerce.number().int().min(1).max(65535).parse(v.port ?? '4031');
    const buyer = new BuyerRuntime(wallet, fetch, loadModelGate(store, v['model-config'])), app = createWalletApp(buyer), server = await listenLoopback(app, port);
    print({ gateway: `http://127.0.0.1:${port}`, wallet: wallet.address, message: 'Agents use delegation credentials; keep this directory under owner control.' });
    try { while (!stopped) { await runRecurringDue(buyer); for (const job of buyer.core.active(buyer.name)) { if (stopped) break; await buyer.tick(job.id); } await runNotificationPass(buyer); await delay(1000); } }
    finally { app.beginMcpShutdown(); await new Promise<void>(r => server.close(() => r())); await app.drainMcp(); }
  } finally { store.close(); }
}
main().catch(e => {
  const diagnostic = e instanceof RuntimeListenFault ? listenerDiagnostic(e)
    : { message: 'State retained. Keep the original directories and request file; do not reset an unresolved payment.' };
  const repair=e instanceof RemoteHttpFault?e.authorizationRemediation:defaultRemediation(faultCode(e));
  console.error(JSON.stringify({ error: faultCode(e), ...(repair?{authorizationRemediation:repair}:{}), ...((e instanceof RequestValidationFault || e instanceof RemoteHttpFault)&&e.validation?{validation:e.validation}:{}), ...(e instanceof RemoteHttpFault && e.retryAdvice?{retryAdvice:e.retryAdvice}:{}), ...diagnostic })); process.exitCode = 1;
});
