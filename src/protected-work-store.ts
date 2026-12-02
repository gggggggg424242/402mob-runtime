import type { DatabaseSync } from 'node:sqlite';
import { canonical, seal, unseal } from './crypto.js';
import { HttpError } from './errors.js';
import type {ChainSnapshot} from './protected-work-chain.js';
import {PROTECTED_MAX_OPEN_JOBS} from './protected-json.js';
import {z} from 'zod';
export interface ProtectedCandidate { attempt:number; resultHash:string; task:unknown; result:unknown; signature:string; replicaA?:string; replicaB?:string }
const proofSignature=z.string().regex(/^0x[0-9a-fA-F]{130}$/);
const candidateProofSchema=z.object({attempt:z.number().int().min(1).max(2),resultHash:z.string().regex(/^0x[a-f0-9]{64}$/),signature:proofSignature,replicaA:proofSignature.optional(),replicaB:proofSignature.optional()}).strict();
type CandidateProof=z.infer<typeof candidateProofSchema>;
function candidateProof(c:ProtectedCandidate):CandidateProof {
 return candidateProofSchema.parse({attempt:c.attempt,resultHash:c.resultHash,signature:c.signature,...(c.replicaA===undefined?{}:{replicaA:c.replicaA}),...(c.replicaB===undefined?{}:{replicaB:c.replicaB})});
}
export class ProtectedWorkStore {
 private db:Pick<DatabaseSync,'exec'|'prepare'>;
 constructor(raw:DatabaseSync,private key:Buffer,namespace:'protected'|'inspection'='protected'){
  const db=this.db={exec:(sql:string)=>raw.exec(sql.replaceAll('protected_',namespace+'_')),prepare:(sql:string)=>raw.prepare(sql.replaceAll('protected_',namespace+'_'))};
  db.exec(`CREATE TABLE IF NOT EXISTS protected_work (id TEXT PRIMARY KEY, payload BLOB NOT NULL, expires_at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS protected_work_v2 (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0, terminal INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS protected_candidates_v2 (id TEXT NOT NULL, attempt INTEGER NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(id,attempt));`);
  db.exec('BEGIN IMMEDIATE');try{
  if(!(db.prepare('PRAGMA table_info(protected_work_v2)').all() as {name:string}[]).some(c=>c.name==='deadline_at'))db.exec('ALTER TABLE protected_work_v2 ADD COLUMN deadline_at INTEGER');
  if(!(db.prepare('PRAGMA table_info(protected_candidates_v2)').all() as {name:string}[]).some(c=>c.name==='proof_payload'))db.exec('ALTER TABLE protected_candidates_v2 ADD COLUMN proof_payload BLOB');
  db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 watch(id:string,resolutionDeadline:number):void {
  if(!this.db.prepare('SELECT id FROM protected_work_v2 WHERE id=?').get(id)&&Number((this.db.prepare('SELECT count(*) n FROM protected_work_v2').get() as {n:number}).n)>=10000)throw new HttpError(503,'protected_capacity','Protected work retention capacity reached.');
  this.db.prepare('INSERT OR IGNORE INTO protected_work_v2(id,expires_at) VALUES(?,?)').run(id,(resolutionDeadline+30*86400)*1000);
 }
 get(id:string,attempt:number):ProtectedCandidate|null {
  const row=this.db.prepare('SELECT c.payload FROM protected_candidates_v2 c JOIN protected_work_v2 j ON j.id=c.id WHERE c.id=? AND c.attempt=? AND j.expires_at>?').get(id,attempt,Date.now()) as {payload:Uint8Array}|undefined;
  return row?JSON.parse(unseal(row.payload,this.key,`protected-v2:${id}:${attempt}`).toString('utf8')) as ProtectedCandidate:null;
 }
 /** One read snapshot; never decrypt new task/result bodies or mutate legacy rows. */
 evidenceCandidates(id:string):CandidateProof[] {
  try {
   // Inspection attempt 0 stores a buyer observation, not a seller candidate.
   const rows=this.db.prepare('SELECT c.attempt,c.payload,c.proof_payload FROM protected_candidates_v2 c JOIN protected_work_v2 j ON j.id=c.id WHERE c.id=? AND c.attempt IN (1,2) AND j.expires_at>? ORDER BY c.attempt').all(id,Date.now()) as {attempt:number;payload:Uint8Array;proof_payload:Uint8Array|null}[];
   return rows.map(row=>{
    const proof=row.proof_payload===null
     ?candidateProof(JSON.parse(unseal(row.payload,this.key,`protected-v2:${id}:${row.attempt}`).toString('utf8')) as ProtectedCandidate)
     :candidateProofSchema.parse(JSON.parse(unseal(row.proof_payload,this.key,`protected-proof-v1:${id}:${row.attempt}`).toString('utf8')));
    if(proof.attempt!==row.attempt)throw new Error('Candidate attempt mismatch');
    return proof;
   });
  }catch{throw new HttpError(503,'evidence_unavailable','Retained protected proofs could not be read. Preserve existing references; no new payment is required.');}
 }
 private packProof(id:string,candidate:ProtectedCandidate):Buffer {
  return seal(Buffer.from(JSON.stringify(candidateProof(candidate))),this.key,`protected-proof-v1:${id}:${candidate.attempt}`);
 }
 record(id:string,candidate:ProtectedCandidate,resolutionDeadline:number):boolean {
  this.db.exec('BEGIN IMMEDIATE');
  try{
   this.watch(id,resolutionDeadline);const saved=this.get(id,candidate.attempt);
   if(saved){if(saved.resultHash!==candidate.resultHash||canonical(saved.task)!==canonical(candidate.task))throw new HttpError(409,'candidate_conflict','This attempt already has an immutable signed candidate.');this.db.exec('COMMIT');return true;}
   this.db.prepare('INSERT INTO protected_candidates_v2(id,attempt,payload,proof_payload) VALUES(?,?,?,?)').run(id,candidate.attempt,seal(Buffer.from(JSON.stringify(candidate)),this.key,`protected-v2:${id}:${candidate.attempt}`),candidate.attempt===0?null:this.packProof(id,candidate));
   this.db.exec('COMMIT');return false;
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 attachReplicas(id:string,attempt:number,hash:string,replicaA:string,replicaB:string):void {
  this.db.exec('BEGIN IMMEDIATE');try{
   const saved=this.get(id,attempt);if(!saved||saved.resultHash!==hash)throw new HttpError(409,'candidate_conflict','Retained candidate is required.');
   const candidate={...saved,replicaA,replicaB};
   this.db.prepare('UPDATE protected_candidates_v2 SET payload=?,proof_payload=? WHERE id=? AND attempt=?').run(seal(Buffer.from(JSON.stringify(candidate)),this.key,`protected-v2:${id}:${attempt}`),this.packProof(id,candidate),id,attempt);
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 observe(id:string,s:ChainSnapshot):void {
  const j=s.job;this.watch(id,j.terms.resolutionDeadline);
  const deadline=j.state===1?j.terms.deliveryDeadline:j.state===2?j.evaluationUntil:j.state===3?Math.min(j.correctionUntil||j.reviewUntil,j.reviewUntil):j.state===4?j.reviewUntil:j.state===5?(s.now<j.appealUntil?j.appealUntil:j.fallbackUntil):j.terms.resolutionDeadline;
  this.db.prepare('UPDATE protected_work_v2 SET deadline_at=?,terminal=? WHERE id=?').run(deadline,[7,8].includes(j.state)?1:0,id);
 }
 watched():string[]{
  // Current contract caps all unsettled jobs at 100. Select the complete active set
  // every tick; known deadlines take priority over legacy unobserved records.
  const ids=(this.db.prepare('SELECT id FROM protected_work_v2 WHERE expires_at>? AND terminal=0 ORDER BY deadline_at IS NULL,deadline_at,checked_at,id LIMIT ?').all(Date.now(),PROTECTED_MAX_OPEN_JOBS) as {id:string}[]).map(r=>r.id);
  for(const id of ids)this.db.prepare('UPDATE protected_work_v2 SET checked_at=? WHERE id=?').run(Date.now(),id);return ids;
 }
 terminal(id:string):void {this.db.prepare('UPDATE protected_work_v2 SET terminal=1 WHERE id=?').run(id);}
 prune():void {
  this.db.prepare('DELETE FROM protected_work WHERE expires_at<=?').run(Date.now());
  this.db.prepare('DELETE FROM protected_candidates_v2 WHERE id IN (SELECT id FROM protected_work_v2 WHERE expires_at<=?)').run(Date.now());
  this.db.prepare('DELETE FROM protected_work_v2 WHERE expires_at<=?').run(Date.now());
 }
}
