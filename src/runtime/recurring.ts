import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {artifactTask} from './artifact.js';
import {inspectedResource,resourceTerms} from './catalog.js';
import {checkTask} from './readiness.js';
import {amount,canonical,date,digest,faultCode,requireThat,toAtomic,uuid} from './common.js';

export const recurringInput=z.object({id:uuid,authorizeRecurring:z.literal(true),merchantId:uuid,offerId:uuid,seriesId:uuid.optional().describe('Explicit authority to follow newer versions in this series. Omit to pin only the original offer.'),initialTermsHash:digest,maxPriceUSDC:amount,maxTotalUSDC:amount.optional(),startAt:date,expiresAt:date,intervalSeconds:z.number().int().min(3600).max(31536000),maxOccurrences:z.number().int().min(1).max(100)}).strict();
export const recurringId=z.object({id:uuid}).strict();
export const recurringControl=recurringId.extend({requestId:uuid,expectedRevision:z.number().int().nonnegative(),action:z.enum(['pause','resume','cancel'])}).strict();
const occurrence=z.object({slot:z.number().int().nonnegative(),taskId:uuid,dueAt:date,deadline:date,termsHash:digest,version:z.string(),commitment:digest,status:z.enum(['admitted','active','complete','rejected','needs_attention','expired']),expiredAt:date.nullable(),payment:z.string(),resultHash:digest.nullable(),receiptRecorded:z.boolean()}).strict();
export const recurringView=z.object({protocol:z.literal('402mob.recurring-purchase.v1'),id:uuid,revision:z.number().int().nonnegative(),state:z.enum(['active','paused','cancelled']),agreement:recurringInput,occurrences:z.array(occurrence).max(100),nextCheckAt:date,lastBlocker:z.string().nullable(),allowanceCommittedAtomic:z.string(),automaticExecution:z.literal(true),executionMode:z.literal('local_runner_required'),freshness:z.literal('changed_version_and_commitment_not_semantic_freshness')}).strict();
export const recurringList=z.object({items:z.array(recurringView.omit({occurrences:true}).extend({occurrenceCount:z.number().int().min(0).max(100)})).max(100)}).strict();
const storedOccurrence=z.object({slot:z.number().int().nonnegative(),task:artifactTask,dueAt:date,deadline:date,resource:inspectedResource}).strict();
function stableTerms(t:z.infer<typeof resourceTerms>,series:boolean){const {version,artifact,amountAtomic,offerTermsHash,offerId,...fixed}=t;return series?fixed:{...fixed,offerId};}
function newerVersion(next:string,prior:string){const a=next.split('.').map(BigInt),b=prior.split('.').map(BigInt);for(let i=0;i<3;i++){if(a[i]!==b[i])return a[i]!>b[i]!;}return false;}
export class RecurringPurchases{
 constructor(readonly runtime:BuyerRuntime,readonly owner:string){}
 private get store(){return this.runtime.wallet.store;}
 private row(id:string){this.runtime.wallet.policy(this.owner);const row=this.store.db.prepare('SELECT * FROM recurring_purchases WHERE id=? AND owner=?').get(id,this.owner);requireThat(row,'recurring_not_found');return row;}
 private occurrences(id:string){return this.store.db.prepare('SELECT body FROM recurring_occurrences WHERE agreement_id=? ORDER BY slot').all(id).map(r=>storedOccurrence.parse(JSON.parse(String(r.body))));}
 get(value:unknown){const {id}=recurringId.parse(value);return this.store.snapshot(()=>{
  const row=this.row(id),agreement=recurringInput.parse(JSON.parse(String(row.config))),saved=this.occurrences(id);
  return recurringView.parse({protocol:'402mob.recurring-purchase.v1',id,revision:Number(row.revision),state:row.state,agreement,occurrences:saved.map(o=>{
   const job=this.runtime.core.get(o.task.id);requireThat(!job||job.owner===this.owner,'recurring_owner_mismatch');const v=job?this.runtime.view(o.task.id,this.owner):null;
   const expired=this.store.db.prepare('SELECT expired_at FROM recurring_occurrence_expirations WHERE task_id=?').get(o.task.id);
   return {slot:o.slot,taskId:o.task.id,dueAt:o.dueAt,deadline:o.deadline,termsHash:o.task.termsHash,version:o.resource.terms.version,commitment:o.resource.terms.artifact.commitment,status:job?.status??(expired?'expired':'admitted'),expiredAt:expired?new Date(Number(expired.expired_at)).toISOString():null,payment:v?.payment??'not_authorized',resultHash:v?.resultHash??null,receiptRecorded:v?.receiptRecorded??false};
  }),nextCheckAt:new Date(Number(row.next_check)).toISOString(),lastBlocker:row.last_blocker??null,allowanceCommittedAtomic:String(BigInt(saved.length)*toAtomic(agreement.maxPriceUSDC)),automaticExecution:true,executionMode:'local_runner_required',freshness:'changed_version_and_commitment_not_semantic_freshness'});
 });}
 list(){this.runtime.wallet.policy(this.owner);return {items:this.store.db.prepare('SELECT id FROM recurring_purchases WHERE owner=? ORDER BY id').all(this.owner).map(r=>{const {occurrences,...summary}=this.get({id:String(r.id)});return {...summary,occurrenceCount:occurrences.length};})};}
 async authorize(value:unknown){
  const q=recurringInput.parse(value),old=this.store.db.prepare('SELECT owner,config FROM recurring_purchases WHERE id=?').get(q.id);
  if(old){requireThat(old.owner===this.owner&&old.config===canonical(q),'recurring_id_conflict');return this.get({id:q.id});}
  this.runtime.wallet.assertActive(this.owner);const now=this.runtime.wallet.clock();
  requireThat(Date.parse(q.startAt)>=now-60000&&Date.parse(q.expiresAt)>Math.max(now,Date.parse(q.startAt))&&Date.parse(q.expiresAt)-now<=366*86400000,'recurring_schedule_invalid');
  requireThat(!q.maxTotalUSDC||toAtomic(q.maxTotalUSDC)>=toAtomic(q.maxPriceUSDC),'recurring_budget_invalid');
  const resource=await (q.seriesId?this.runtime.catalog.latestInSeries(q.merchantId,q.offerId,q.seriesId):this.runtime.catalog.inspect(q.merchantId,q.offerId));requireThat(resource.termsHash===q.initialTermsHash,'recurring_initial_terms_changed');
  requireThat(resource.terms.merchantId===q.merchantId&&resource.terms.offerId===q.offerId,'recurring_resource_mismatch');
  requireThat(BigInt(resource.terms.amountAtomic)<=toAtomic(q.maxPriceUSDC),'recurring_price_exceeded');
  const p=this.runtime.wallet.assertActive(this.owner);
  requireThat((!p.merchantId||p.merchantId===q.merchantId)&&(!p.capability||p.capability==='prepared-artifact-v1')&&(!p.payee||p.payee.toLowerCase()===resource.terms.payee.toLowerCase()),'recurring_outside_delegation');
  this.runtime.wallet.commitAuthorityChange(()=>{
   const existing=this.store.db.prepare('SELECT owner,config FROM recurring_purchases WHERE id=?').get(q.id);
   if(existing){requireThat(existing.owner===this.owner&&existing.config===canonical(q),'recurring_id_conflict');return;}
   requireThat(Date.parse(q.expiresAt)>this.runtime.wallet.clock(),'recurring_expired');
   requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM recurring_purchases').get()?.n)<100,'recurring_capacity');
   this.store.db.prepare('INSERT INTO recurring_purchases(id,owner,config,baseline,state,revision,next_check) VALUES(?,?,?,?,?,0,0)').run(q.id,this.owner,canonical(q),canonical(resource),'active');
  });return this.get({id:q.id});
 }
 control(value:unknown){const q=recurringControl.parse(value);this.row(q.id);
  this.runtime.wallet.commitAuthorityChange(()=>{
   const replay=this.store.db.prepare('SELECT body FROM recurring_controls WHERE owner=? AND request_id=?').get(this.owner,q.requestId);if(replay){requireThat(replay.body===canonical(q),'recurring_control_conflict');return;}
   const row=this.row(q.id);requireThat(Number(row.revision)===q.expectedRevision,'recurring_revision_conflict');
   requireThat(row.state!=='cancelled','recurring_cancelled');
   if(q.action==='resume'){requireThat(!this.hasExpiredOccurrence(q.id),'recurring_occurrence_expired');this.runtime.wallet.assertActive(this.owner);requireThat(Date.parse(recurringInput.parse(JSON.parse(String(row.config))).expiresAt)>this.runtime.wallet.clock(),'recurring_expired');}
   // Reserve safety transitions even when ordinary control history is full.
   // At capacity, only active -> paused and non-cancelled -> cancelled can add records.
   const full=Number(this.store.db.prepare('SELECT COUNT(*) n FROM recurring_controls WHERE agreement_id=?').get(q.id)?.n)>=1000;
   requireThat(!full||q.action==='cancel'||q.action==='pause'&&row.state==='active','recurring_control_limit');
   this.store.db.prepare('UPDATE recurring_purchases SET state=?,revision=revision+1,next_check=0 WHERE id=?').run(q.action==='resume'?'active':q.action==='pause'?'paused':'cancelled',q.id);
   this.store.db.prepare('INSERT INTO recurring_controls VALUES(?,?,?,?)').run(q.id,this.owner,q.requestId,canonical(q));
  });return this.get({id:q.id});
 }
 private hasExpiredOccurrence(id:string){return Boolean(this.store.db.prepare('SELECT 1 FROM recurring_occurrences o JOIN recurring_occurrence_expirations e ON e.task_id=o.task_id WHERE o.agreement_id=?').get(id));}
 async run(value:unknown){const {id}=recurringId.parse(value),row=this.row(id);if(this.hasExpiredOccurrence(id))return this.get({id});if(row.state!=='active'&&!this.occurrences(id).some(o=>!this.runtime.core.get(o.task.id)))return this.get({id});
  // Claim a bounded inspection slot across processes; admission below also checks revision/slot.
  const now=this.runtime.wallet.clock();if(!this.store.db.prepare("UPDATE recurring_purchases SET next_check=? WHERE id=? AND owner=? AND next_check<=?").run(now+60000,id,this.owner,now).changes)return this.get({id});
  try{await this.advance(id);}catch(e){this.store.db.prepare('UPDATE recurring_purchases SET last_blocker=? WHERE id=? AND owner=?').run(faultCode(e),id,this.owner);}
  return this.get({id});
 }
 private async advance(id:string){
  const row=this.row(id),q=recurringInput.parse(JSON.parse(String(row.config))),saved=this.occurrences(id),now=this.runtime.wallet.clock();
  // Expiry of an uncreated task reduces authority and is recorded even after revocation.
  const pending=saved.at(-1);
  if(pending&&!this.runtime.core.get(pending.task.id)&&now>=Date.parse(pending.deadline)){
   this.runtime.wallet.commitAuthorityChange(()=>{
    if(this.runtime.core.get(pending.task.id))return;
    requireThat(!this.runtime.wallet.reservation(pending.task.id),'recurring_orphan_payment');
    const inserted=this.store.db.prepare('INSERT OR IGNORE INTO recurring_occurrence_expirations VALUES(?,?)').run(pending.task.id,now);
    if(inserted.changes)this.store.db.prepare("UPDATE recurring_purchases SET last_blocker='recurring_admitted_task_expired',revision=revision+1 WHERE id=?").run(id);
   });return;
  }
  this.runtime.wallet.assertActive(this.owner);
  // An admitted task is a retained authorization. Never replace it after response loss.
  const previous=saved.at(-1);
  if(previous){
   const job=this.runtime.core.get(previous.task.id);
   if(!job){requireThat(now<Date.parse(previous.deadline),'recurring_admitted_task_expired');this.runtime.create(this.owner,previous.task);this.store.db.prepare('UPDATE recurring_purchases SET last_blocker=NULL WHERE id=?').run(id);return;}
   const v=this.runtime.view(previous.task.id,this.owner);
   requireThat(v.status==='complete'&&v.verdict==='accepted'&&v.receiptRecorded&&v.payment==='settled','recurring_previous_unresolved');
  }
  if(row.state!=='active')return;
  requireThat(now>=Date.parse(q.startAt),'recurring_not_due');requireThat(now<Date.parse(q.expiresAt),'recurring_expired');
  requireThat(saved.length<q.maxOccurrences,'recurring_occurrence_limit');
  requireThat(!q.maxTotalUSDC||BigInt(saved.length+1)*toAtomic(q.maxPriceUSDC)<=toAtomic(q.maxTotalUSDC),'recurring_budget_exhausted');
  const slot=Math.floor((now-Date.parse(q.startAt))/(q.intervalSeconds*1000));requireThat(!saved.some(o=>o.slot>=slot),'recurring_not_due');
  const resource=await (q.seriesId?this.runtime.catalog.latestInSeries(q.merchantId,q.offerId,q.seriesId):this.runtime.catalog.inspect(q.merchantId,q.offerId)),baseline=inspectedResource.parse(JSON.parse(String(row.baseline)));
  requireThat(canonical(stableTerms(resource.terms,Boolean(q.seriesId)))===canonical(stableTerms(baseline.terms,Boolean(q.seriesId))),'recurring_fixed_terms_changed');
  requireThat(!saved.some(o=>o.resource.terms.version===resource.terms.version||o.resource.terms.artifact.commitment===resource.terms.artifact.commitment),'recurring_artifact_unchanged');
  if(q.seriesId&&previous)requireThat(newerVersion(resource.terms.version,previous.resource.terms.version),'recurring_version_not_newer');
  requireThat(BigInt(resource.terms.amountAtomic)<=toAtomic(q.maxPriceUSDC),'recurring_price_exceeded');
  const task=artifactTask.parse({kind:'prepared_artifact',id:randomUUID(),merchantId:q.merchantId,offerId:resource.terms.offerId,termsHash:resource.termsHash,maxPriceUSDC:q.maxPriceUSDC});
  const readiness=await checkTask(this.runtime,this.owner,task);requireThat(readiness.status==='ready','recurring_readiness_blocked');
  const admitted=storedOccurrence.parse({slot,task,resource,dueAt:new Date(Date.parse(q.startAt)+slot*q.intervalSeconds*1000).toISOString(),deadline:new Date(Math.min(Date.parse(q.expiresAt),this.runtime.wallet.clock()+86400000)).toISOString()});
  this.runtime.wallet.commitAuthorityChange(()=>{
   const current=this.row(id);requireThat(current.state==='active'&&current.revision===row.revision,'recurring_revision_conflict');
   const at=this.runtime.wallet.clock();requireThat(at<Date.parse(q.expiresAt)&&Math.floor((at-Date.parse(q.startAt))/(q.intervalSeconds*1000))===slot,'recurring_window_changed');
   requireThat(this.occurrences(id).length===saved.length,'recurring_occurrence_conflict');
   this.runtime.wallet.assertActive(this.owner);
   this.store.db.prepare('INSERT INTO recurring_occurrences VALUES(?,?,?,?,?)').run(id,this.owner,slot,task.id,canonical(admitted));
   this.store.db.prepare('UPDATE recurring_purchases SET revision=revision+1,last_blocker=NULL WHERE id=?').run(id);
  });
  this.runtime.create(this.owner,task);
 }
}
/** Owner runners call this before driving existing tasks. One due agreement per pass avoids starvation. */
export async function runRecurringDue(runtime:BuyerRuntime){
 const row=runtime.wallet.store.db.prepare("SELECT id,owner FROM recurring_purchases WHERE NOT EXISTS(SELECT 1 FROM recurring_occurrences o JOIN recurring_occurrence_expirations e ON e.task_id=o.task_id WHERE o.agreement_id=recurring_purchases.id) AND (state='active' OR EXISTS(SELECT 1 FROM recurring_occurrences o LEFT JOIN jobs j ON j.id=o.task_id WHERE o.agreement_id=recurring_purchases.id AND j.id IS NULL)) AND next_check<=? ORDER BY next_check,id LIMIT 1").get(runtime.wallet.clock());
 if(row)try{await new RecurringPurchases(runtime,String(row.owner)).run({id:String(row.id)});}
 catch(e){runtime.wallet.store.db.prepare('UPDATE recurring_purchases SET next_check=?,last_blocker=? WHERE id=?').run(runtime.wallet.clock()+60000,faultCode(e),String(row.id));}
}
