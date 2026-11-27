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
