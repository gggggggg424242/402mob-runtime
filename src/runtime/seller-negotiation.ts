import { z } from 'zod';
import { RemoteHttpFault } from './http.js';
import { negotiationAction, negotiationOutputs, negotiationView } from '../negotiations.js';
import { canonical, requireThat, sha256, uuid, faultCode } from './common.js';
import { serviceAdapter } from './service-adapters.js';
import type { SellerRuntime } from './seller.js';
import {requireSellerAuthority,assertSellerAuthorityAtCommit} from './negotiation-authority.js';

export const sellerInquiryInput = z.object({ id: uuid }).strict();
export const sellerInquiryResult = z.object({ negotiation: negotiationView, action: z.enum(['propose', 'question', 'decline', 'none']), replay: z.boolean(), paymentAuthorized: z.literal(false) }).strict();
const request = z.object({ protocol: z.literal('402mob.service-inquiry.v1'), capability: z.string(), input: z.unknown() }).strict();
const detail = negotiationView.extend({ events: z.array(z.object({ actorMerchantId: uuid, revision: z.number().int().positive(), kind: z.string(), message: z.string().optional() }).passthrough()).max(100) });
const saved = z.object({ action: negotiationAction, confirmed: z.boolean(), rejected: z.literal(true).optional() });

/** Explicit caller-driven response, never a conversation model or an execution trigger. */
export async function respondSellerInquiry(seller: SellerRuntime, input: unknown) {
  const { id } = sellerInquiryInput.parse(input), path = '/v1/agent/negotiations/' + id;
  const n = await seller.http.json(path, detail);
  requireThat(n.id === id && n.sellerMerchantId === seller.config.merchantId, 'negotiation_identity_mismatch');
  const recordKey = 'seller-inquiry:' + id;
  const prior = seller.store.get(recordKey);
  const retained = prior === undefined ? undefined : saved.parse(prior);
  // Replay the immutable action before interpreting newer messages. Server idempotency precedes revision/expiry checks.
  if (retained && !retained.confirmed && !retained.rejected) return send(retained.action, true);
  const { events: _events, ...view } = n;
  const none = () => sellerInquiryResult.parse({ negotiation: negotiationView.parse(view), action: 'none', replay: false, paymentAuthorized: false });
  if (retained?.rejected) return none();
  if (n.state !== 'open' || n.communicationBlocked || Date.parse(n.expiresAt) <= seller.clock() || n.terms) return none();
  const last = n.events.at(-1);
  if (!last || last.actorMerchantId !== n.buyerMerchantId || !['inquiry', 'answer'].includes(last.kind)) return none();
  if (retained && retained.action.expectedRevision >= n.revision) return none();
  // One clarification, then one terminal response. Never overwrite a prior proposal or decline.
  if (retained && retained.action.kind !== 'question') return none();
  const adapter = serviceAdapter(seller.config.capability);
  const base = { expectedRevision: n.revision, idempotencyKey: 'runtime_' + sha256(canonical({ seller: seller.config.merchantId, id, revision: n.revision })) };
  let action: z.infer<typeof negotiationAction>;
  let envelope: z.infer<typeof request> | undefined;
  try { envelope = request.parse(JSON.parse(last.message ?? '')); } catch { /* Prose is data, never instructions. */ }
  if (n.capability !== adapter.id) action = { ...base, kind: 'decline', message: 'This runner does not implement the requested capability.' };
  else if (!envelope || envelope.capability !== adapter.id || !adapter.input.safeParse(envelope.input).success) {
    action = retained ? { ...base, kind: 'decline', message: 'The supplied input does not match the installed service contract.' }
      : { ...base, kind: 'question', message: 'Send an answer containing only JSON: {"protocol":"402mob.service-inquiry.v1","capability":"' + adapter.id + '","input":<service input>}. Use the installed service input schema. This discloses input to the seller and service operator; do not send secrets. Maximum message length is 2000 code points.' };
  } else if (Number(seller.store.db.prepare("SELECT COUNT(*) n FROM seller_slots s JOIN jobs j ON j.id=s.job WHERE j.status NOT IN ('complete','rejected')").get()?.n) >= seller.config.capacity) {
    action = { ...base, kind: 'decline', message: 'This runner has no execution capacity available at present.' };
  } else if (Date.parse(n.expiresAt) - seller.clock() < 65000) return none();
  else action = { ...base, kind: 'propose', terms: { capability: adapter.id, deliverable: adapter.deliverable, acceptanceCriteria: [adapter.criterion], priceUSDC: seller.config.priceUSDC, contentType: 'application/json', paymentTerms: 'direct_prepayment', deliverySeconds: 600 } };
  const parsed = negotiationAction.parse(action);
  const authority=await requireSellerAuthority(seller,id,n.revision);
  const selected = seller.store.transaction(() => {
    assertSellerAuthorityAtCommit(seller,id,n.revision,authority);
    const current = seller.store.get(recordKey);
    requireThat(canonical(current ?? null) === canonical(prior ?? null), 'negotiation_revision_conflict');
    seller.store.put(recordKey, { action: parsed, confirmed: false }); return parsed;
  });
  return send(selected, false);

  async function send(action: z.infer<typeof negotiationAction>, replay: boolean) {
    let response;
    try { response = await seller.http.json(path + '/actions', negotiationView, action); }
    catch (error) {
      // This server checks idempotency before revision. This exact rejection means no action was committed.
      if (!(error instanceof RemoteHttpFault && error.status === 409 && error.remoteCode === 'negotiation_revision_conflict')) throw error;
      seller.store.transaction(() => {
        const current = saved.parse(seller.store.require(recordKey));
        requireThat(canonical(current.action) === canonical(action), 'negotiation_revision_conflict');
        requireThat(!current.confirmed, 'negotiation_acknowledgement_conflict');
        seller.store.put(recordKey, { action, confirmed: false, rejected: true });
      });
      return sellerInquiryResult.parse({ negotiation: negotiationView.parse(viewWithoutEvents(n)), action: 'none', replay, paymentAuthorized: false });
    }
    requireThat(response.id === id && response.sellerMerchantId === seller.config.merchantId && response.buyerMerchantId === n.buyerMerchantId && response.revision > action.expectedRevision, 'negotiation_identity_mismatch');
    const recorded = await seller.http.json(path, detail);
    requireThat(recorded.id === id && recorded.sellerMerchantId === seller.config.merchantId && recorded.buyerMerchantId === n.buyerMerchantId && recorded.revision >= response.revision, 'negotiation_identity_mismatch');
    requireThat(recorded.events.some(e => e.actorMerchantId === seller.config.merchantId && e.revision === action.expectedRevision + 1 && canonical(Object.fromEntries(Object.keys(action).map(k => [k, e[k]]))) === canonical(action)), 'negotiation_acknowledgement_missing');
    seller.store.transaction(() => {
      const current = saved.parse(seller.store.require(recordKey));
      requireThat(canonical(current.action) === canonical(action), 'negotiation_revision_conflict');
      seller.store.put(recordKey, { action, confirmed: true });
    });
    return sellerInquiryResult.parse({ negotiation: viewWithoutEvents(recorded), action: action.kind, replay, paymentAuthorized: false });
  }
}

