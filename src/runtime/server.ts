import {RemoteHttpFault} from './http.js';
import {parseRequest,RequestValidationFault} from './request-validation.js';
import {AuthorizationFault,defaultRemediation} from './authorization-remediation.js';
import {ObserverConnections} from './observer-connections.js';
import { installedSkills, installedSkillIndex } from './installed-skills.js';
import {checkAuthorityStatus,verifyAuthorityInput} from './negotiation-authority.js';
import express, { type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import { BuyerRuntime, buyerTask } from './buyer.js';
import { faultCode, uuid, RuntimeFault } from './common.js';
import { buyerDetails, taskEvents, eventQuery } from './actions.js';
import { checkTask } from './readiness.js';
import { executeCommand, commands, commandInventory } from './commands.js';
import { requireThat } from './common.js';
import { resolveShareInput, catalogQuery } from './catalog.js';
import { runtimeHttpMcp } from './http-mcp.js';

/** Run only on loopback or behind an explicitly configured authenticated private transport. */
export function createWalletApp(source: BuyerRuntime | (() => BuyerRuntime | undefined)) {
  const current = () => typeof source === 'function' ? source() : source;
  const mcp = runtimeHttpMcp();
  const app = express(); app.disable('x-powered-by'); app.disable('etag'); app.set('strict routing', true);
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    if (req.headers.origin || !/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '')) { res.status(403).json({ error: 'local_client_required' }); return; }
    next();
  });
  // Public local instructions are fixed executable data; no wallet or credential resolution.
  app.use('/.well-known/skills', (req,res,next) => {
    if(req.method!=='GET'){res.status(405).set('Allow','GET').json({error:'method_not_allowed'});return;}
    if(!['/.well-known/skills/index.json','/.well-known/skills/402mob-runtime-buyer/SKILL.md'].includes(req.originalUrl)){res.status(404).json({error:'route_not_found'});return;}
    next();
  });
  app.get('/.well-known/skills/index.json', (_req,res) => {res.json(installedSkillIndex(commandInventory('buyer')));});
  app.get('/.well-known/skills/402mob-runtime-buyer/SKILL.md', (_req,res) => {res.type('text/markdown').send(installedSkills(commandInventory('buyer')).documents[0]!.content);});
  app.get('/healthz', (_req, res) => { res.json({ status: 'ok', protocol: '402mob.local-runtime.v1', ready: Boolean(current()) }); });
  // The exact retained proof permits only its own status read. No bearer credential is disclosed.
  app.post('/v1/negotiation-authority/status', express.json({limit:'16kb',strict:true}), (req,res)=>{
    requireThat(req.originalUrl==='/v1/negotiation-authority/status','invalid_api_path');
    const runtime=current();if(!runtime){res.status(503).json({error:'wallet_not_created'});return;}
    res.json(checkAuthorityStatus(runtime,parseRequest(verifyAuthorityInput,req.body)));
  });
  app.use((req, res, next) => {
    const runtime = current();
    if (!runtime) { res.status(503).json({ error: 'wallet_not_created' }); return; }
    res.locals.runtime = runtime;
    const authorization = req.get('Authorization') ?? '';
    const token=authorization.startsWith('Bearer ')?authorization.slice(7):'';
    const observer=new ObserverConnections(runtime).authenticate(token);
    const owner=observer?.delegationId??runtime.wallet.authenticate(token);
    res.locals.observerId=observer?.connectionId;
    if (!owner) { res.status(401).json({ error: 'delegation_credential_required', authorizationRemediation:defaultRemediation('delegation_credential_required') }); return; }
    res.locals.delegation = owner; next();
  });
  const runtimeFor = (res: express.Response) => res.locals.runtime as BuyerRuntime;
  app.use(express.json({ limit: '32kb', strict: true }));
  // MCP enforces observer scope through the shared command executor, not the legacy
  // REST route allowlist below. Every POST gets a fresh server and context resolver.
  app.all('/mcp', async (req, res) => {
    if (req.originalUrl !== '/mcp' || req.headers['mcp-session-id'] !== undefined || Array.isArray(req.body)) {
      res.status(400).json({ error: 'invalid_mcp_request' }); return;
    }
    if (req.method !== 'POST') { res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' }); return; }
    const runtime = runtimeFor(res), token = req.get('Authorization')!.slice(7);
    await mcp.handle(req, res, () => {
      requireThat(current() === runtime, 'agent_connection_required');
      const observer = new ObserverConnections(runtime).authenticate(token);
      const principal = observer?.delegationId ?? runtime.wallet.authenticate(token);
      requireThat(principal, 'agent_connection_required');
      return { buyer: runtime, principal, ...(observer ? { observerId: observer.connectionId } : {}) };
    });
  });
  // Observer access is deny-by-default, including legacy paths and future commands.
  app.use((req,res,next)=>{
    const id=res.locals.observerId as string|undefined;if(!id){next();return;}
    const observers=new ObserverConnections(runtimeFor(res));observers.active(id);
    if(req.method==='GET'&&req.originalUrl==='/v1/status'){next();return;}
    if(req.method==='POST'&&/^\/v1\/commands\/[a-z_]+$/.test(req.originalUrl)){
      observers.authorize(id,req.originalUrl.slice('/v1/commands/'.length),req.body);next();return;
    }
    const match=/^\/v1\/tasks\/([0-9a-f-]{36})\/(details|events)(?:\?.*)?$/.exec(req.originalUrl);
    if(req.method==='GET'&&match){observers.authorize(id,match[2]==='details'?'get_task':'get_task_events',{id:match[1]});next();return;}
    requireThat(false,'observer_scope_denied');
  });
  app.get('/v1/status', async (_req, res) => { res.json(res.locals.observerId?new ObserverConnections(runtimeFor(res)).active(res.locals.observerId):await runtimeFor(res).wallet.spendingStatus(String(res.locals.delegation))); });
  app.get('/v1/workers', async (req, res) => { res.json(await runtimeFor(res).catalog.workers(String(res.locals.delegation), parseRequest(catalogQuery,req.query))); });
  app.get('/v1/resources', async (req, res) => { res.json(await runtimeFor(res).catalog.resources(String(res.locals.delegation), parseRequest(catalogQuery,req.query))); });
  app.post('/v1/resources/resolve-share', async (req, res) => { const body = parseRequest(resolveShareInput,req.body); res.json(await runtimeFor(res).catalog.share(body.url)); });
  app.get('/v1/resources/:merchantId/:offerId', async (req, res) => { res.json(await runtimeFor(res).catalog.inspect(parseRequest(z.object({merchantId:uuid,offerId:uuid}),req.params).merchantId, String(req.params.offerId))); });
  app.post('/v1/tasks/readiness', async (req, res) => { res.json(await checkTask(runtimeFor(res), String(res.locals.delegation), parseRequest(buyerTask,req.body))); });
  app.post('/v1/commands/:name', async (req, res) => { const name = String(req.params.name); requireThat(Object.hasOwn(commands, name) && commands[name]!.role !== 'seller', 'unknown_command'); res.json(await executeCommand(name, req.body, { buyer: runtimeFor(res), principal: String(res.locals.delegation), ...(res.locals.observerId?{observerId:String(res.locals.observerId)}:{}) })); });
  app.get('/v1/tasks/:id/details', (req, res) => { res.json(buyerDetails(runtimeFor(res), parseRequest(z.object({id:uuid}),req.params).id, String(res.locals.delegation))); });
  app.get('/v1/tasks/:id/events', (req, res) => { res.json(taskEvents(runtimeFor(res).core, parseRequest(z.object({id:uuid}),req.params).id, String(res.locals.delegation), parseRequest(eventQuery,req.query))); });
  app.post('/v1/tasks', (req, res) => { res.status(201).json(runtimeFor(res).create(String(res.locals.delegation), parseRequest(buyerTask,req.body))); });
  app.get('/v1/tasks/:id', (req, res) => { res.json(runtimeFor(res).view(parseRequest(z.object({id:uuid}),req.params).id, String(res.locals.delegation))); });
  app.post('/v1/tasks/:id/tick', async (req, res) => {
    parseRequest(z.object({}).strict(),req.body); const id = parseRequest(z.object({id:uuid}),req.params).id, owner = String(res.locals.delegation);
    const runtime = runtimeFor(res); runtime.view(id, owner); await runtime.tick(id); res.json(runtime.view(id, owner));
  });
  app.use((_req, res) => { res.status(404).json({ error: 'route_not_found' }); });
  const errors: ErrorRequestHandler = (e: unknown, _req, res, _next) => {
    if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); return; }
    const type = e && typeof e === 'object' && 'type' in e ? e.type : undefined;
    const code = type === 'entity.too.large' ? 'request_too_large' : type === 'entity.parse.failed' ? 'invalid_json' : e instanceof z.ZodError ? 'runtime_state_schema_mismatch' : faultCode(e);
    const status = e instanceof RemoteHttpFault && e.retryAdvice ? e.status : code==='observer_scope_denied'?403:code==='observer_inactive'?401:type === 'entity.too.large' ? 413 : type === 'entity.parse.failed' || e instanceof RequestValidationFault ? 400 : code === 'job_not_found' ? 404 : ['runtime_state_schema_mismatch','runtime_response_schema_mismatch'].includes(code) ? 500 : e instanceof RuntimeFault ? 409 : 500;
    const repair=e instanceof AuthorizationFault?e.authorizationRemediation:defaultRemediation(code);
    if (e instanceof RemoteHttpFault && e.retryAdvice) {
      if (e.retryAdvice.notBefore) res.set('Retry-After', String(Math.max(0, Math.ceil((Date.parse(e.retryAdvice.notBefore) - Date.now()) / 1000))));
      else if (e.retryAdvice.headerStatus === 'excessive') res.set('Retry-After', '99999999999999999');
    }
    res.status(status).json({ error: code,...(e instanceof RemoteHttpFault && e.retryAdvice?{retryAdvice:e.retryAdvice}:{}),...(repair?{authorizationRemediation:repair}:{}),...(e instanceof RequestValidationFault?{validation:e.validation}:{}) });
  };
  app.use(errors); return Object.assign(app, { beginMcpShutdown: mcp.beginShutdown, drainMcp: mcp.drain });
}
