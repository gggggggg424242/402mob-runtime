import { z } from 'zod';
import { canonical, sha256 } from '../crypto.js';

export { canonical, sha256 };
export const uuid = z.string().uuid();
export const address = z.string().regex(/^0x(?!0{40}$)[0-9a-fA-F]{40}$/);
export const atomic = z.string().regex(/^[1-9][0-9]{0,11}$/);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const date = z.string().datetime();
export const signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/);
export const amount = z.string().regex(/^(?!0(?:\.0{1,6})?$)(0|[1-9][0-9]{0,5})(\.[0-9]{1,6})?$/);
export function toAtomic(value: string): bigint {
  if (!/^(0|[1-9][0-9]{0,5})(\.[0-9]{1,6})?$/.test(value)) throw new RuntimeFault('invalid_amount');
  const [whole = '0', fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}
export function origin(value: string): string {
  const u = new URL(value);
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash ||
      !(u.protocol === 'https:' || u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) {
    throw new RuntimeFault('invalid_origin');
  }
  return u.origin;
}
/** Codes, never peer response text or secrets, are safe to include in general traces. */
export class RuntimeFault extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); this.name = 'RuntimeFault'; }
}
export function requireThat(value: unknown, code: string): asserts value {
  if (!value) throw new RuntimeFault(code);
}
export function faultCode(error: unknown): string {
  return error instanceof RuntimeFault ? error.code : error instanceof z.ZodError ? 'schema_mismatch' : 'adapter_failure';
}
