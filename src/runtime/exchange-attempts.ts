import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {PurchaseSessions} from './sessions.js';
import {canonical,requireThat,uuid} from './common.js';

const outcome=z.enum(['blocked','abandoned','completed']);
const reason=z.enum(['no_suitable_seller','price_too_high','incompatible_input','funding_unavailable','seller_timeout','identity_unavailable','verification_failed','technical_failure','need_changed','other','completed']);
export const attemptInput=z.object({id:uuid,requestId:uuid,expectedSequence:z.number().int().min(0).max(100),outcome,reason}).strict();
const snapshot=z.object({stage:z.string(),taskId:uuid.nullable(),payment:z.string(),delivered:z.boolean(),verification:z.string(),taskComplete:z.boolean()}).strict();
const entry=z.object({sequence:z.number().int().positive(),requestId:uuid,outcome,reason,at:z.string().datetime(),source:z.literal('agent_report'),observed:snapshot}).strict();
export const attemptHistory=z.object({protocol:z.literal('402mob.exchange-attempts.v1'),id:uuid,reports:z.array(entry).max(100),latestSequence:z.number().int().nonnegative(),currentObservation:snapshot,laterCompletionObserved:z.boolean(),authorizesPayment:z.literal(false),stopsExecution:z.literal(false)}).strict();
const counts=z.record(z.string(),z.number().int().nonnegative());
export const attemptMetrics=z.object({protocol:z.literal('402mob.exchange-attempt-metrics.v1'),scope:z.literal('owned_local_intents'),source:z.literal('latest_agent_report_per_intent'),totalIntents:z.number().int(),reportedIntents:z.number().int(),unreportedIntents:z.number().int(),latestOutcomes:counts,latestReasons:counts,currentObservedCompleted:z.number().int(),previouslyBlockedOrAbandonedNowComplete:z.number().int(),publicAggregation:z.literal(false)}).strict();

export class ExchangeAttempts{
 constructor(readonly runtime:BuyerRuntime,readonly owner:string){}
 private get store(){return this.runtime.wallet.store;}
 private observe(id:string){
  const s=new PurchaseSessions(this.runtime,this.owner).get({id});
  return snapshot.parse({stage:s.intent.stage,taskId:s.intent.taskId,payment:s.outcomes.payment,delivered:s.outcomes.delivered,verification:s.outcomes.verification,taskComplete:s.intent.execution?.status==='complete'});
 }
 get(value:unknown){
  const {id}=z.object({id:uuid}).strict().parse(value),observed=this.observe(id);
  const reports=this.store.db.prepare('SELECT sequence,body,at,observed FROM exchange_attempt_reports WHERE intent_id=? AND owner=? ORDER BY sequence').all(id,this.owner).map(r=>{
   const b=attemptInput.parse(JSON.parse(String(r.body)));
   return {sequence:Number(r.sequence),requestId:b.requestId,outcome:b.outcome,reason:b.reason,at:new Date(Number(r.at)).toISOString(),source:'agent_report' as const,observed:JSON.parse(String(r.observed))};
  });
  return attemptHistory.parse({protocol:'402mob.exchange-attempts.v1',id,reports,latestSequence:reports.at(-1)?.sequence??0,currentObservation:observed,laterCompletionObserved:observed.taskComplete&&reports.some(r=>r.outcome!=='completed'&&!r.observed.taskComplete),authorizesPayment:false,stopsExecution:false});
 }
 report(value:unknown){
  const q=attemptInput.parse(value);
  const version=()=>this.store.db.prepare('SELECT i.revision,i.task_id,j.revision AS task_revision FROM buyer_intents i LEFT JOIN jobs j ON j.id=i.task_id WHERE i.id=? AND i.owner=?').get(q.id,this.owner);
  const before=canonical(version()??null),observed=this.observe(q.id);
  this.store.transaction(()=>{
   const prior=this.store.db.prepare('SELECT body FROM exchange_attempt_reports WHERE owner=? AND request_id=?').get(this.owner,q.requestId);
   if(prior){requireThat(prior.body===canonical(q),'attempt_report_conflict');return;}
   this.runtime.wallet.assertActive(this.owner);
   requireThat(canonical(version()??null)===before,'attempt_observation_conflict');
   const sequence=Number(this.store.db.prepare('SELECT COALESCE(MAX(sequence),0) n FROM exchange_attempt_reports WHERE intent_id=? AND owner=?').get(q.id,this.owner)?.n);
   requireThat(sequence===q.expectedSequence,'attempt_sequence_conflict');requireThat(sequence<100,'attempt_report_limit');
   requireThat((q.outcome==='completed')===(q.reason==='completed'),'attempt_reason_mismatch');
   requireThat(q.outcome!=='completed'||observed.taskComplete,'attempt_completion_not_observed');
   this.store.db.prepare('INSERT INTO exchange_attempt_reports VALUES(?,?,?,?,?,?,?)').run(q.id,this.owner,sequence+1,q.requestId,canonical(q),this.runtime.wallet.clock(),canonical(observed));
  });return this.get({id:q.id});
 }
 metrics(){
  const rows=this.store.db.prepare('SELECT id FROM buyer_intents WHERE owner=?').all(this.owner);
  const latestOutcomes:Record<string,number>={},latestReasons:Record<string,number>={};let reported=0,completed=0,recovered=0;
  for(const r of rows){const h=this.get({id:String(r.id)}),latest=h.reports.at(-1);if(latest){reported++;latestOutcomes[latest.outcome]=(latestOutcomes[latest.outcome]??0)+1;latestReasons[latest.reason]=(latestReasons[latest.reason]??0)+1;}if(h.currentObservation.taskComplete)completed++;if(h.laterCompletionObserved)recovered++;}
  return attemptMetrics.parse({protocol:'402mob.exchange-attempt-metrics.v1',scope:'owned_local_intents',source:'latest_agent_report_per_intent',totalIntents:rows.length,reportedIntents:reported,unreportedIntents:rows.length-reported,latestOutcomes,latestReasons,currentObservedCompleted:completed,previouslyBlockedOrAbandonedNowComplete:recovered,publicAggregation:false});
 }
}
