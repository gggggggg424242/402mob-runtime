import express, { type ErrorRequestHandler } from 'express';
import { z } from 'zod';
import { BuyerRuntime, buyerTask } from './buyer.js';
import { faultCode, uuid, RuntimeFault } from './common.js';
import { buyerDetails, taskEvents } from './actions.js';
import { checkTask } from './readiness.js';
import { executeCommand, commands } from './commands.js';
import { requireThat } from './common.js';
import { resolveShareInput } from './catalog.js';

/** Run only on loopback or behind an explicitly configured authenticated private transport. */
export function createWalletApp(source: BuyerRuntime | (() => BuyerRuntime | undefined)) {
  const current = () => typeof source === 'function' ? source() : source;
  const app = express(); app.disable('x-powered-by'); app.disable('etag'); app.set('strict routing', true);
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    if (req.headers.origin || !/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host ?? '')) { res.status(403).json({ error: 'local_client_required' }); return; }
    next();
  });
  app.get('/healthz', (_req, res) => { res.json({ status: 'ok', protocol: '402mob.local-runtime.v1', ready: Boolean(current()) }); });
  app.use((req, res, next) => {
    const runtime = current();
    if (!runtime) { res.status(503).json({ error: 'wallet_not_created' }); return; }
    res.locals.runtime = runtime;
    const authorization = req.get('Authorization') ?? '';
    const owner = authorization.startsWith('Bearer ') ? runtime.wallet.authenticate(authorization.slice(7)) : undefined;
    if (!owner) { res.status(401).json({ error: 'delegation_credential_required' }); return; }
    res.locals.delegation = owner; next();
  });
  const runtimeFor = (res: express.Response) => res.locals.runtime as BuyerRuntime;
  app.use(express.json({ limit: '32kb', strict: true }));
  app.get('/v1/status', async (_req, res) => { res.json(await runtimeFor(res).wallet.spendingStatus(String(res.locals.delegation))); });
  app.get('/v1/workers', async (req, res) => { res.json(await runtimeFor(res).catalog.workers(String(res.locals.delegation), req.query)); });
  app.get('/v1/resources', async (req, res) => { res.json(await runtimeFor(res).catalog.resources(String(res.locals.delegation), req.query)); });
  app.post('/v1/resources/resolve-share', async (req, res) => { const body = resolveShareInput.parse(req.body); res.json(await runtimeFor(res).catalog.share(body.url)); });
  app.get('/v1/resources/:merchantId/:offerId', async (req, res) => { res.json(await runtimeFor(res).catalog.inspect(String(req.params.merchantId), String(req.params.offerId))); });
  app.post('/v1/tasks/readiness', async (req, res) => { res.json(await checkTask(runtimeFor(res), String(res.locals.delegation), req.body)); });
  app.post('/v1/commands/:name', async (req, res) => { const name = String(req.params.name); requireThat(Object.hasOwn(commands, name) && commands[name]!.role !== 'seller', 'unknown_command'); res.json(await executeCommand(name, req.body, { buyer: runtimeFor(res), principal: String(res.locals.delegation) })); });
  app.get('/v1/tasks/:id/details', (req, res) => { res.json(buyerDetails(runtimeFor(res), uuid.parse(req.params.id), String(res.locals.delegation))); });
  app.get('/v1/tasks/:id/events', (req, res) => { res.json(taskEvents(runtimeFor(res).core, uuid.parse(req.params.id), String(res.locals.delegation), req.query)); });
  app.post('/v1/tasks', (req, res) => { res.status(201).json(runtimeFor(res).create(String(res.locals.delegation), buyerTask.parse(req.body))); });
  app.get('/v1/tasks/:id', (req, res) => { res.json(runtimeFor(res).view(uuid.parse(req.params.id), String(res.locals.delegation))); });
  app.post('/v1/tasks/:id/tick', async (req, res) => {
    z.object({}).strict().parse(req.body); const id = uuid.parse(req.params.id), owner = String(res.locals.delegation);
    const runtime = runtimeFor(res); runtime.view(id, owner); await runtime.tick(id); res.json(runtime.view(id, owner));
  });
  app.use((_req, res) => { res.status(404).json({ error: 'route_not_found' }); });
  const errors: ErrorRequestHandler = (e: unknown, _req, res, _next) => {
    const type = e && typeof e === 'object' && 'type' in e ? e.type : undefined;
    const code = type === 'entity.too.large' ? 'request_too_large' : type === 'entity.parse.failed' ? 'invalid_json' : faultCode(e);
    const status = type === 'entity.too.large' ? 413 : type === 'entity.parse.failed' || e instanceof z.ZodError ? 400 : code === 'job_not_found' ? 404 : e instanceof RuntimeFault ? 409 : 500;
    res.status(status).json({ error: code });
  };
  app.use(errors); return app;
}
