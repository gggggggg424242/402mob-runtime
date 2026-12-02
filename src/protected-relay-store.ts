import type {DatabaseSync} from 'node:sqlite';
import {decodeFunctionData} from 'viem';
import {protectedWorkAbi} from './protected-work-abi.js';
import {canonical,seal,sha256,unseal} from './crypto.js';
import {HttpError} from './errors.js';
import type {UnsignedProtectedTransaction} from './protected-work-chain.js';
export type RelayLane='normal'|'urgent';
export interface RelayPayload {request:UnsignedProtectedTransaction;raw?:`0x${string}`;hash?:`0x${string}`;sender?:string;nonce?:number}
export interface RelayItem {id:string;job_id:string;state:string;lane:RelayLane;deadline_at:number|null;payload:RelayPayload}
const lockId=(lane:RelayLane)=>lane==='normal'?1:2;
export class ProtectedRelayStore {
 constructor(private db:DatabaseSync,private key:Buffer){
  db.exec(`CREATE TABLE IF NOT EXISTS protected_relay (id TEXT PRIMARY KEY,job_id TEXT NOT NULL,state TEXT NOT NULL,payload BLOB NOT NULL,created_at INTEGER NOT NULL,signed_at INTEGER,updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS protected_relay_lock (id INTEGER PRIMARY KEY,owner TEXT NOT NULL,until_at INTEGER NOT NULL);`);
  db.exec('BEGIN IMMEDIATE');try{
  const columns=new Set((db.prepare('PRAGMA table_info(protected_relay)').all() as {name:string}[]).map(r=>r.name));
  for(const [name,type] of [['intent_key','TEXT'],['lane',"TEXT NOT NULL DEFAULT 'normal'"],['deadline_at','INTEGER'],['reserved_wei',"TEXT NOT NULL DEFAULT '0'"]])if(!columns.has(name!))db.exec(`ALTER TABLE protected_relay ADD COLUMN ${name} ${type}`);
  // Preserve signed bytes/nonces. Fold only redundant unsigned legacy intents.
  const rows=db.prepare("SELECT id,payload,state FROM protected_relay WHERE state IN ('queued','signed') ORDER BY CASE state WHEN 'signed' THEN 0 ELSE 1 END,created_at,id").all() as {id:string;payload:Uint8Array;state:string}[];
  const seen=new Set<string>();
  for(const row of rows){const p=JSON.parse(unseal(row.payload,key,'protected-relay:'+row.id).toString('utf8')) as RelayPayload;
   let intent:string;try{intent=this.intent(p.request);}catch{intent='legacy:'+row.id;}
   db.prepare('UPDATE protected_relay SET intent_key=? WHERE id=?').run(intent,row.id);
   if(seen.has(intent)&&row.state==='queued')db.prepare("UPDATE protected_relay SET state='canceled',updated_at=? WHERE id=? AND state='queued'").run(Date.now(),row.id);
   seen.add(intent);
  }
  db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 private intent(request:UnsignedProtectedTransaction):string {
  const {functionName,args}=decodeFunctionData({abi:protectedWorkAbi,data:request.data});
  const phase=functionName==='submit'?String(args[1]):functionName==='resolveAppeal'?String(args[1]):'';
  return [request.chainId,request.to.toLowerCase(),args?.[0],functionName,phase].join(':');
 }
 enqueue(job:string,request:UnsignedProtectedTransaction,deadline?:number):string {
  const id=sha256(canonical(request)),intent=this.intent(request);
  const fn=decodeFunctionData({abi:protectedWorkAbi,data:request.data}).functionName,lane=['challenge','resolveAppeal'].includes(fn)?'urgent':'normal';
  if(deadline!==undefined&&(!Number.isSafeInteger(deadline)||deadline<=0))throw new Error('Invalid relay deadline');
  this.db.exec('BEGIN IMMEDIATE');try{
   const existing=this.db.prepare('SELECT id,state FROM protected_relay WHERE id=?').get(id) as {id:string;state:string}|undefined;
   if(existing){if(!['queued','signed'].includes(existing.state))throw new HttpError(409,'relay_intent_conflict','This relay intent already finished; inspect the chain and submit directly if needed.');this.db.exec('COMMIT');return id;}
   if(this.db.prepare("SELECT id FROM protected_relay WHERE intent_key=? AND state IN ('queued','signed')").get(intent))throw new HttpError(409,'relay_intent_conflict','A different transaction for this job/action is already pending; submit directly if necessary.');
   if(Number((this.db.prepare("SELECT count(*) n FROM protected_relay WHERE state IN ('queued','signed')").get() as {n:number}).n)>=1000)throw new HttpError(503,'relay_capacity','Relay queue is full; submit the unsigned transaction from your own wallet.');
   this.db.prepare('INSERT INTO protected_relay(id,job_id,state,payload,created_at,signed_at,updated_at,lane,deadline_at,intent_key) VALUES(?,?,?,?,?,NULL,?,?,?,?)').run(id,job,'queued',seal(Buffer.from(JSON.stringify({request})),this.key,'protected-relay:'+id),Date.now(),Date.now(),lane,deadline??null,intent);
   this.db.exec('COMMIT');return id;
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 cancelExpired(owner:string,lane:RelayLane,chainTime:number):void {
  this.db.exec('BEGIN IMMEDIATE');try{
   if(!this.renew(owner,lane))throw new Error('Relay lease lost');
   // The entire queue is capped at 1000; never cancel or modify signed rows.
   this.db.prepare("UPDATE protected_relay SET state='canceled',updated_at=? WHERE lane=? AND state='queued' AND deadline_at<=?").run(Date.now(),lane,chainTime);
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 claim(owner:string,lane:RelayLane='normal'):boolean {return Boolean(this.db.prepare('INSERT INTO protected_relay_lock VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,until_at=excluded.until_at WHERE until_at<=?').run(lockId(lane),owner,Date.now()+120000,Date.now()).changes);}
 renew(owner:string,lane:RelayLane='normal'):boolean {return Boolean(this.db.prepare('UPDATE protected_relay_lock SET until_at=? WHERE id=? AND owner=? AND until_at>?').run(Date.now()+120000,lockId(lane),owner,Date.now()).changes);}
 release(owner:string,lane:RelayLane='normal'):void {this.db.prepare('DELETE FROM protected_relay_lock WHERE id=? AND owner=?').run(lockId(lane),owner);}
 next(lane:RelayLane='normal'):RelayItem|null {
  const row=this.db.prepare("SELECT * FROM protected_relay WHERE lane=? AND state IN ('queued','signed') ORDER BY CASE state WHEN 'signed' THEN 0 ELSE 1 END,COALESCE(deadline_at,9007199254740991),created_at,id LIMIT 1").get(lane) as Omit<RelayItem,'payload'>&{payload:Uint8Array}|undefined;
  return row?{...row,payload:JSON.parse(unseal(row.payload,this.key,'protected-relay:'+row.id).toString('utf8'))}:null;
 }
 persistSigned(owner:string,id:string,payload:RelayPayload,lane:RelayLane='normal',dailyLimit=25,reservedWei=0n,budget?:bigint):void {
  this.db.exec('BEGIN IMMEDIATE');try{
   if(!this.renew(owner,lane))throw new Error('Relay lease lost');
   if(this.dailySigned()>=dailyLimit||reservedWei<0n||(budget!==undefined&&this.dailyReserved()+reservedWei>budget))throw new Error('Relay daily budget reached');
   const result=this.db.prepare("UPDATE protected_relay SET payload=?,state='signed',signed_at=?,updated_at=?,reserved_wei=? WHERE id=? AND lane=? AND state='queued'").run(seal(Buffer.from(JSON.stringify(payload)),this.key,'protected-relay:'+id),Date.now(),Date.now(),reservedWei.toString(),id,lane);
   if(!result.changes)throw new Error('Relay item changed');this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 finish(owner:string,id:string,state:'confirmed'|'reverted'|'canceled',lane:RelayLane='normal'):void {
  this.db.exec('BEGIN IMMEDIATE');try{if(!this.renew(owner,lane))throw new Error('Relay lease lost');this.db.prepare('UPDATE protected_relay SET state=?,updated_at=? WHERE id=? AND lane=?').run(state,Date.now(),id,lane);this.db.exec('COMMIT');}catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 dailySigned():number {const day=Math.floor(Date.now()/86400000)*86400000;return Number((this.db.prepare('SELECT count(*) n FROM protected_relay WHERE signed_at>=?').get(day) as {n:number}).n);}
 dailyReserved():bigint {return (this.db.prepare('SELECT reserved_wei FROM protected_relay WHERE signed_at>=?').all(Math.floor(Date.now()/86400000)*86400000) as {reserved_wei:string}[]).reduce((sum,r)=>sum+BigInt(r.reserved_wei),0n);}
 prune():void {this.db.prepare("DELETE FROM protected_relay WHERE state IN ('confirmed','reverted','canceled') AND updated_at<?").run(Date.now()-30*86400000);}
}
