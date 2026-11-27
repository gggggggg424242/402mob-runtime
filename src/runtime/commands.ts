import {portableInput,portableResult,importService} from './portable-services.js';
import {negotiationView} from '../negotiations.js';
import {inspectServiceInput,inspectedService,inspectService,descriptorInventory} from './service-descriptors.js';
import { BuyerIntents, createIntentInput, intentId, intentRevision, selectIntentInput, intentView, dispatchIntentInput,proposalInput } from './intents.js';
import { lookupInput, lookupOutput } from '../resource-lookup-schema.js';
import { z } from 'zod';
import { buyerTask, buyerView, type BuyerRuntime } from './buyer.js';
import { inspectedResource } from './catalog.js';
import { buyerDetails, eventPage, taskDetails, taskEvents, projectAction, publicCode } from './actions.js';
import { checkTask, readiness } from './readiness.js';
import { requireThat, uuid } from './common.js';
import type { SellerRuntime } from './seller.js';
import type { RuntimeHttp } from './http.js';

const commandEvents = z.object({ id: uuid, after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), limit: z.number().int().min(1).max(100).default(20) }).strict();
const empty = z.object({}).strict(), id = z.object({ id: uuid }).strict();
const capabilityOutput = z.object({ protocol: z.literal('402mob.runtime-commands.v1'), role: z.enum(['buyer', 'seller']), commands: z.array(z.object({ name: z.string(), description: z.string(), effect: z.string(), authority: z.string(), inputSchema: z.record(z.string(), z.unknown()), outputSchema: z.record(z.string(), z.unknown()) }).strict()) }).strict();
export interface CommandContext { buyer?: BuyerRuntime; principal?: string; seller?: SellerRuntime }
type Definition = { role: 'buyer' | 'seller' | 'both'; description: string; effect: 'read' | 'none' | 'local_write' | 'communication' | 'spend' | 'seller_execution'; input: z.ZodType; output: z.ZodType; run: (input: any, context: CommandContext) => unknown | Promise<unknown> };
function buyer(c: CommandContext) { requireThat(c.buyer && c.principal && !c.seller, 'buyer_context_required'); return { runtime: c.buyer, principal: c.principal }; }
function seller(c: CommandContext) { requireThat(c.seller && !c.buyer, 'seller_context_required'); return c.seller; }
export const sellerTaskDetails = taskDetails.extend({
  execution: z.object({
    mode: z.literal('caller_driven'),
    instruction: z.literal('Call seller_run_once for bounded progress unless a separate seller runner is active. Status reads do not execute work.'),
    drive: z.object({ command: z.literal('seller_run_once'), arguments: empty, effect: z.literal('seller_execution'), scope: z.literal('configured_seller'), retryAfterSeconds: z.number().int().min(1).max(3600) }).strict().nullable(),
  }).strict(),
});
export function sellerDetails(runtime: SellerRuntime, taskId: string) {
  const job = runtime.core.get(taskId); requireThat(job && job.profile === runtime.name && job.owner === runtime.config.merchantId, 'job_not_found');
  const s = job.state as { stage: string; outputHash?: string; operationId?: string; transaction?: string; quoteTermsHash?: string; negotiationId?: string; acceptedRevision?: number; negotiationTermsHash?: string };
  const action = projectAction(job, s.stage, runtime.clock(), 'not_authorized', null, 'seller');
  return sellerTaskDetails.parse({ execution: { mode: 'caller_driven', instruction: 'Call seller_run_once for bounded progress unless a separate seller runner is active. Status reads do not execute work.', drive: job.status === 'active' && action.type === 'wait' ? { command: 'seller_run_once', arguments: {}, effect: 'seller_execution', scope: 'configured_seller', retryAfterSeconds: Math.max(1, Math.min(3600, Math.ceil((job.nextAt - runtime.clock()) / 1000))) } : null }, protocol: '402mob.runtime-task.v1', taskId, revision: job.revision, role: 'seller', status: job.status, stage: s.stage, error: publicCode(job.error), nextAction: action, references: { ticketId: taskId, operationId: s.operationId ?? null, negotiationId: s.negotiationId ?? null, acceptedRevision: s.acceptedRevision ?? null, negotiationTermsHash: s.negotiationTermsHash ?? null, resourceTermsHash: null, quoteHash: s.quoteTermsHash ?? null, resultHash: s.outputHash ?? null, transaction: s.transaction ?? null }, receiptRecorded: null, verification: 'not_observed', resultAvailable: Boolean(s.outputHash), payment: s.transaction ? 'confirmed' : 'not_observed', continuation: { command: 'seller_get_task', arguments: { id: taskId }, observedRevision: job.revision, effect: 'read' } });
}
const discoveryOutput = z.object({ status: z.enum(['not_observed', 'ok', 'error']), error: z.string().nullable(), observedAt: z.number().int().nonnegative().nullable(), retryAt: z.number().int().nonnegative().nullable() }).strict();
const safeDiscovery = (value: ReturnType<SellerRuntime['discoveryObservation']>) => ({ ...value, error: publicCode(value.error) });
export const commands: Record<string, Definition> = {
  intent_metrics:{role:'buyer',description:'Count owned retained intent stages once per ID; settlement, delivery and technical verification remain separate. Does not classify independent demand.',effect:'read',input:empty,output:z.object({protocol:z.literal('402mob.intent-metrics.v1'),scope:z.literal('owned_local_intents'),trafficClassification:z.literal('not_classified'),observation:z.literal('per_intent_snapshot'),counts:z.object(Object.fromEntries(['total','lookedUp','selected','prepared','submitted','settled','delivered','technicalVerificationAccepted','completed','needsAttention'].map(k=>[k,z.number().int().nonnegative()]))) }),run:(_i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).metrics();}},

  import_service: {role:'buyer',description:'Inspect a same-origin pinned Payment Link or worker reference. No installation, task creation or payment.',effect:'read',input:portableInput,output:portableResult,run:(i,c)=>importService(buyer(c).runtime.catalog,i)},
  import_intent_reference:{role:'buyer',description:'Inspect a pinned prepared offer link and retain its exact terms on an owned intent. No payment.',effect:'local_write',input:intentRevision.extend({url:z.string().url().max(2048)}).strict(),output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).importReference(i);}},
  dispatch_intent:{role:'buyer',description:'Send an explicitly supplied scope to at most three chosen opted-in workers, using durable inquiry keys. Requires owner-attached enrolled buyer identity; no payment.',effect:'communication',input:dispatchIntentInput,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).dispatch(i);}},
  recover_intent_invitations:{role:'buyer',description:'Recover retained sent inquiries by original keys using read-only remote requests. Saves recovered IDs and reconciles exact selected acceptance locally, including after local expiry or revocation. Never sends invitations, accepts terms or pays; missing matches remain unresolved.',effect:'local_write',input:intentId,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).recoverInvitations(i);}},
  get_intent_proposals:{role:'buyer',description:'Read the owned saved inquiries; messages stay data. No automatic acceptance or payment.',effect:'read',input:intentId,output:z.object({intentId:z.string().uuid(),items:z.array(negotiationView).max(3),authorizesPayment:z.literal(false)}).strict(),run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).proposals(i);}},
  select_intent_proposal:{role:'buyer',description:'Lock one exact seller proposal and accept it through existing negotiation semantics. Retain the choice before dispatch; no wallet signature or payment.',effect:'communication',input:proposalInput,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).selectProposal(i);}},

  service_adapters: {role:'both',description:'Read installed trusted service contracts. No network, storage or credential access.',effect:'none',input:empty,output:z.object({protocol:z.literal('402mob.service-descriptors.v1'),descriptors:z.array(z.object({descriptor:z.record(z.string(),z.unknown()),descriptorHash:z.string().length(64)})),arbitrarySchemaExecution:z.literal(false)}),run:()=>descriptorInventory()},
  inspect_service: {role:'buyer',description:'Compare a public worker capability to the installed trusted adapter contract. No code download, quote or payment.',effect:'read',input:inspectServiceInput,output:inspectedService,run:(i,c)=>inspectService(buyer(c).runtime.catalog,i)},

  create_intent: {role:'buyer',description:'Save a private buyer need with a caller-retained UUID. Local write only; does not publish or spend.',effect:'local_write',input:createIntentInput,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).create(i);}},
  get_intent: {role:'buyer',description:'Read an owned intent and its linked task observation. No state changes.',effect:'read',input:intentId,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).view(i.id);}},
  lookup_intent: {role:'buyer',description:'Send the saved need and filters to public lookup and retain candidates privately. Explicitly discloses need to the configured service; no publication or payment.',effect:'local_write',input:intentRevision,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).lookup(i);}},
  select_intent_candidate: {role:'buyer',description:'Inspect and retain exact prepared-offer terms from the shortlist using an expected intent revision. No payment.',effect:'local_write',input:selectIntentInput,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).select(i);}},
  prepare_intent_task: {role:'buyer',description:'Reinspect selected terms and retain one immutable task. Read back with get_intent after response loss; check_task then submit_task executes the saved task and may spend.',effect:'local_write',input:intentRevision,output:intentView,run:(i,c)=>{const b=buyer(c);return new BuyerIntents(b.runtime,b.principal).prepare(i);}},

  runtime_capabilities: { role: 'both', description: 'Discover local tools without opening storage or resolving credentials.', effect: 'none', input: empty, output: capabilityOutput, run: (_i, c) => commandInventory(c.seller ? 'seller' : 'buyer') },
  lookup_resources: { role: 'buyer', description: 'Read public need-based candidates and gaps. Does not apply wallet policy or establish executability; inspect exact terms and check task readiness before submitting.', effect: 'read', input: lookupInput, output: lookupOutput, run: (i,c) => buyer(c).runtime.catalog.lookup(i) },
  inspect_resource: { role: 'buyer', description: 'Read exact public offer terms. No payment.', effect: 'read', input: z.object({ merchantId: uuid, offerId: uuid }).strict(), output: inspectedResource, run: (i, c) => buyer(c).runtime.catalog.inspect(i.merchantId, i.offerId) },
  check_task: { role: 'buyer', description: 'Read-only readiness observation. Unknown is not permission to spend.', effect: 'read', input: z.object({ task: buyerTask }).strict(), output: readiness, run: (i, c) => { const b = buyer(c); return checkTask(b.runtime, b.principal, i.task); } },
  prepare_task: { role: 'buyer', description: 'Validate an explicitly identified task and return it. Caller must durably save it before submit. Does not submit or save remotely.', effect: 'none', input: z.object({ task: buyerTask }).strict(), output: z.object({ task: buyerTask, mustSaveBeforeSubmit: z.literal(true) }).strict(), run: i => ({ task: i.task, mustSaveBeforeSubmit: true }) },
  submit_task: { role: 'buyer', description: 'Submit a durably saved task UUID. MAY SPEND delegated USDC. Reuse the same task after response loss.', effect: 'spend', input: z.object({ task: buyerTask }).strict(), output: buyerView, run: (i, c) => { const b = buyer(c); return b.runtime.create(b.principal, i.task); } },
  get_task: { role: 'buyer', description: 'Read owned task references and next action. Continuation is read-only, not authority.', effect: 'read', input: id, output: taskDetails, run: (i, c) => { const b = buyer(c); return buyerDetails(b.runtime, i.id, b.principal); } },
  get_task_result: { role: 'buyer', description: 'Read owned retained result, verification and receipt separately. Includes private result content.', effect: 'read', input: id, output: buyerView, run: (i, c) => { const b = buyer(c); return b.runtime.view(i.id, b.principal); } },
  get_task_events: { role: 'buyer', description: 'Read bounded owned journal events. Refresh task snapshot when refreshSnapshot is true.', effect: 'read', input: commandEvents, output: eventPage, run: (i, c) => { const b = buyer(c); return taskEvents(b.runtime.core, i.id, b.principal, { after: i.after, limit: i.limit }); } },
  seller_status: { role: 'seller', description: 'Read last discovery outcome and retry time without fetching the feed or executing work.', effect: 'read', input: empty, output: z.object({ discovery: discoveryOutput }).strict(), run: (_i, c) => ({ discovery: safeDiscovery(seller(c).discoveryObservation()) }) },
  seller_get_task: { role: 'seller', description: 'Read a task and caller-driven execution guidance from the startup-selected seller identity. Does not execute work.', effect: 'read', input: id, output: sellerTaskDetails, run: (i, c) => sellerDetails(seller(c), i.id) },
  seller_get_events: { role: 'seller', description: 'Read bounded seller journal events.', effect: 'read', input: commandEvents, output: eventPage, run: (i, c) => { const s = seller(c); sellerDetails(s, i.id); return taskEvents(s.core, i.id, s.config.merchantId!, { after: i.after, limit: i.limit }); } },
  seller_run_once: { role: 'seller', description: 'Run one bounded discovery/execution pass. May claim, quote and deliver; execution requires confirmed buyer funding. Never retries stopped jobs.', effect: 'seller_execution', input: empty, output: z.object({ discovery: discoveryOutput.extend({ attempted: z.boolean() }), tasks: z.array(z.object({ id: uuid, status: z.string(), stage: z.string(), error: z.string().nullable() }).strict()).max(200) }).strict(), run: async (_i, c) => { const result = await seller(c).syncWithStatus(); return { tasks: result.tasks.map(j => ({ ...j, error: publicCode(j.error) })), discovery: { ...safeDiscovery(result.discovery), attempted: result.discovery.attempted } }; } },
};
export function commandInventory(role: 'buyer' | 'seller' = 'buyer') {
  return { protocol: '402mob.runtime-commands.v1' as const, role, commands: Object.entries(commands).filter(([, d]) => d.role === role || d.role === 'both').map(([name, d]) => ({ name, description: d.description, effect: d.effect, authority: d.effect === 'none' ? 'none' : role === 'buyer' ? 'delegation' : 'startup_seller_identity', inputSchema: z.toJSONSchema(d.input, { io: 'input' }), outputSchema: z.toJSONSchema(d.output) })) };
}
export async function executeCommand(name: string, input: unknown, context: CommandContext) {
  requireThat(Object.hasOwn(commands, name), 'unknown_command'); const d = commands[name]!;
  return d.output.parse(await d.run(d.input.parse(input), context));
}
/** Client resolution is per invocation; discovery/prepare never resolve credentials. */
export async function remoteCommand(name: string, input: unknown, resolveClient: () => Promise<RuntimeHttp>) {
  requireThat(Object.hasOwn(commands, name), 'unknown_command'); const d = commands[name]!;
  requireThat(d.role !== 'seller', 'buyer_context_required'); const parsed = d.input.parse(input);
  if (d.effect === 'none') return executeCommand(name, parsed, {});
  return (await resolveClient()).json('/v1/commands/' + name, d.output, parsed);
}
export function commandOpenApiPaths() {
  return Object.fromEntries(Object.entries(commands).filter(([, d]) => d.role !== 'seller').map(([name, d]) => ['/v1/commands/' + name, { post: { operationId: name, description: d.description, requestBody: { required: true, content: { 'application/json': { schema: z.toJSONSchema(d.input, { io: 'input' }) } } }, responses: { '200': { description: 'Validated command result', content: { 'application/json': { schema: z.toJSONSchema(d.output) } } }, ...Object.fromEntries([400,401,403,404,409,413,500,503].map(code => [String(code), { description: 'Runtime error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }])) } } }]));
}
