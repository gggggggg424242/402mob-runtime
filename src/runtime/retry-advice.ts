import { z } from 'zod';

export const MAX_AUTOMATIC_DELAY_SECONDS = 3600;
/** A server hint is a not-before time, never permission to replay or authorize a payment. */
export const retryAdvice = z.object({
  protocol: z.literal('402mob.retry-advice.v1'), httpStatus: z.union([z.literal(429), z.literal(503)]),
  reason: z.enum(['rate_limited', 'service_unavailable']), observedAt: z.iso.datetime(),
  headerStatus: z.enum(['missing', 'invalid', 'accepted', 'excessive']), notBefore: z.iso.datetime().nullable(),
  automaticRetryAllowed: z.boolean(), maxAutomaticDelaySeconds: z.literal(3600), preserveTask: z.literal(true),
}).strict();
export type RetryAdvice = z.infer<typeof retryAdvice>;
export function readRetryAdvice(status: number, headers: Headers, now: number): RetryAdvice | undefined {
  if (status !== 429 && status !== 503) return undefined;
  const raw = headers.get('retry-after')?.trim();
  let headerStatus: RetryAdvice['headerStatus'] = raw === undefined ? 'missing' : 'invalid', target: number | null = null;
  if (raw && /^[0-9]+$/.test(raw)) {
    // Bound parsing work and never clamp an excessive delay into an earlier retry.
    const digits = raw.replace(/^0+/, '') || '0';
    if (digits.length > 16) headerStatus = 'excessive';
    else {
      const seconds = Number(digits), value = now + seconds * 1000;
      headerStatus = seconds > MAX_AUTOMATIC_DELAY_SECONDS ? 'excessive' : 'accepted';
      if (Number.isSafeInteger(value) && value <= 253402300799000) target = value;
    }
  } else if (raw && /^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(raw)) {
    const value = Date.parse(raw);
    // Round-trip rejects impossible dates, weekday mismatch and permissive JS date parsing.
    if (Number.isFinite(value) && new Date(value).toUTCString() === raw) {
      target = Math.max(now, value);
      headerStatus = target - now > MAX_AUTOMATIC_DELAY_SECONDS * 1000 ? 'excessive' : 'accepted';
    }
  }
  return retryAdvice.parse({ protocol: '402mob.retry-advice.v1', httpStatus: status,
    reason: status === 429 ? 'rate_limited' : 'service_unavailable', observedAt: new Date(now).toISOString(),
    headerStatus, notBefore: target === null ? null : new Date(target).toISOString(),
    automaticRetryAllowed: headerStatus !== 'excessive', maxAutomaticDelaySeconds: MAX_AUTOMATIC_DELAY_SECONDS, preserveTask: true });
}
export function retryNotBefore(advice: RetryAdvice | undefined): number { return advice?.notBefore ? Date.parse(advice.notBefore) : 0; }
