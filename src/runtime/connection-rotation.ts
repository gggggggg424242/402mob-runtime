import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonical, origin, requireThat, sha256, uuid } from './common.js';
import { readPrivateJson, writeNewPrivate } from './store.js';
import type { DelegatedWallet } from './wallet.js';

const exportRequest = z.object({ id: uuid, requestId: uuid, expectedGeneration: uuid.nullable(), gateway: z.string(), path: z.string() }).strict();
function exists(path: string) {
  try { lstatSync(path); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}

/** Owner filesystem command only. The retained destination identifies one rotation, including retries. */
export function rotateConnectionFile(wallet: DelegatedWallet, id: string, destination: string, gatewayInput = 'http://127.0.0.1:4031') {
  uuid.parse(id);
  const path = resolve(destination), directory = dirname(path), gateway = origin(gatewayInput);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  requireThat(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0, 'unsafe_connection_directory');
  const key = 'connection-export:' + sha256(path);
  const request = wallet.commitAuthorityChange(() => {
    const prior = wallet.store.get(key);
    if (prior !== undefined) {
      const saved = exportRequest.parse(prior);
      requireThat(saved.id === id && saved.gateway === gateway && saved.path === path, 'connection_export_conflict');
      return saved;
    }
    requireThat(!exists(path), 'credential_file_exists');
    const grant = wallet.policy(id); requireThat(!grant.revoked, 'delegation_revoked');
    const saved = { id, requestId: randomUUID(), expectedGeneration: wallet.connectionGeneration(id), gateway, path };
    wallet.store.put(key, saved); return saved;
  });
  // Publish only the replacement. A crash here is recovered with the same path, not a second rotation.
  const connection = { ...wallet.rotateConnection(id, { requestId: request.requestId, expectedGeneration: request.expectedGeneration }), gateway };
  if (exists(path)) {
    const saved = readPrivateJson(path) as Record<string, unknown>;
    // Policies may have changed since export. Never overwrite or require rotating again to refresh a limit.
    requireThat(saved && saved.id === id && saved.token === connection.token && saved.wallet === wallet.address && saved.gateway === gateway, 'connection_export_conflict');
  } else {
    const temporary = join(directory, '.connection-' + randomUUID() + '.tmp');
    try {
      writeNewPrivate(temporary, connection);
      try { linkSync(temporary, path); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        requireThat(canonical(readPrivateJson(path)) === canonical(connection), 'connection_export_conflict');
      }
    } finally { if (exists(temporary)) unlinkSync(temporary); }
  }
  const fd = openSync(directory, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  return { delegationId: id, credentialFile: path, wallet: wallet.address, policy: connection.policy, generation: request.requestId };
}
