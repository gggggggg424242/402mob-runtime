import express, { type ErrorRequestHandler } from 'express';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { NETWORK, USDC } from '../payments.js';
import { faultCode, origin, requireThat, RuntimeFault, sha256 } from './common.js';
import { WalletWebService } from './web-service.js';
import { emptyWebInput, webSessionInput, webSession, webHealth, walletWebCsp, WEB_WALLET_ORIGIN, WALLET_CONSOLE_PROTOCOL } from './web-contract.js';

const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']],
  ['/browser-wallet.js', ['browser-wallet.js', 'text/javascript']],
  ['/metamask.js', ['metamask.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']], ['/favicon.svg', ['favicon.svg', 'image/svg+xml']]]);
// Keep the allowlisted filename relative to this root. Absolute sendFile paths
// reject hidden installation ancestors such as npx's .npm cache as dotfiles.
const assetRoot = fileURLToPath(new URL('../../public/wallet/', import.meta.url));
const secret = (prefix: string) => prefix + randomBytes(32).toString('hex');
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Distinct owner endpoint; never add owner routes or browser origins to the agent API. */
export function createWalletOwnerApp(service: WalletWebService, settings: { webOrigin?: string; clock?: () => number } = {}) {
  const webOrigin = origin(settings.webOrigin ?? WEB_WALLET_ORIGIN), clock = settings.clock ?? Date.now;
  const publicUrl = new URL(webOrigin);
  requireThat(publicUrl.protocol === 'https:' || publicUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(publicUrl.hostname), 'invalid_wallet_web_origin');
  const pairs = new Map<string, number>(), sessions = new Map<string, { origin: string; expiresAt: number }>();
  const cleanup = () => { for (const [key, expiry] of pairs) if (expiry <= clock()) pairs.delete(key); for (const [key, session] of sessions) if (session.expiresAt <= clock()) sessions.delete(key); };
  const issuePair = () => {
    cleanup(); requireThat(pairs.size < 8, 'pairing_capacity');
    const code = secret('mobpair_'), expiresAt = clock() + 300000; pairs.set(sha256(code), expiresAt);
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  };
  const app = express(); app.disable('x-powered-by'); app.disable('etag'); app.set('strict routing', true);
  let bucket = { count: 0, until: 0 };
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY', 'Content-Security-Policy': walletWebCsp, 'Cross-Origin-Resource-Policy': 'same-origin' });
    const port = req.socket.localPort, host = req.headers.host ?? '';
    if (!loopback.has(req.socket.remoteAddress ?? '') || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) {
      res.status(403).json({ error: 'local_host_required' }); return;
    }
    const requestOrigin = req.get('Origin'), localOrigin = 'http://' + host;
    if (requestOrigin && ![webOrigin, localOrigin].includes(requestOrigin)) { res.status(403).json({ error: 'wallet_origin_denied' }); return; }
    res.locals.browserOrigin = requestOrigin ?? localOrigin;
    if (requestOrigin) { res.set('Access-Control-Allow-Origin', requestOrigin); res.vary('Origin'); }
    if (req.method === 'OPTIONS') {
      const requestedHeaders = (req.get('Access-Control-Request-Headers') ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
      if (!requestOrigin || !['GET', 'POST'].includes(req.get('Access-Control-Request-Method') ?? '') || requestedHeaders.some(h => !['authorization', 'content-type', 'x-402mob-wallet'].includes(h))) {
        res.status(403).json({ error: 'wallet_preflight_denied' }); return;
      }
      res.set({ 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-402Mob-Wallet', 'Access-Control-Max-Age': '0' });
      if (req.get('Access-Control-Request-Private-Network') === 'true') res.set('Access-Control-Allow-Private-Network', 'true');
      res.status(204).end(); return;
    }
    if (!req.path.startsWith('/api/')) { next(); return; }
    if (Object.keys(req.query).length) { res.status(400).json({ error: 'unexpected_query' }); return; }
    if (bucket.until <= clock()) bucket = { count: 0, until: clock() + 60000 };
    if (++bucket.count > 240) { res.set('Retry-After', '60').status(429).json({ error: 'wallet_rate_limited' }); return; }
    if (req.method === 'POST' && (!requestOrigin || req.get('X-402Mob-Wallet') !== '1')) { res.status(403).json({ error: 'owner_browser_request_required' }); return; }
    if (req.method === 'POST' && !req.is('application/json')) { res.status(415).json({ error: 'json_required' }); return; }
    cleanup(); next();
  });
  for (const [path, [file, type]] of assets) app.get(path, (_req, res) => { res.type(type!).sendFile(file!, { root: assetRoot, dotfiles: 'deny' }); });
  app.use(express.json({ limit: '16kb', strict: true, inflate: false }));
  app.get('/api/healthz', (_req, res) => { res.json(webHealth.parse({ protocol: '402mob.owner-wallet-web.v1', consoleProtocol: WALLET_CONSOLE_PROTOCOL, network: NETWORK, asset: USDC })); });
  app.post('/api/session', (req, res) => {
    const { code } = webSessionInput.parse(req.body), key = sha256(code), expiry = pairs.get(key);
    if (!expiry || expiry <= clock()) { res.status(401).json({ error: 'pairing_invalid_or_expired' }); return; }
    if (sessions.size >= 12) { res.status(429).json({ error: 'owner_session_capacity' }); return; }
    pairs.delete(key);
    const token = secret('mobowner_'), expiresAt = clock() + 3600000;
    sessions.set(sha256(token), { origin: String(res.locals.browserOrigin), expiresAt });
    res.json(webSession.parse({ token, expiresAt: new Date(expiresAt).toISOString() }));
  });
  app.use('/api', (req, res, next) => {
    const value = req.get('Authorization') ?? '', token = value.startsWith('Bearer ') ? value.slice(7) : '';
    const session = /^mobowner_[0-9a-f]{64}$/.test(token) ? sessions.get(sha256(token)) : undefined;
    if (!session || session.expiresAt <= clock()) { res.status(401).json({ error: 'owner_session_required' }); return; }
    if (session.origin !== res.locals.browserOrigin) { res.status(403).json({ error: 'owner_session_origin_changed' }); return; }
    res.locals.sessionId = sha256(token); next();
  });
  app.post('/api/logout', (req, res) => { emptyWebInput.parse(req.body); sessions.delete(String(res.locals.sessionId)); res.json({ ok: true }); });
  app.get('/api/state', (_req, res) => { res.json(service.state()); });
  app.post('/api/wallet', (req, res) => { res.json(service.create(req.body)); });
  app.post('/api/wallet/limit', (req, res) => { res.json(service.setLimit(req.body)); });
  app.post('/api/delegations/:id/allocation', (req, res) => { res.json(service.increaseAllocation(String(req.params.id), req.body)); });
  app.post('/api/delegations/:id/credential', (req, res) => { emptyWebInput.parse(req.body); res.json(service.credential(String(req.params.id))); });
  app.get('/api/balance', async (_req, res) => { res.json(await service.balance()); });
  app.get('/api/merchants/:id', async (req, res) => { res.json(await service.merchant(String(req.params.id))); });
  app.post('/api/delegations', (req, res) => { res.json(service.grant(req.body)); });
  app.post('/api/delegations/:id/revoke', (req, res) => { emptyWebInput.parse(req.body); res.json(service.revoke(String(req.params.id))); });
  app.post('/api/jobs/:id/retry', (req, res) => { emptyWebInput.parse(req.body); res.json(service.retry(String(req.params.id))); });
  app.use((_req, res) => { res.status(404).json({ error: 'route_not_found' }); });
  const errors: ErrorRequestHandler = (e: unknown, _req, res, _next) => {
    const type = e && typeof e === 'object' && 'type' in e ? e.type : undefined;
    const code = type === 'entity.too.large' ? 'request_too_large' : type === 'entity.parse.failed' ? 'invalid_json' : type === 'encoding.unsupported' ? 'encoding_unsupported' : faultCode(e);
    const status = type === 'entity.too.large' ? 413 : type === 'encoding.unsupported' ? 415 : type === 'entity.parse.failed' || e instanceof z.ZodError ? 400 : e instanceof RuntimeFault && e.retryable ? 503 : e instanceof RuntimeFault ? 409 : 500;
    res.status(status).json({ error: code });
  };
  app.use(errors);
  return { app, issuePair, webOrigin, invalidateSessions: () => { sessions.clear(); pairs.clear(); } };
}
