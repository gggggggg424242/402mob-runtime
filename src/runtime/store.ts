import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, openSync, closeSync, writeFileSync, readFileSync, fsyncSync, existsSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonical, digest, requireThat, RuntimeFault, uuid } from './common.js';

function privateFile(path: string) {
  const s = lstatSync(path);
  requireThat(s.isFile() && !s.isSymbolicLink() && s.uid === process.getuid?.() && (s.mode & 0o077) === 0, 'unsafe_private_file');
}
export function writeNewPrivate(path: string, value: unknown) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}
export function writePrivateAtomic(path: string, value: unknown) {
  const temp = path + '.' + randomUUID() + '.tmp'; writeNewPrivate(temp, value); renameSync(temp, path);
  const fd = openSync(resolve(path, '..'), 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function readPrivateJson(path: string): unknown {
  privateFile(path);
  requireThat(lstatSync(path).size <= 2 * 1024 * 1024, 'private_file_too_large');
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}
const bindingSchema = z.object({ version: z.literal(1), id: uuid, kind: z.enum(['wallet', 'seller', 'fixture']) }).strict();
const recordSchema = z.object({ value: z.string(), digest: digest });

/** Private local SQLite journal. A missing database is never silently recreated on open. */
export class RuntimeStore {
  readonly db: DatabaseSync;
  readonly directory: string;
  readonly id: string;
  readonly kind: 'wallet' | 'seller' | 'fixture';
  constructor(directory: string, create?: 'wallet' | 'seller' | 'fixture') {
    this.directory = resolve(directory);
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.directory);
    requireThat(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0, 'unsafe_runtime_directory');
    const marker = join(this.directory, 'identity.json'), file = join(this.directory, 'runtime.sqlite');
    if (create) {
      requireThat(!existsSync(marker) && !existsSync(file), 'runtime_already_exists');
      writeNewPrivate(marker, { version: 1, id: randomUUID(), kind: create });
      closeSync(openSync(file, 'wx', 0o600));
    }
    const identity = bindingSchema.parse(readPrivateJson(marker));
    privateFile(file);
    for (const suffix of ['-wal', '-shm', '-journal']) if (existsSync(file + suffix)) privateFile(file + suffix);
    this.id = identity.id; this.kind = identity.kind;
    this.db = new DatabaseSync(file, { open: true });
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      if (create) {
        this.db.exec(`
          CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL,digest TEXT NOT NULL);
          CREATE TABLE jobs(id TEXT PRIMARY KEY,profile TEXT NOT NULL,owner TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
            failures INTEGER NOT NULL DEFAULT 0,cycles INTEGER NOT NULL DEFAULT 0,error TEXT,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE actions(job TEXT NOT NULL REFERENCES jobs(id),key TEXT NOT NULL,input_hash TEXT NOT NULL,
            status TEXT NOT NULL,attempts INTEGER NOT NULL,result TEXT,replay TEXT NOT NULL,PRIMARY KEY(job,key));
          CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL,kind TEXT NOT NULL,code TEXT NOT NULL,at INTEGER NOT NULL);
        `);
        this.put('identity', identity);
      }
      requireThat(canonical(this.get('identity')) === canonical(identity), 'runtime_identity_mismatch');
      this.db.exec('CREATE INDEX IF NOT EXISTS runtime_events_job_sequence ON events(job,sequence)');
      this.db.exec('CREATE TABLE IF NOT EXISTS buyer_intents(id TEXT PRIMARY KEY,owner TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,task_id TEXT UNIQUE)');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS runtime_purchase_stops(task_id TEXT PRIMARY KEY REFERENCES jobs(id),owner TEXT NOT NULL,request_id TEXT NOT NULL,at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS runtime_purchase_stop_requests(owner TEXT NOT NULL,request_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES jobs(id),request TEXT NOT NULL,decision TEXT NOT NULL,stopped_now INTEGER NOT NULL,PRIMARY KEY(owner,request_id));
        CREATE INDEX IF NOT EXISTS runtime_purchase_stop_counts ON runtime_purchase_stop_requests(stopped_now,task_id);
        CREATE TABLE IF NOT EXISTS runtime_observer_connections(id TEXT PRIMARY KEY,token_hash TEXT UNIQUE NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS runtime_notification_subscriptions(id TEXT PRIMARY KEY,owner TEXT NOT NULL,config TEXT NOT NULL,digest TEXT NOT NULL,next_at INTEGER NOT NULL,observed_at INTEGER,error TEXT,stopped INTEGER NOT NULL DEFAULT 0,resync INTEGER NOT NULL DEFAULT 0,observation_token TEXT);
        CREATE TABLE IF NOT EXISTS runtime_notifications(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,subscription_id TEXT NOT NULL REFERENCES runtime_notification_subscriptions(id),body TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,delivery_token TEXT,acknowledged INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS runtime_notifications_pending ON runtime_notifications(subscription_id,acknowledged,available_at);
        CREATE TABLE IF NOT EXISTS seller_sales(task_id TEXT PRIMARY KEY REFERENCES jobs(id),transaction_hash TEXT UNIQUE,operation_id TEXT UNIQUE,body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS purchase_session_observations(intent_id TEXT PRIMARY KEY REFERENCES buyer_intents(id),owner TEXT NOT NULL,digest TEXT NOT NULL,negotiations TEXT NOT NULL,observed_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS purchase_session_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,intent_id TEXT NOT NULL REFERENCES buyer_intents(id),owner TEXT NOT NULL,body TEXT NOT NULL,at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS purchase_session_event_lookup ON purchase_session_events(intent_id,sequence);
        CREATE TABLE IF NOT EXISTS recurring_purchases(id TEXT PRIMARY KEY,owner TEXT NOT NULL,config TEXT NOT NULL,baseline TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,next_check INTEGER NOT NULL,last_blocker TEXT);
        CREATE TABLE IF NOT EXISTS recurring_occurrences(agreement_id TEXT NOT NULL REFERENCES recurring_purchases(id),owner TEXT NOT NULL,slot INTEGER NOT NULL,task_id TEXT UNIQUE NOT NULL,body TEXT NOT NULL,PRIMARY KEY(agreement_id,slot));
        CREATE TABLE IF NOT EXISTS recurring_occurrence_expirations(task_id TEXT PRIMARY KEY REFERENCES recurring_occurrences(task_id),expired_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS recurring_controls(agreement_id TEXT NOT NULL REFERENCES recurring_purchases(id),owner TEXT NOT NULL,request_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,request_id));
        CREATE TABLE IF NOT EXISTS runtime_authority_challenges(id TEXT PRIMARY KEY,negotiation_id TEXT NOT NULL,body TEXT NOT NULL,proof TEXT,receipt TEXT);
        CREATE INDEX IF NOT EXISTS runtime_authority_challenges_negotiation ON runtime_authority_challenges(negotiation_id);
        CREATE TABLE IF NOT EXISTS runtime_authority_proofs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,intent_id TEXT NOT NULL,challenge_id TEXT UNIQUE NOT NULL,input_hash TEXT NOT NULL,body TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS workflow_attributions(owner TEXT NOT NULL,kind TEXT NOT NULL,target_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,kind,target_id));
        CREATE TABLE IF NOT EXISTS purchase_ledger_times(job TEXT PRIMARY KEY,created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS exchange_attempt_reports(intent_id TEXT NOT NULL REFERENCES buyer_intents(id),owner TEXT NOT NULL,sequence INTEGER NOT NULL,request_id TEXT NOT NULL,body TEXT NOT NULL,at INTEGER NOT NULL,observed TEXT NOT NULL,PRIMARY KEY(intent_id,sequence),UNIQUE(owner,request_id));
        CREATE TABLE IF NOT EXISTS purchase_session_feedback(intent_id TEXT PRIMARY KEY REFERENCES buyer_intents(id),owner TEXT NOT NULL,request_id TEXT NOT NULL,body TEXT NOT NULL,at INTEGER NOT NULL);
      `);
      requireThat(Object.values(this.db.prepare('PRAGMA quick_check').get() ?? {})[0] === 'ok', 'runtime_corrupt');
    } catch (error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }
  /** Coherent read across multiple journal tables without a write reservation. */
  snapshot<T>(fn: () => T): T {
    this.db.exec('BEGIN DEFERRED');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  get<T = unknown>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value,digest FROM metadata WHERE key=?').get(key);
    if (!row) return undefined;
    const r = recordSchema.parse(row);
    // Detect accidental record edits; this is not authentication against the filesystem owner.
    requireThat(this.hash(r.value) === r.digest, 'runtime_record_corrupt');
    return JSON.parse(r.value) as T;
  }
  put(key: string, value: unknown) {
    const encoded = canonical(value);
    this.db.prepare('INSERT INTO metadata VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,digest=excluded.digest').run(key, encoded, this.hash(encoded));
  }
  private hash(value: string) { return createHash('sha256').update(value).digest('hex'); }
  require<T = unknown>(key: string): T {
    const value = this.get<T>(key); if (value === undefined) throw new RuntimeFault('runtime_record_missing'); return value;
  }
}
