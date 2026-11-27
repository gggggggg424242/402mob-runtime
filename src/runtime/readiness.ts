import {descriptorHash} from './service-descriptors.js';
import {serviceAdapter} from './service-adapters.js';
import { intentTaskDeadline } from './intent-binding.js';
import { z } from 'zod';
import { buyerTask, type BuyerRuntime } from './buyer.js';
import { canonical, sha256, toAtomic } from './common.js';
export const readiness = z.object({ protocol: z.literal('402mob.runtime-readiness.v1'), status: z.enum(['ready', 'blocked', 'unknown']), observedAt: z.string().datetime(), taskDigest: z.string().length(64), authorizesPayment: z.literal(false), checks: z.array(z.object({ name: z.string(), status: z.enum(['pass', 'fail', 'unknown']), code: z.string() }).strict()) }).strict();
/** Observation only. No signing, reservations, task creation or private challenge requests. */
export async function checkTask(runtime: BuyerRuntime, principal: string, input: unknown) {
  const task = buyerTask.parse(input), checks: z.infer<typeof readiness>['checks'] = [];
  const add = (name: string, status: 'pass' | 'fail' | 'unknown', code: string) => checks.push({ name, status, code });
  const finish = () => readiness.parse({ protocol: '402mob.runtime-readiness.v1', status: checks.some(c => c.status === 'fail') ? 'blocked' : checks.some(c => c.status === 'unknown') ? 'unknown' : 'ready', observedAt: new Date(runtime.wallet.clock()).toISOString(), taskDigest: sha256(canonical(task)), authorizesPayment: false, checks });
  // Recovery is not a second admission. Authenticate ownership before exposing any task state.
  runtime.wallet.policy(principal);
  const old = runtime.core.get(task.id);
  if (old) {
    const saved = { ...(old.input as Record<string, unknown>) }; delete saved.delegation; delete saved.deadline; delete saved.targetMerchantId;
    const same = old.profile === runtime.name && old.owner === principal && canonical(saved) === canonical(task);
    add('task_id', same ? 'unknown' : 'fail', same ? 'existing_task_use_details' : 'job_id_conflict');
    return finish();
  }
  try { intentTaskDeadline(runtime.wallet,principal,task,false); add('intent','pass','retained_binding_or_unbound'); } catch { add('intent','fail','intent_binding_or_deadline'); }
  const p = runtime.wallet.policy(principal).policy, artifact = 'kind' in task;
  try { runtime.wallet.assertActive(principal); add('authority', 'pass', 'active'); } catch { add('authority', 'fail', 'delegation_inactive'); }
  const merchant = task.merchantId ?? p.merchantId;
  add('merchant', merchant && (!p.merchantId || merchant === p.merchantId) ? 'pass' : 'fail', merchant ? 'merchant_policy' : 'task_merchant_required');
  add('capability', !p.capability || p.capability === (artifact ? 'prepared-artifact-v1' : serviceAdapter(task.capability).id) ? 'pass' : 'fail', 'capability_policy');
  const cap = p.maxPerPaymentUSDC ?? p.maxTotalUSDC;
  add('price_limit', !cap || toAtomic(task.maxPriceUSDC) <= toAtomic(cap) ? 'pass' : 'fail', 'task_price_policy');
  add('task_id', 'pass', 'new_task');
  let required = toAtomic(task.maxPriceUSDC);
  if (artifact) {
    try {
      const r = await runtime.catalog.inspect(task.merchantId, task.offerId); required = BigInt(r.terms.amountAtomic);
      add('terms', r.termsHash === task.termsHash ? 'pass' : 'fail', 'exact_terms_hash');
      add('price', required <= toAtomic(task.maxPriceUSDC) ? 'pass' : 'fail', 'exact_price');
      add('payee', !p.payee || p.payee.toLowerCase() === r.terms.payee.toLowerCase() ? 'pass' : 'fail', 'payee_policy');
    } catch { add('terms', 'unknown', 'inspection_unavailable_or_invalid'); }
  } else {
    add('descriptor',!task.descriptorHash||task.descriptorHash===descriptorHash(serviceAdapter(task.capability).id)?'pass':'fail','installed_descriptor');
    add('input',serviceAdapter(task.capability).input.safeParse(task.input).success?'pass':'fail','adapter_input');
    add('terms', 'unknown', 'quote_not_observed');
    if (task.negotiation) add('negotiation', 'unknown', 'private_binding_checked_during_execution');
  }
  const active = Number(runtime.wallet.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE owner=? AND status='active'").get(principal)?.n);
  const total = Number(runtime.wallet.store.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='active'").get()?.n);
  add('capacity', active < 10 && total < 100 ? 'pass' : 'fail', 'task_capacity');
  if (runtime.model) add('admission', 'unknown', 'optional_model_admission_checked_during_execution');
  add('journal_capacity', Number(runtime.wallet.store.db.prepare('SELECT COUNT(*) n FROM jobs').get()?.n) < 10000 ? 'pass' : 'fail', 'runtime_capacity');
  const funds = await runtime.wallet.spendingStatus(principal);
  add('funds', funds.spendableAtomic === null ? 'unknown' : BigInt(funds.spendableAtomic) >= required ? 'pass' : 'fail', funds.spendableAtomic === null ? 'chain_unavailable' : 'available_after_reservations_and_policy');
  return finish();
}
