import { runtimeDistribution } from './distribution.js';
import type { RuntimeCore } from './core.js';
import { publicCode } from './actions.js';
import { requireThat } from './common.js';
/** Explicit local export. Never traverse input, state, actions, credentials or peer payloads. */
export function diagnostics(core: RuntimeCore, id: string) {
  const job = core.get(id); requireThat(job, 'job_not_found');
  const rawStage = (job.state as { stage?: unknown })?.stage;
  const stage = typeof rawStage === 'string' && ['create', 'bind', 'quote', 'pay', 'result', 'receipt', 'done', 'inspect', 'funding', 'deliver'].includes(rawStage) ? rawStage : 'unknown';
  return { version: runtimeDistribution.version, stage, recoveryGuidance: { authoritative: false, command: job.profile === 'seller-v1' ? 'seller_get_task' : 'get_task', instruction: 'Read authenticated task details using the original task ID. This redacted diagnostic does not determine the next action.' }, protocol: '402mob.runtime-diagnostic.v1', taskIncluded: false, profile: job.profile === 'buyer-v1' ? 'buyer' : 'seller', status: job.status, revision: job.revision, failures: job.failures, cycles: job.cycles, error: publicCode(job.error),
    events: Number(core.store.db.prepare('SELECT COUNT(*) n FROM events WHERE job=?').get(id)?.n),
    actions: Number(core.store.db.prepare('SELECT COUNT(*) n FROM actions WHERE job=?').get(id)?.n),
    uploadPerformed: false };
}
