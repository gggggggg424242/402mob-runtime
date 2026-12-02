import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CommandContext } from './commands.js';
import { runtimeMcp } from './mcp.js';

export const HTTP_MCP_MAX_ACTIVE = 32;

/** One server/transport per authenticated POST. No sessions, token cache or shared identity. */
export function runtimeHttpMcp() {
  let closing = false;
  const pending = new Set<Promise<void>>();
  const handle = (req: Request, res: Response, resolveContext: () => CommandContext) => {
    if (closing || pending.size >= HTTP_MCP_MAX_ACTIVE) {
      res.status(503).set('Retry-After', '1').json({ error: closing ? 'runtime_shutting_down' : 'mcp_capacity' });
      return Promise.resolve();
    }
    const operation = (async () => {
      const server = runtimeMcp({ role: 'buyer', connectionTools: true, resolveBuyerContext: resolveContext });
      // Omitting sessionIdGenerator selects stateless mode in the pinned SDK.
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      // Bound the client connection, not the lifetime of an already admitted mutation.
      res.setTimeout(30000, () => res.destroy());
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } finally {
        server.beginShutdown();
        await server.drain();
        await server.close();
      }
    })();
    pending.add(operation);
    // Both branches consume the tracking promise; an aborted response must not create
    // an unhandled rejection or release storage while a durable handler is still running.
    void operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  };
  return { handle, beginShutdown: () => { closing = true; }, drain: async () => { await Promise.allSettled([...pending]); } };
}
