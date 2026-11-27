import {negotiationExecution,type NegotiationExecution,type NegotiationReference} from '../transaction-evidence/negotiation.js';
import { z } from 'zod';
import { USDC } from '../payments.js';
import { quoteSignatureText } from '../crypto.js';
import { atomic, date, digest, requireThat, uuid, signature, canonical, sha256 } from './common.js';

export const challenge = z.object({ challengeId: uuid, message: z.string().max(10000), expiresAt: date });
export const proof = challenge.extend({ signature });
export const quote = z.object({ id: uuid, amountAtomic: atomic, deliverable: z.string().max(300), contentType: z.enum(['application/json', 'text/plain; charset=utf-8']), termsHash: digest, expiresAt: date });
export const ticket = z.object({ id: uuid, merchantId: uuid, capability: z.string(), inputHash: digest, maxPriceAtomic: atomic,
  state: z.enum(['open', 'claimed', 'quoted', 'accepted', 'paying', 'paid', 'delivered', 'accepted_by_buyer', 'disputed', 'expired']),
  expiresAt: date, claimExpiresAt: date.nullable(), quote: quote.nullable(), payment: z.object({ operationId: uuid.nullable(), transaction: z.string().regex(/^0x[0-9a-fA-F]{64}$/).nullable() }),
  result: z.object({ sha256: digest.nullable(), contentType: z.string().nullable() }) });
export const ticketResponse = z.object({ ticket });
export const privateTicket = ticket.extend({ negotiation:negotiationExecution.optional(),buyer: z.string(), input: z.unknown() });
export type Ticket = z.infer<typeof ticket>;
export const quoteChallenge = challenge.extend({ quote: quote.extend({ payTo: z.string(), network: z.literal('eip155:8453'), asset: z.string() }) });

export function unexpired(c: z.infer<typeof challenge>, now: number, maxMs: number) {
  requireThat(Date.parse(c.expiresAt) > now + 1000 && Date.parse(c.expiresAt) <= now + maxMs + 30000, 'challenge_expired_or_invalid');
}
export function grantMessage(c: z.infer<typeof challenge>, b: { buyer: string; merchantId: string; capability: string; input: unknown; expiresInSeconds: number;negotiation?:NegotiationReference|undefined }, amount: string, key: string, now: number): string {
  unexpired(c, now, 300000);
  const issued = c.message.match(/^Issued: (.+)$/m)?.[1]; requireThat(issued, 'grant_issued_missing');
  requireThat(Number.isFinite(Date.parse(issued)) && Math.abs(now - Date.parse(issued)) < 300000, 'grant_issued_invalid');
  const expires = new Date(Date.parse(issued) + b.expiresInSeconds * 1000).toISOString(), inputHash = sha256(canonical(b.input));
  const policy = { ...(b.negotiation?{negotiation:b.negotiation}:{}),buyer: b.buyer.toLowerCase(), merchantId: b.merchantId, capability: b.capability, inputHash, maxAmount: amount, expiresInSeconds: b.expiresInSeconds, idempotencyKey: key };
  return ['402Mob agent work ticket grant', ...(b.negotiation?[`Negotiation: ${canonical(b.negotiation)}`]:[]),'Origin: ORIGIN', `Buyer wallet: ${b.buyer.toLowerCase()}`, `Worker merchant: ${b.merchantId}`, `Capability: ${quoteSignatureText(b.capability)}`,
    `Input SHA-256: ${inputHash}`, `Maximum USDC atomic: ${amount}`, 'Network: eip155:8453', `Asset: ${USDC}`, `Issued: ${issued}`, `Ticket expires: ${expires}`,
    `Idempotency key: ${key}`, `Policy SHA-256: ${sha256(canonical(policy))}`, `Challenge: ${c.challengeId}`, `Expires: ${c.expiresAt}`,
    'This EIP-191 signature grants this ticket policy up to its maximum budget. It does not authorize payment. Accepting a seller quote and x402 payment each require separate authorization.'].join('\n');
}
export function quoteHash(t: Ticket & {negotiation?:NegotiationExecution|undefined}) {
  const q = t.quote; requireThat(q, 'quote_missing');
  return sha256(canonical({ ...(t.negotiation?{negotiation:t.negotiation}:{}),ticketId: t.id, merchantId: t.merchantId, quoteId: q.id, amount: q.amountAtomic, deliverable: q.deliverable, contentType: q.contentType, expiresAt: q.expiresAt }));
}
