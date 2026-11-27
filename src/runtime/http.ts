import { z } from 'zod';
import { origin, RuntimeFault } from './common.js';

export class RemoteHttpFault extends RuntimeFault {
  constructor(readonly status: number, readonly remoteCode?: string) {
    super('remote_http_' + status + (remoteCode ? '_' + remoteCode : ''), status === 429 || status >= 500);
  }
}

export class RuntimeHttp {
  readonly origin: string;
  constructor(value: string, readonly fetcher: typeof fetch = fetch, private readonly apiKey?: string) { this.origin = origin(value); }
  async bytes(path: string, body?: unknown, headers: Record<string, string> = {}) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new RuntimeFault('invalid_api_path');
    try {
      const response = await this.fetcher(this.origin + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(this.apiKey ? { Authorization: 'Bearer ' + this.apiKey } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
      if (reader) try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.length;
        if (size > 1024 * 1024) throw new RuntimeFault('response_too_large'); chunks.push(item.value); } }
      finally { await reader.cancel().catch(() => {}); }
      return { status: response.status, headers: response.headers, bytes: Buffer.concat(chunks) };
    } catch (e) { if (e instanceof RuntimeFault) throw e; throw new RuntimeFault('transport_uncertain', true); }
  }
  async json<T>(path: string, schema: z.ZodType<T>, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const result = await this.bytes(path, body, headers);
    if (result.status < 200 || result.status >= 300) {
      let code: string | undefined;
      try {
        const body = JSON.parse(result.bytes.toString('utf8')) as { error?: unknown };
        if (typeof body?.error === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(body.error)) code = body.error;
      } catch { /* Never retain peer error text or malformed response bodies. */ }
      throw new RemoteHttpFault(result.status, code);
    }
    try { return schema.parse(JSON.parse(result.bytes.toString('utf8'))); }
    catch { throw new RuntimeFault('remote_schema_mismatch'); }
  }
}
