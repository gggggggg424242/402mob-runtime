import { z } from 'zod';
import type { BuyerRuntime } from './buyer.js';
import { canonical, requireThat, uuid } from './common.js';
import { buyerDetailsInSnapshot, taskDetails } from './actions.js';

export const stopPurchaseInput = z.object({
  id: uuid, requestId: uuid, expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();
export const purchaseStopDecision = z.object({
  protocol: z.literal('402mob.purchase-stop.v1'), taskId: uuid, requestId: uuid,
  outcome: z.enum(['stopped', 'not_stopped']),
  reason: z.enum(['stopped_before_payment', 'already_stopped', 'task_running', 'unresolved_effect',
    'payment_preparation_exists', 'payment_authority_exists', 'payment_settled', 'task_terminal', 'execution_requires_recovery']),
  observedRevision: z.number().int().nonnegative(), decidedAt: z.string().datetime(), replayed: z.boolean(),
  task: taskDetails,
  authorizesPayment: z.literal(false), replacementAuthorized: z.literal(false),
  sellerCancellation: z.literal('not_requested'), refund: z.literal('not_requested'),
}).strict();

/** Authority reduction only. Never release a reservation or infer safety from lease expiry. */
export function stopPurchase(runtime: BuyerRuntime, owner: string, value: unknown) {
  const q = stopPurchaseInput.parse(value), { wallet, core } = runtime, { store } = wallet;
  return wallet.commitAuthorityChange(() => {
    wallet.policy(owner); // Expired/revoked buyer credentials may still reduce authority.
    const job = core.get(q.id);
    requireThat(job && job.profile === runtime.name && job.owner === owner, 'job_not_found');
    const request = canonical(q);
    const prior = store.db.prepare('SELECT request,decision FROM runtime_purchase_stop_requests WHERE owner=? AND request_id=?').get(owner, q.requestId);
    if (prior) {
      requireThat(prior.request === request, 'purchase_stop_request_conflict');
      return purchaseStopDecision.parse({ ...JSON.parse(String(prior.decision)), replayed: true });
    }
    requireThat(job.revision === q.expectedRevision, 'purchase_stop_revision_conflict');
    const stopped = store.db.prepare('SELECT task_id FROM runtime_purchase_stops WHERE task_id=?').get(q.id);
    const reservation = wallet.reservation(q.id);
    const lease = store.db.prepare('SELECT lease FROM jobs WHERE id=?').get(q.id);
    const uncertain = store.db.prepare("SELECT 1 FROM actions WHERE job=? AND status='uncertain' LIMIT 1").get(q.id);
    const state = job.state as { stage?: string; operationId?: string; transaction?: string };
    const reason = stopped ? 'already_stopped'
      : reservation?.status === 'settled' ? 'payment_settled'
      : reservation?.payment ? 'payment_authority_exists'
      : reservation ? 'payment_preparation_exists'
      : job.status === 'complete' || job.status === 'rejected' ? 'task_terminal'
      : lease?.lease !== null ? 'task_running'
      : uncertain ? 'unresolved_effect'
      : state.operationId || state.transaction || ['result', 'receipt', 'done'].includes(state.stage ?? '') ? 'execution_requires_recovery'
      : 'stopped_before_payment';
    const newlyStopped = reason === 'stopped_before_payment';
    // Refusal spam cannot exhaust the one successful stop allowed per retained task.
    if (!newlyStopped) {
      requireThat(Number(store.db.prepare('SELECT COUNT(*) n FROM runtime_purchase_stop_requests WHERE task_id=? AND stopped_now=0').get(q.id)?.n) < 32 &&
        Number(store.db.prepare('SELECT COUNT(*) n FROM runtime_purchase_stop_requests WHERE stopped_now=0').get()?.n) < 10000, 'purchase_stop_capacity');
    }
    if (newlyStopped) {
      store.db.prepare('INSERT INTO runtime_purchase_stops(task_id,owner,request_id,at) VALUES(?,?,?,?)').run(q.id, owner, q.requestId, wallet.clock());
      store.db.prepare("UPDATE jobs SET status='rejected',error='purchase_stopped',revision=revision+1,next_at=0 WHERE id=?").run(q.id);
      core.event(q.id, 'stopped', 'purchase_stopped');
    }
    const decision = purchaseStopDecision.parse({ protocol: '402mob.purchase-stop.v1', taskId: q.id, requestId: q.requestId,
      outcome: newlyStopped || stopped ? 'stopped' : 'not_stopped', reason, observedRevision: job.revision,
      decidedAt: new Date(wallet.clock()).toISOString(), replayed: false, task: buyerDetailsInSnapshot(runtime, q.id, owner),
      authorizesPayment: false, replacementAuthorized: false, sellerCancellation: 'not_requested', refund: 'not_requested' });
    store.db.prepare('INSERT INTO runtime_purchase_stop_requests(owner,request_id,task_id,request,decision,stopped_now) VALUES(?,?,?,?,?,?)')
      .run(owner, q.requestId, q.id, request, canonical(decision), newlyStopped ? 1 : 0);
    return decision;
  });
}
