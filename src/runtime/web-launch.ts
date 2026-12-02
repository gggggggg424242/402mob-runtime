import { createInterface } from 'node:readline';
import type { Server } from 'node:http';
import { WalletWebService } from './web-service.js';
import { createWalletOwnerApp } from './web-server.js';
import { createWalletApp } from './server.js';
import { faultCode, requireThat } from './common.js';
import type { RuntimeStore } from './store.js';
import type { ChainReader } from './chain.js';
import { listenLoopback } from './listener.js';

/** Bind both interfaces to loopback; only the static console belongs on the public subdomain. */
export async function runWalletWeb(store: RuntimeStore, chain: ChainReader, settings: {
  serviceOrigin: string; port: number; webPort: number; webOrigin: string; modelConfig?: string; stopped: () => boolean;
  print: (value: unknown) => void;
}) {
  requireThat(settings.port !== settings.webPort, 'wallet_ports_must_differ');
  const agentGateway = `http://127.0.0.1:${settings.port}`, ownerGateway = `http://127.0.0.1:${settings.webPort}`;
  const service = new WalletWebService(store, chain, { serviceOrigin: settings.serviceOrigin, agentGateway,
    ...(settings.modelConfig ? { modelConfig: settings.modelConfig } : {}) });
  const owner = createWalletOwnerApp(service, { webOrigin: settings.webOrigin });
  const agent = createWalletApp(() => service.runtime);
  const servers: Server[] = [];
  let input: ReturnType<typeof createInterface> | undefined;
  try {
    for (const [app, port] of [[agent, settings.port], [owner.app, settings.webPort]] as const) {
      const server = await listenLoopback(app, port); servers.push(server);
      server.requestTimeout = 20000; server.headersTimeout = 10000;
    }
    const pair = () => {
      try {
        const pending = owner.issuePair(), fragment = new URLSearchParams({ gateway: ownerGateway, pair: pending.code }).toString();
        settings.print({ console: owner.webOrigin + '/#' + fragment, localConsole: ownerGateway + '/#' + fragment,
          expiresAt: pending.expiresAt, agentGateway, message: 'Open one link on this computer. Keep pairing links private. Press Enter here for a new five-minute link.' });
      } catch (error) { settings.print({ error: faultCode(error) }); }
    };
    pair();
    input = createInterface({ input: process.stdin, terminal: false }); input.on('line', pair);
    while (!settings.stopped()) {
      try { await service.tick(); } catch (error) { settings.print({ error: faultCode(error), next: 'State retained; inspect the same jobs.' }); }
      await new Promise<void>(resolve => setTimeout(resolve, 1000));
    }
  } finally {
    agent.beginMcpShutdown();
    input?.close(); process.stdin.pause(); owner.invalidateSessions();
    await Promise.all(servers.map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections(); })));
    await agent.drainMcp();
  }
}
