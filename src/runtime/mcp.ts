import {parseRequest,RequestValidationFault} from './request-validation.js';
import {defaultRemediation} from './authorization-remediation.js';
import {connectionCapabilities} from './connection-capabilities.js';
import { installedSkills } from './installed-skills.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { commandInventory, commands, executeCommand, remoteCommand, type CommandContext } from './commands.js';
import { RemoteHttpFault, type RuntimeHttp } from './http.js';
import { runtimeDistribution } from './distribution.js';
import { publicCode } from './actions.js';
import { faultCode, requireThat, canonical, sha256 } from './common.js';
export function runtimeMcp(options: { role: 'buyer' | 'seller'; connectionTools?:boolean; resolveClient?: () => Promise<RuntimeHttp>; resolveBuyerContext?: () => CommandContext; resolveSeller?: () => Promise<CommandContext> }) {
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  const inventory = commandInventory(options.role);
  const server = new Server({ name: '402mob-local-runtime-' + options.role, version: runtimeDistribution.version }, { capabilities: { tools: {} } });
  requireThat(!options.connectionTools||options.role==='buyer','buyer_context_required');
  requireThat(!options.resolveBuyerContext || options.role === 'buyer' && !options.resolveClient, 'buyer_context_required');
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    let available=inventory.commands;
    if(options.connectionTools){
      requireThat(options.resolveClient || options.resolveBuyerContext,'agent_connection_required');
      const access=options.resolveBuyerContext
        ? connectionCapabilities.parse(await executeCommand('get_connection_capabilities', {}, options.resolveBuyerContext()))
        : await (await options.resolveClient!()).json('/v1/commands/get_connection_capabilities',connectionCapabilities,{});
      requireThat(access.commandContractHash===sha256(canonical(inventory)),'tool_gateway_contract_mismatch');
      const names=new Set(access.commands.filter(c=>c.access!=='denied').map(c=>c.name));available=available.filter(c=>names.has(c.name));
    }
    return {tools:available.map(d => ({ name: d.name, description: d.description, inputSchema: d.inputSchema as { type: 'object' }, outputSchema: d.outputSchema as { type: 'object' }, annotations: { readOnlyHint: d.effect === 'none' || d.effect === 'read', destructiveHint: d.name === 'stop_purchase' || d.effect === 'spend' || d.effect === 'seller_execution' || d.effect === 'communication', idempotentHint: d.effect !== 'seller_execution' && d.effect !== 'local_write' && d.effect !== 'communication', openWorldHint: d.effect !== 'none' } })) };
  });
  server.setRequestHandler(CallToolRequestSchema, req => {
    const call = (async () => {
    try {
      requireThat(!closing, 'runtime_shutting_down');
      requireThat(inventory.commands.some(d => d.name === req.params.name), 'unknown_command');
      parseRequest(commands[req.params.name]!.input, req.params.arguments ?? {});
      // HTTP callers are reauthenticated even for offline commands. Their bearer is never
      // shared with another request, and stateful commands retain all gateway scope checks.
      const context = options.resolveBuyerContext?.();
      const value = context ? await executeCommand(req.params.name, req.params.arguments ?? {}, commands[req.params.name]!.effect === 'none' ? {} : context)
        : req.params.name === 'runtime_capabilities' ? inventory : req.params.name === 'runtime_skills' ? installedSkills(inventory) : options.role === 'buyer'
        ? await remoteCommand(req.params.name, req.params.arguments ?? {}, async () => { requireThat(options.resolveClient, 'agent_connection_required'); return options.resolveClient(); })
        : await executeCommand(req.params.name, req.params.arguments ?? {}, await options.resolveSeller!());
      const structuredContent = value as Record<string, unknown>;
      return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent };
    } catch (error) { const repair=error instanceof RemoteHttpFault?error.authorizationRemediation:defaultRemediation(faultCode(error));return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: publicCode(faultCode(error)), ...(error instanceof RemoteHttpFault ? { httpStatus: error.status } : {}), ...(repair?{authorizationRemediation:repair}:{}),...((error instanceof RequestValidationFault || error instanceof RemoteHttpFault)&&error.validation?{validation:error.validation}:{}),...(error instanceof RemoteHttpFault && error.retryAdvice?{retryAdvice:error.retryAdvice}:{}),preserveTask: true }) }] }; }
    })();
    pending.add(call);
    void call.finally(() => pending.delete(call));
    return call;
  });
  return Object.assign(server, { beginShutdown: () => { closing = true; }, drain: async () => { await Promise.allSettled([...pending]); } });
}
/** Track protocol requests through their final stdout write, including SDK serialization. */
class DrainingStdioTransport extends StdioServerTransport {
  private replies = new Map<string | number, { promise: Promise<void>; resolve: () => void }>();
  private outputFailed = false;
  private writes = new Set<Promise<void>>();
  override async start() {
    const receive = this.onmessage;
    this.onmessage = message => {
      if ('method' in message && 'id' in message) {
        let resolve!: () => void;
        const promise = new Promise<void>(done => { resolve = done; });
        this.replies.set(message.id, { promise, resolve });
      }
      receive?.(message);
    };
    await super.start();
  }
  override async send(message: JSONRPCMessage) {
    const write = new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve());
    });
    this.writes.add(write);
    try { await write; } catch (error) { this.outputFailed = true; throw error; }
    finally {
      this.writes.delete(write);
      if (!('method' in message) && 'id' in message && message.id !== undefined) { this.replies.get(message.id)?.resolve(); this.replies.delete(message.id); }
    }
  }
  async drainOutput() {
    await Promise.all([...this.replies.values()].map(r => r.promise));
    await Promise.all([...this.writes]);
    requireThat(!this.outputFailed, 'mcp_output_failed');
  }
}
/** CLI-owned lifecycle: stop admission, drain durable work, then close storage. */
export async function serveRuntimeMcp(options: Parameters<typeof runtimeMcp>[0] & { onShutdown?: () => void }) {
  const server = runtimeMcp(options), transport = new DrainingStdioTransport();
  let shuttingDown = false;
  const cleanupListeners = () => {
    process.off('SIGINT', shutdown); process.off('SIGTERM', shutdown);
    process.stdin.off('end', shutdown); process.stdin.off('close', shutdown); process.stdin.off('error', shutdown);
  };
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdin.pause();
    server.beginShutdown();
    // A stuck adapter must not keep a host alive indefinitely. Journals are retained.
    const deadline = setTimeout(() => process.exit(1), 5000);
    try {
      await server.drain();
      await transport.drainOutput();
      await server.close();
      options.onShutdown?.();
      cleanupListeners();
      clearTimeout(deadline);
      process.exit(0);
    } catch { process.exit(1); }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdin.once('error', shutdown);
  server.onclose = shutdown;
  try { await server.connect(transport); } catch (error) { cleanupListeners(); throw error; }
  if (process.stdin.readableEnded || process.stdin.destroyed) void shutdown();
  return server;
}
