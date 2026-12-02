import {RemoteHttpFault} from './http.js';
import {retryAdvice, retryNotBefore, type RetryAdvice} from './retry-advice.js';
import { randomUUID } from 'node:crypto';
import { RuntimeStore } from './store.js';
import { canonical, sha256, faultCode, requireThat, RuntimeFault } from './common.js';

export interface Job {
  id: string; profile: string; owner: string; input: unknown; state: unknown;
  status: 'active' | 'complete' | 'rejected' | 'needs_attention'; revision: number;
  retryAdvice?: RetryAdvice; nextAt: number; failures: number; cycles: number; error: string | null;
}
export interface Transition { state: unknown; status?: Job['status']; waitMs?: number }
export interface Context {
  job: Job;
  now: number;
  /** Persist intent before dispatch. Only explicitly replayable effects may be retried after uncertainty. */
  effect<T>(key: string, input: unknown, replay: 'safe' | 'never', perform: () => Promise<T>): Promise<T>;
  record(code: string): void;
  assertLease(): void;
}
export interface Profile { name: string; step(context: Context): Promise<Transition> }

/** Shared control loop: no payment, merchant, model or task-specific branches. */
export class RuntimeCore {
  constructor(readonly store: RuntimeStore, readonly clock = Date.now) {}
  create(id: string, profile: string, owner: string, input: unknown, state: unknown): Job {
    return this.store.transaction(() => {
      const existing = this.get(id);
      if (existing) {
        requireThat(existing.profile === profile && existing.owner === owner && canonical(existing.input) === canonical(input), 'job_id_conflict');
        return existing;
      }
      requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM jobs').get()?.n) < 10000, 'runtime_capacity');
      this.store.db.prepare('INSERT INTO jobs(id,profile,owner,input,state) VALUES(?,?,?,?,?)').run(id, profile, owner, canonical(input), canonical(state));
      return this.get(id)!;
    });
  }
  get(id: string): Job | undefined {
    const r = this.store.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    if (!r) return undefined;
    const advice = this.store.get<RetryAdvice | null>('task-retry:' + id);
    return { ...(advice ? {retryAdvice: retryAdvice.parse(advice)} : {}), id: String(r.id), profile: String(r.profile), owner: String(r.owner), input: JSON.parse(String(r.input)) as unknown,
      state: JSON.parse(String(r.state)) as unknown, status: r.status as Job['status'], revision: Number(r.revision),
      nextAt: Number(r.next_at), failures: Number(r.failures), cycles: Number(r.cycles), error: r.error as string | null };
  }
  active(profile: string): Job[] {
    return this.store.db.prepare("SELECT id FROM jobs WHERE profile=? AND status='active' ORDER BY next_at,rowid LIMIT 100").all(profile).map(r => this.get(String(r.id))!);
  }
  event(job: string, kind: string, code: string) {
    this.store.db.prepare('INSERT INTO events(job,kind,code,at) VALUES(?,?,?,?)').run(job, kind, code, this.clock());
    // Keep bounded local event history; task snapshots and effect journals remain intact.
    this.store.db.prepare('DELETE FROM events WHERE job=? AND sequence NOT IN (SELECT sequence FROM events WHERE job=? ORDER BY sequence DESC LIMIT 1000)').run(job, job);
  }
  context(id: string) {
    const j = this.get(id); requireThat(j, 'job_not_found');
    const recent = this.store.db.prepare('SELECT kind,code,at FROM events WHERE job=? ORDER BY sequence DESC LIMIT 12').all(id);
    return { id, profile: j.profile, status: j.status, revision: j.revision, failures: j.failures, cycles: j.cycles, nextAt: j.nextAt, ...(j.retryAdvice ? {retryAdvice: j.retryAdvice} : {}), recent };
  }
  /** Explicit owner intervention; never changes terms, nonce, reservation or completed effects. */
  retry(id: string, validate?: (job: Job) => void) {
    this.store.transaction(() => {
      const job = this.get(id); requireThat(job?.status === 'needs_attention', 'job_not_stopped');
      requireThat(retryNotBefore(job.retryAdvice) <= this.clock(), 'retry_not_due');
      validate?.(job);
      const count = this.store.get<number>('retries:' + id) ?? 0;
      requireThat(count < 3, 'owner_retry_limit');
      const active = this.store.db.prepare('SELECT lease_until FROM jobs WHERE id=?').get(id);
      requireThat(Number(active?.lease_until) <= this.clock(), 'job_still_running');
      this.store.put('retries:' + id, count + 1);
      this.store.put('task-retry:' + id, null);
      this.store.db.prepare("UPDATE actions SET attempts=0 WHERE job=? AND status='uncertain' AND replay='safe'").run(id);
      this.store.db.prepare("UPDATE jobs SET status='active',revision=revision+1,failures=0,error=NULL,next_at=0 WHERE id=?").run(id);
      this.event(id, 'owner_intervention', 'retry_same_job');
    });
  }
  async tick(id: string, profile: Profile): Promise<Job> {
    const lease = randomUUID(), now = this.clock();
    const claimed = this.store.transaction(() => {
      const j = this.get(id); requireThat(j && j.profile === profile.name, 'job_profile_mismatch');
      if (j.status !== 'active' || j.nextAt > now) return false;
      return this.store.db.prepare('UPDATE jobs SET lease=?,lease_until=? WHERE id=? AND lease_until<=?').run(lease, now + 120000, id, now).changes === 1;
    });
    if (!claimed) return this.get(id)!;
    const assertLease = () => {
      const r = this.store.db.prepare('SELECT lease,lease_until,status FROM jobs WHERE id=?').get(id);
      requireThat(r?.lease === lease && r.status === 'active' && Number(r.lease_until) > this.clock() + 20000, 'runtime_lease_lost');
    };
    const j = this.get(id)!;
    try {
      requireThat(j.cycles < 20000, 'runtime_cycle_limit');
      const ctx: Context = { job: j, now, assertLease, record: code => this.event(id, 'observation', code),
        effect: async <T>(key: string, input: unknown, replay: 'safe' | 'never', perform: () => Promise<T>) => {
          const cached = this.store.transaction(() => {
            assertLease();
            const hash = sha256(canonical(input));
            const prior = this.store.db.prepare('SELECT * FROM actions WHERE job=? AND key=?').get(id, key);
            if (prior) {
              requireThat(prior.input_hash === hash && prior.replay === replay, 'action_terms_changed');
              if (prior.status === 'complete') return { result: JSON.parse(String(prior.result)) as T };
              requireThat(replay === 'safe', 'uncertain_nonreplayable_action');
              requireThat(Number(prior.attempts) < 4, 'action_retry_limit');
            }
            this.store.db.prepare(`INSERT INTO actions VALUES(?,?,?,'uncertain',1,NULL,?)
              ON CONFLICT(job,key) DO UPDATE SET attempts=attempts+1`).run(id, key, hash, replay);
            this.event(id, 'dispatch', key);
            return undefined;
          });
          if (cached) return cached.result;
          const result = await perform();
          this.store.transaction(() => {
            assertLease();
            this.store.db.prepare("UPDATE actions SET status='complete',result=? WHERE job=? AND key=?").run(canonical(result), id, key);
          });
          return result;
        } };
      const next = await profile.step(ctx); assertLease();
      const delay = next.waitMs ?? 1000;
      requireThat(Number.isSafeInteger(delay) && delay >= 0 && delay <= 3600000, 'invalid_schedule');
      this.store.transaction(() => {
        assertLease();
        const changed = this.store.db.prepare('UPDATE jobs SET state=?,status=?,revision=revision+1,cycles=cycles+1,failures=0,error=NULL,next_at=? WHERE id=? AND lease=?')
          .run(canonical(next.state), next.status ?? 'active', this.clock() + delay, id, lease);
        if (changed.changes === 1) { this.store.put('task-retry:' + id, null); this.event(id, 'transition', next.status ?? 'active'); }
      });
    } catch (e) {
      const code = faultCode(e), advice = e instanceof RemoteHttpFault ? e.retryAdvice : undefined;
      const retry = e instanceof RuntimeFault && e.retryable && j.failures < 3;
      const nextAt = Math.max(this.clock() + Math.min(60000, 2000 * 2 ** j.failures), retryNotBefore(advice));
      this.store.transaction(() => {
        const changed = this.store.db.prepare("UPDATE jobs SET status=?,revision=revision+1,failures=failures+1,cycles=cycles+1,error=?,next_at=? WHERE id=? AND lease=? AND status='active'")
          .run(retry ? 'active' : 'needs_attention', code, nextAt, id, lease);
        if (changed.changes === 1) { this.store.put('task-retry:' + id, advice ?? null); this.event(id, retry ? 'retry' : 'stopped', code); }
      });
    } finally {
      this.store.db.prepare('UPDATE jobs SET lease=NULL,lease_until=0 WHERE id=? AND lease=?').run(id, lease);
    }
    return this.get(id)!;
  }
}
