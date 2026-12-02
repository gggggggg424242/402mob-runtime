import {retryAdvice} from './retry-advice.js';
import { z } from 'zod';
import { USDC, NETWORK } from '../payments.js';
import { uuid, digest, address, requireThat } from './common.js';
import type { Job } from './core.js';
import type { BuyerRuntime } from './buyer.js';

const base = { reason: z.string(), preserveTask: z.literal(true), mayAuthorizePayment: z.literal(false) };
export const nextAction = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('wait'), actor: z.enum(['runtime', 'seller', 'agent']), retryAfterSeconds: z.number().int().min(1).max(3600) }).strict(),
  z.object({ ...base, type: z.literal('fund_wallet'), actor: z.literal('owner'), network: z.literal(NETWORK), asset: address, address: address.nullable() }).strict(),
  z.object({ ...base, type: z.literal('supply_credential'), actor: z.enum(['agent', 'owner']), credentialKind: z.literal('delegation') }).strict(),
  z.object({ ...base, type: z.literal('owner_retry'), actor: z.literal('owner') }).strict(),
  z.object({ ...base, type: z.literal('recover_same_operation'), actor: z.literal('runtime') }).strict(),
  z.object({ ...base, type: z.literal('inspect_result'), actor: z.literal('agent') }).strict(),
  z.object({ ...base, type: z.literal('repair_configuration'), actor: z.enum(['owner', 'operator']) }).strict(),
  z.object({ ...base, type: z.literal('complete'), actor: z.literal('none') }).strict(),
  z.object({ ...base, type: z.literal('stop'), actor: z.literal('agent') }).strict(),
]);
// Never emit arbitrary adapter messages, merchant strings or executable repair commands.
const intentCodes = ['session_wait_capacity','session_observation_conflict','session_feedback_conflict','session_result_required','unsupported_adapter','service_descriptor_changed','negotiation_identity_required','negotiation_identity_mismatch','prepared_reference_required','fresh_intent_required','intent_dispatch_conflict','proposal_not_current','proposal_not_accepted','unresolved_execution','invalid_service_reference','intent_not_found', 'intent_id_conflict', 'intent_revision_conflict', 'intent_execution_bound', 'intent_deadline_expired', 'intent_capacity', 'intent_record_too_large', 'intent_candidate_required', 'intent_price_exceeded', 'intent_format_mismatch', 'intent_selection_required', 'intent_selection_locked', 'intent_task_conflict'];
const policyCodes = ['delegation_budget_exhausted', 'payment_outside_delegation', 'merchant_outside_delegation', 'capability_outside_delegation', 'task_exceeds_delegation', 'offer_outside_delegation'];
const safeCodes = new Set(['rate_limited','retry_not_due','runtime_response_schema_mismatch','runtime_state_schema_mismatch','purchase_stopped','purchase_stop_request_conflict','purchase_stop_revision_conflict','purchase_stop_capacity','observer_scope_denied','observer_inactive','notification_subscription_not_found','notification_subscription_conflict','notification_subscription_capacity','notification_wait_capacity','notification_not_found','notification_delivery_conflict','notification_lease_expired','notification_record_mismatch','notification_subscription_not_stopped','notification_queue_not_drained','sale_not_recorded','sale_payment_not_recorded','sale_reconciliation_superseded','sale_record_mismatch','sale_terms_mismatch','sale_payment_changed','payment_reused_for_other_work','authority_expired','authority_request_conflict','authority_identity_mismatch','authority_negotiation_changed','authority_issuer_untrusted','authority_capacity','authority_intent_mismatch','authority_outside_delegation','authority_signature_invalid','authority_challenge_already_issued','authority_not_found','authority_challenge_mismatch','authority_replay_conflict','authority_not_active','authority_proof_required',...intentCodes, ...policyCodes,'transport_uncertain', 'payment_outcome_uncertain', 'chain_unavailable', 'chain_confirming', 'insufficient_usdc', 'insufficient_funds', 'delegation_revoked', 'delegation_expired', 'negotiation_evidence_invalid', 'offer_terms_changed', 'task_deadline_recovery_required', 'adapter_failure', 'wallet_balance_insufficient', 'active', 'complete', 'rejected', 'retry_same_job', 'upstream_unavailable', 'agent_connection_required', 'delegation_credential_required', 'schema_mismatch', 'unknown_command', 'job_not_found', 'buyer_context_required', 'seller_context_required', 'local_gateway_required', 'credential_identity_mismatch', 'remote_http_401', 'remote_http_404', 'job_id_conflict', 'remote_schema_mismatch', 'model_configuration_required', 'model_configuration_changed']);
export function publicCode(code: string | null): string | null {
  if (code === null) return null;
  const remote = /^remote_http_([0-9]{3})(?:_([a-z][a-z0-9_]{0,79}))?$/.exec(code);
  if (remote) {
    const status = Number(remote[1]);
    if (status === 500 && ['runtime_state_schema_mismatch','runtime_response_schema_mismatch'].includes(remote[2] ?? '')) return remote[2]!;
    if (status === 429) return 'rate_limited';
    if (status >= 500) return 'upstream_unavailable';
    // Only normalize known status/code pairs; never surface arbitrary peer text.
    const allowed: Record<number, string[]> = {
      400: ['schema_mismatch'],
      401: ['delegation_credential_required','observer_inactive'],
      403: ['delegation_revoked', 'delegation_expired','observer_scope_denied'],
      404: ['job_not_found', 'unknown_command'],
      409: [...intentCodes, ...policyCodes, 'job_id_conflict', 'delegation_revoked', 'delegation_expired', 'offer_terms_changed', 'insufficient_usdc', 'insufficient_funds'],
    };
    if (remote[2] && allowed[status]?.includes(remote[2])) return remote[2];
    if (status === 401 || status === 404) return 'remote_http_' + status;
    return 'execution_stopped';
  }
  return safeCodes.has(code) ? code : 'execution_stopped';
}
export function projectAction(job: Pick<Job, 'status' | 'error' | 'nextAt' | 'retryAdvice'>, stage: string, now: number, payment = 'not_authorized', fundingAddress: string | null = null, role: 'buyer' | 'seller' = 'buyer'): z.infer<typeof nextAction> {
  const error = publicCode(job.error);
  const b = { preserveTask: true as const, mayAuthorizePayment: false as const, reason: publicCode(job.error) ?? stage };
  if (job.status === 'rejected') return { ...b, type: 'stop', actor: 'agent' };
  if (job.status === 'needs_attention') {
    if (policyCodes.includes(error ?? '')) return { ...b, type: 'repair_configuration', actor: 'owner' };
    if (['insufficient_usdc', 'insufficient_funds', 'wallet_balance_insufficient'].includes(job.error ?? '')) return { ...b, type: 'fund_wallet', actor: 'owner', network: NETWORK, asset: USDC, address: fundingAddress };
    if (['transport_uncertain', 'chain_unavailable', 'chain_confirming', 'payment_outcome_uncertain', 'upstream_unavailable', 'rate_limited'].includes(error ?? '')) return { ...b, type: 'owner_retry', actor: 'owner' };
    return { ...b, type: 'stop', actor: 'agent' };
  }
  if (job.status === 'complete') return { ...b, type: 'complete', actor: 'none' };
  if (job.error && !['transport_uncertain', 'payment_outcome_uncertain', 'chain_unavailable', 'chain_confirming', 'upstream_unavailable', 'rate_limited'].includes(error ?? '')) return { ...b, type: 'stop', actor: 'agent' };
  if (job.retryAdvice && job.nextAt > now) return { ...b, type: 'wait', actor: role === 'seller' ? 'agent' : 'runtime', retryAfterSeconds: Math.max(1, Math.min(3600, Math.ceil((job.nextAt - now) / 1000))) };
  if (payment === 'signed' || job.error === 'payment_outcome_uncertain') return { ...b, type: 'recover_same_operation', actor: 'runtime' };
  return { ...b, type: 'wait', actor: role === 'buyer' && stage === 'quote' ? 'seller' : role === 'seller' ? 'agent' : 'runtime', retryAfterSeconds: Math.max(1, Math.min(3600, Math.ceil((job.nextAt - now) / 1000))) };
}
export const taskDetails = z.object({
  protocol: z.literal('402mob.runtime-task.v1'), taskId: uuid, revision: z.number().int().nonnegative(), role: z.enum(['buyer', 'seller']),
  status: z.enum(['active', 'complete', 'rejected', 'needs_attention']), stage: z.string(), error: z.string().nullable(), nextAction,
  retryAt: z.iso.datetime().nullable().optional(), retryAdvice: retryAdvice.optional(),
  references: z.object({ ticketId: uuid.nullable(), operationId: uuid.nullable(), negotiationId: uuid.nullable(), acceptedRevision: z.number().int().positive().nullable(), negotiationTermsHash: digest.nullable(), resourceTermsHash: digest.nullable(), quoteHash: digest.nullable(), resultHash: digest.nullable(), transaction: z.string().nullable() }).strict(),
  receiptRecorded: z.boolean().nullable(), verification: z.enum(['accepted', 'disputed', 'not_observed']), resultAvailable: z.boolean(), payment: z.enum(['not_authorized', 'reserved', 'signed', 'settled', 'confirmed', 'not_observed']),
  continuation: z.object({ command: z.enum(['get_task', 'seller_get_task']), arguments: z.object({ id: uuid }).strict(), observedRevision: z.number().int().nonnegative(), effect: z.literal('read') }).strict(),
}).strict();
export function taskRetryDetails(job: Job) { return { retryAt: job.retryAdvice && job.status === 'active' ? new Date(job.nextAt).toISOString() : null, ...(job.retryAdvice ? { retryAdvice: job.retryAdvice } : {}) }; }
export function buyerDetails(runtime: BuyerRuntime, id: string, principal: string) {
  return runtime.wallet.store.snapshot(() => buyerDetailsInSnapshot(runtime,id,principal));
}
/** Caller must hold a coherent journal snapshot. */
export function buyerDetailsInSnapshot(runtime: BuyerRuntime, id: string, principal: string) {
  const view = runtime.view(id, principal), job = runtime.core.get(id)!;
  const input = job.input as { negotiation?: { id?: string; negotiationId?: string; acceptedRevision?: number; termsHash?: string }; termsHash?: string };
  const state = job.state as { accepted?: { quote?: { termsHash?: string } } };
  return taskDetails.parse({ ...taskRetryDetails(job), protocol: '402mob.runtime-task.v1', taskId: id, revision: job.revision, role: 'buyer', status: job.status, stage: view.stage, error: publicCode(job.error), nextAction: view.verdict === 'disputed' ? { type: 'inspect_result', actor: 'agent', reason: 'result_disputed', preserveTask: true, mayAuthorizePayment: false } : projectAction(job, view.stage, runtime.wallet.clock(), view.payment, runtime.wallet.address),
    references: { ticketId: view.ticketId, operationId: view.operationId, negotiationId: input.negotiation?.negotiationId ?? input.negotiation?.id ?? null, acceptedRevision: input.negotiation?.acceptedRevision ?? null, negotiationTermsHash: input.negotiation?.termsHash ?? null, resourceTermsHash: input.termsHash ?? null, quoteHash: state.accepted?.quote?.termsHash ?? null, resultHash: view.resultHash, transaction: view.transaction },
    receiptRecorded: view.receiptRecorded, verification: view.verdict ?? 'not_observed', resultAvailable: view.resultBase64 !== null, payment: view.payment, continuation: { command: 'get_task', arguments: { id }, observedRevision: job.revision, effect: 'read' } });
}
export const eventQuery = z.object({ after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), limit: z.coerce.number().int().min(1).max(100).default(20) }).strict();
export const eventPage = z.object({ taskId: uuid, items: z.array(z.object({ sequence: z.number().int(), kind: z.string(), code: z.string(), at: z.number().int() }).strict()).max(100), nextCursor: z.number().int().nonnegative(), hasMore: z.boolean(), pollAfterSeconds: z.literal(5), refreshSnapshot: z.boolean() }).strict();
const eventCodes = new Set(['active', 'complete', 'rejected', 'retry_same_job', 'claim', 'quote', 'execute', 'deliver', 'negotiation-evidence', 'artifact-receipt', 'read-result', 'payment_pending', 'payment_submitted', 'seller_claim_renewed', 'expired_unpaid_commitment_released']);
function eventCode(code: string) {
  if (eventCodes.has(code) || /^(grant-terms|quote-terms|receipt-terms|grant-proof|create-ticket|quote-proof|accept-quote|receipt-proof|submit-receipt)(:[1-3])?$/.test(code) || /^renew_(create|quote|receipt)_proof$/.test(code)) return code;
  const mapped = publicCode(code); return mapped === 'execution_stopped' ? 'unclassified_event' : mapped;
}
export function taskEvents(core: BuyerRuntime['core'], id: string, principal: string, input: unknown) {
  return core.store.snapshot(() => {
  const job = core.get(id); requireThat(job && job.owner === principal, 'job_not_found');
  const q = eventQuery.parse(input);
  // Global sequence gaps are normal: other tasks have events. A supplied cursor must belong to this task.
  const refreshSnapshot = q.after > 0 && !core.store.db.prepare('SELECT sequence FROM events WHERE job=? AND sequence=?').get(id, q.after);
  const rows = core.store.db.prepare('SELECT sequence,kind,code,at FROM events WHERE job=? AND sequence>? ORDER BY sequence LIMIT ?').all(id, refreshSnapshot ? 0 : q.after, q.limit + 1);
  const items = rows.slice(0, q.limit).map(r => ({ sequence: Number(r.sequence), kind: ['transition', 'owner_intervention', 'dispatch', 'retry', 'stopped', 'observation'].includes(String(r.kind)) ? String(r.kind) : 'runtime_event', code: eventCode(String(r.code)), at: Number(r.at) }));
  return eventPage.parse({ taskId: id, items, nextCursor: items.at(-1)?.sequence ?? (refreshSnapshot ? 0 : q.after), hasMore: rows.length > q.limit, pollAfterSeconds: 5, refreshSnapshot: Boolean(refreshSnapshot) });
  });
}