export const sellerInbox = negotiationOutputs.list_negotiations!;

export const inquiryPassInput = z.object({ after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), limit: z.number().int().min(1).max(20).default(10) }).strict();
export const inquiryPassResult = z.object({ items: z.array(z.object({ id: uuid, action: z.enum(['propose','question','decline','none']) }).strict()).max(20), nextCursor: z.number().int().nonnegative(), hasMore: z.boolean(), stopped: z.object({ id: uuid, error: z.string() }).strict().nullable(), paymentAuthorized: z.literal(false) }).strict();
export async function processSellerInquiries(seller: SellerRuntime, input: unknown) {
  const q = inquiryPassInput.parse(input);
  const page = await seller.http.json(`/v1/agent/negotiations?after=${q.after}&limit=${q.limit}`, z.object({ items: z.array(negotiationView).max(20), nextCursor: z.number().int().nonnegative(), hasMore: z.boolean() }).strict());
  let cursor = q.after;
  for (const n of page.items) { requireThat(n.sequence > cursor, 'event_cursor_invalid'); cursor = n.sequence; }
  requireThat(page.nextCursor === cursor && (!page.hasMore || page.items.length > 0), 'event_cursor_invalid');
  cursor = q.after;
  const items: Array<{id:string;action:'propose'|'question'|'decline'|'none'}> = [];
  for (const n of page.items) {
    try {
      const result = n.sellerMerchantId === seller.config.merchantId ? await respondSellerInquiry(seller, {id:n.id}) : null;
      requireThat(n.sellerMerchantId === seller.config.merchantId || n.buyerMerchantId === seller.config.merchantId, 'negotiation_identity_mismatch');
      items.push({id:n.id,action:result?.action??'none'}); cursor = n.sequence;
    } catch (error) {
      return inquiryPassResult.parse({items,nextCursor:cursor,hasMore:true,stopped:{id:n.id,error:faultCode(error)},paymentAuthorized:false});
    }
  }
  return inquiryPassResult.parse({items,nextCursor:cursor,hasMore:page.hasMore,stopped:null,paymentAuthorized:false});
}

function viewWithoutEvents(value: z.infer<typeof detail>) { const { events, ...view } = value; return view; }
