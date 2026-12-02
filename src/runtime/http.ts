import {readRetryAdvice,type RetryAdvice} from './retry-advice.js';
import {parsePeerValidation,type RequestValidation} from './request-validation.js';
import {parseRemediation,type AuthorizationRemediation} from './authorization-remediation.js';
import { z } from 'zod';
import { origin, RuntimeFault } from './common.js';

export class RemoteHttpFault extends RuntimeFault {
  constructor(readonly status: number, readonly remoteCode?: string,readonly authorizationRemediation?: AuthorizationRemediation, readonly validation?: RequestValidation, readonly retryAdvice?: RetryAdvice) {
    super('remote_http_' + status + (remoteCode ? '_' + remoteCode : ''), (status === 429 || status >= 500) && retryAdvice?.automaticRetryAllowed !== false);
  }
}

/** Used also by the evidence client; rejects before consuming an untrusted error body. */
export function rateLimitAwareFetch(fetcher: typeof fetch, clock = Date.now): typeof fetch {
  return async (...args) => {
    const response = await fetcher(...args), advice = readRetryAdvice(response.status, response.headers, clock());
    if (advice) {
      await response.body?.cancel().catch(() => {});
      throw new RemoteHttpFault(response.status, undefined, undefined, undefined, advice);
    }
    return response;
  };
}
export class RuntimeHttp {
  readonly origin: string;
  constructor(value: string, readonly fetcher: typeof fetch = fetch, private readonly apiKey?: string, clock = Date.now) { this.origin = origin(value); this.fetcher = rateLimitAwareFetch(fetcher, clock); }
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
  async json<T>(path: string, schema: z.ZodType<T>, body?: unknown, headers?: Record<string, string>, requestSchema?: z.ZodType): Promise<T> {
    const result = await this.bytes(path, body, headers);
    if (result.status < 200 || result.status >= 300) {
      let code: string | undefined,repair:AuthorizationRemediation|undefined,validation:RequestValidation|undefined;
      try {
        const body = JSON.parse(result.bytes.toString('utf8')) as { error?: unknown; authorizationRemediation?:unknown; validation?:unknown };
        if (typeof body?.error === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(body.error)) code = body.error;
        repair=parseRemediation(result.status,code,body?.authorizationRemediation);
        validation=parsePeerValidation(result.status,code,body?.validation,requestSchema);
      } catch { /* Never retain peer error text or malformed response bodies. */ }
      throw new RemoteHttpFault(result.status, code,repair,validation);
    }
    try { return schema.parse(JSON.parse(result.bytes.toString('utf8'))); }
    catch { throw new RuntimeFault('remote_schema_mismatch'); }
  }
}
