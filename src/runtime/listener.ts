import type express from 'express';
import type { Server } from 'node:http';
import { RuntimeFault } from './common.js';

/** Local bind failures contain no peer response text or wallet data. */
export class RuntimeListenFault extends RuntimeFault {
  constructor(readonly port: number, code: 'local_port_in_use' | 'local_port_permission_denied') { super(code); }
}

export function listenLoopback(app: express.Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    const ready = () => { server.off('error', failed); resolve(server); };
    const failed = (error: NodeJS.ErrnoException) => {
      server.off('listening', ready);
      if (error.code === 'EADDRINUSE') reject(new RuntimeListenFault(port, 'local_port_in_use'));
      else if (error.code === 'EACCES' || error.code === 'EPERM') reject(new RuntimeListenFault(port, 'local_port_permission_denied'));
      else reject(error);
    };
    server.once('error', failed); server.once('listening', ready);
  });
}

export function listenerDiagnostic(error: RuntimeListenFault) {
  return { address: '127.0.0.1', port: error.port,
    message: error.code === 'local_port_in_use'
      ? `Port ${error.port} is already in use. If your signer is running, return to its original terminal and press Enter for a fresh pairing link. To restart it, stop that process with Ctrl+C, then rerun the command with the same --dir. Do not run another signer for the same wallet on different ports.`
      : `Cannot bind local port ${error.port}: access was denied. Check local permissions or select an unprivileged port. Keep the same wallet directory and ensure its previous signer is stopped.` };
}
