import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {PurchaseSessions} from './sessions.js';
import {canonical,sha256,uuid,requireThat} from './common.js';

const target=z.object({kind:z.enum(['task','session']),id:uuid}).strict();
export const notificationSubscribe=z.object({id:uuid,target,refreshNegotiations:z.boolean().default(false)}).strict().refine(v=>v.target.kind==='session'||!v.refreshNegotiations,'Negotiation refresh requires a session').meta({allOf:[{if:{properties:{target:{properties:{kind:{const:'task'}},required:['kind']}},required:['target']},then:{properties:{refreshNegotiations:{const:false}}}}]});
export const notificationId=z.object({id:uuid}).strict();
const revision=z.object({intent:z.number().int().nonnegative().nullable(),task:z.number().int().nonnegative().nullable(),negotiations:z.array(z.object({id:uuid,revision:z.number().int().positive()}).strict()).max(3)}).strict();
type Observation={hash:string;observedRevision:z.infer<typeof revision>;observation:'observed'|'unavailable'};
const event=z.object({id:uuid,subscriptionId:uuid,target,kind:z.enum(['state_changed','resync_required']),observedAt:z.string().datetime(),observedRevision:revision,observation:z.enum(['observed','unavailable']),continuation:z.object({command:z.enum(['get_task','get_purchase_session']),arguments:notificationId,effect:z.literal('read')}).strict(),authorizesPayment:z.literal(false)}).strict();
export const notificationSubscription=z.object({protocol:z.literal('402mob.runtime-notification-subscription.v1'),id:uuid,target,refreshNegotiations:z.boolean(),stopped:z.boolean(),authorityActive:z.boolean(),pending:z.number().int().nonnegative(),resyncPending:z.boolean(),lastObservedAt:z.string().datetime().nullable(),nextObservationAt:z.string().datetime(),lastObservationError:z.enum(['observation_unavailable','authority_inactive']).nullable(),authorizesPayment:z.literal(false)}).strict();
export const notificationReceive=notificationId.extend({limit:z.number().int().min(1).max(20).default(10),timeoutSeconds:z.number().int().min(0).max(10).default(0)}).strict();
export const notificationBatch=z.object({protocol:z.literal('402mob.runtime-notifications.v1'),subscriptionId:uuid,items:z.array(z.object({event,deliveryToken:uuid,attempt:z.number().int().positive(),leaseExpiresAt:z.string().datetime()}).strict()).max(20),timedOut:z.boolean(),stopped:z.boolean(),retryAfterSeconds:z.number().int().min(1).max(60),delivery:z.literal('at_least_once'),authorizesPayment:z.literal(false)}).strict();
export const notificationAck=notificationId.extend({eventId:uuid,deliveryToken:uuid}).strict();
export const notificationAcknowledged=z.object({subscriptionId:uuid,eventId:uuid,acknowledged:z.literal(true),replayed:z.boolean(),authorizesPayment:z.literal(false)}).strict();
export const notificationForgotten=z.object({subscriptionId:uuid,removed:z.boolean(),authorizesPayment:z.literal(false)}).strict();
const config=z.object({target,refreshNegotiations:z.boolean()}).strict();
const waits=new WeakMap<object,Map<string,number>>();
const MAX_PENDING=64,LEASE_MS=30000;

/** An authenticated local host queue. No callback URL, shell command, spending or execution. */
export class RuntimeNotifications {
 constructor(readonly runtime:BuyerRuntime,readonly owner:string){}
 private get store(){return this.runtime.wallet.store;}
 private now(){return this.runtime.wallet.clock();}
 private active(){try{this.runtime.wallet.assertActive(this.owner);return true;}catch{return false;}}
 private owned(id:string){
  uuid.parse(id);this.runtime.wallet.policy(this.owner);
  const row=this.store.db.prepare('SELECT * FROM runtime_notification_subscriptions WHERE id=? AND owner=?').get(id,this.owner);
  requireThat(row,'notification_subscription_not_found');return {id:String(row.id),config:config.parse(JSON.parse(String(row.config))),stopped:Boolean(row.stopped),resync:Boolean(row.resync),observed_at:row.observed_at===null?null:Number(row.observed_at),next_at:Number(row.next_at),error:row.error===null?null:String(row.error),digest:String(row.digest),observation_token:row.observation_token===null?null:String(row.observation_token)};
 }
 private snapshot(t:z.infer<typeof target>):Observation{
  if(t.kind==='session'){
   const s=new PurchaseSessions(this.runtime,this.owner).get({id:t.id});
   const observedRevision={intent:s.intent.revision,task:s.intent.execution?.revision??null,negotiations:s.negotiations.items.map(n=>({id:n.id,revision:n.revision}))};
   return {observedRevision,observation:s.negotiations.status==='unavailable'?'unavailable' as const:'observed' as const,
    hash:sha256(canonical({intentRevision:s.intent.revision,executionStatus:s.intent.execution?.status??null,executionError:s.intent.execution?.error??null,executionRetryAt:s.intent.execution?.retryAt??null,stage:s.intent.stage,outcomes:s.outcomes,remote:s.negotiations.status,error:s.negotiations.error,negotiations:s.negotiations.items.map(n=>({id:n.id,revision:n.revision,state:n.state,blocked:n.communicationBlocked??false}))}))};
  }
  const j=this.runtime.core.get(t.id);requireThat(j&&j.profile===this.runtime.name&&j.owner===this.owner,'job_not_found');
  const v=this.runtime.view(t.id,this.owner),observedRevision={intent:null,task:j.revision,negotiations:[]};
  return {observedRevision,observation:'observed' as const,hash:sha256(canonical({status:j.status,stage:v.stage,payment:v.payment,transaction:v.transaction,resultHash:v.resultHash,receipt:v.receiptRecorded,verdict:v.verdict,error:j.error,retryAt:v.retryAt??null}))};
 }
 private enqueue(id:string,t:z.infer<typeof target>,snapshot:ReturnType<RuntimeNotifications['snapshot']>,kind:'state_changed'|'resync_required'){
  const item=event.parse({id:randomUUID(),subscriptionId:id,target:t,kind,observedAt:new Date(this.now()).toISOString(),observedRevision:snapshot.observedRevision,observation:snapshot.observation,continuation:{command:t.kind==='task'?'get_task':'get_purchase_session',arguments:{id:t.id},effect:'read'},authorizesPayment:false});
  this.store.db.prepare('INSERT INTO runtime_notifications(id,subscription_id,body,available_at) VALUES(?,?,?,?)').run(item.id,id,canonical(item),this.now());
 }
 subscribe(value:unknown){
  const q=notificationSubscribe.parse(value),body=canonical({target:q.target,refreshNegotiations:q.refreshNegotiations});
  const existing=this.store.db.prepare('SELECT owner,config FROM runtime_notification_subscriptions WHERE id=?').get(q.id);
  if(existing){requireThat(existing.owner===this.owner&&existing.config===body,'notification_subscription_conflict');return this.get({id:q.id});}
  const snapshot=this.snapshot(q.target);
  this.runtime.wallet.commitAuthorityChange(()=>{
   this.runtime.wallet.assertActive(this.owner);
   const prior=this.store.db.prepare('SELECT owner,config FROM runtime_notification_subscriptions WHERE id=?').get(q.id);
   if(prior){requireThat(prior.owner===this.owner&&prior.config===body,'notification_subscription_conflict');return;}
   requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM runtime_notification_subscriptions WHERE owner=?').get(this.owner)!.n)<32&&Number(this.store.db.prepare('SELECT COUNT(*) n FROM runtime_notification_subscriptions').get()!.n)<256,'notification_subscription_capacity');
   this.store.db.prepare('INSERT INTO runtime_notification_subscriptions(id,owner,config,digest,next_at,observed_at) VALUES(?,?,?,?,?,?)').run(q.id,this.owner,body,snapshot.hash,this.now(),this.now());
   this.enqueue(q.id,q.target,snapshot,'state_changed');
  });return this.get({id:q.id});
 }
 get(value:unknown){const {id}=notificationId.parse(value),s=this.owned(id);return notificationSubscription.parse({protocol:'402mob.runtime-notification-subscription.v1',id,...s.config,stopped:Boolean(s.stopped),authorityActive:this.active(),pending:Number(this.store.db.prepare('SELECT COUNT(*) n FROM runtime_notifications WHERE subscription_id=? AND acknowledged=0').get(id)!.n),resyncPending:Boolean(s.resync),lastObservedAt:s.observed_at===null?null:new Date(Number(s.observed_at)).toISOString(),nextObservationAt:new Date(Number(s.next_at)).toISOString(),lastObservationError:s.error,authorizesPayment:false});}
 stop(value:unknown){const {id}=notificationId.parse(value);this.store.transaction(()=>{this.owned(id);this.store.db.prepare('UPDATE runtime_notification_subscriptions SET stopped=1,observation_token=NULL WHERE id=?').run(id);});return this.get({id});}
 forget(value:unknown){const {id}=notificationId.parse(value);return this.store.transaction(()=>{
  this.runtime.wallet.policy(this.owner);
  if(!this.store.db.prepare('SELECT id FROM runtime_notification_subscriptions WHERE id=?').get(id))return notificationForgotten.parse({subscriptionId:id,removed:false,authorizesPayment:false});
  const s=this.owned(id);requireThat(s.stopped,'notification_subscription_not_stopped');
  requireThat(!this.store.db.prepare('SELECT id FROM runtime_notifications WHERE subscription_id=? AND acknowledged=0 LIMIT 1').get(id),'notification_queue_not_drained');
  this.store.db.prepare('DELETE FROM runtime_notifications WHERE subscription_id=?').run(id);this.store.db.prepare('DELETE FROM runtime_notification_subscriptions WHERE id=?').run(id);
  return notificationForgotten.parse({subscriptionId:id,removed:true,authorizesPayment:false});
 });}
 /** Runner-owned observation. SQLite lease prevents duplicate concurrent remote refreshes. */
 async observe(id:string,deadline=Date.now()+10000){
  const token=randomUUID(),claimed=this.store.transaction(()=>{
   const s=this.owned(id);if(s.stopped||Number(s.next_at)>this.now())return undefined;
   if(!this.active()){this.store.db.prepare("UPDATE runtime_notification_subscriptions SET next_at=?,error='authority_inactive' WHERE id=?").run(this.now()+30000,id);return undefined;}
   this.store.db.prepare('UPDATE runtime_notification_subscriptions SET next_at=?,observation_token=? WHERE id=?').run(this.now()+30000,token,id);return s.config;
  });if(!claimed)return;
  try {
   if(claimed.refreshNegotiations)await new PurchaseSessions(this.runtime,this.owner).observe({id:claimed.target.id,refreshNegotiations:true},deadline);
   const snapshot=this.snapshot(claimed.target);
   this.retain(id,token,claimed.target,snapshot);
  }catch{
   this.retain(id,token,claimed.target,{hash:sha256(canonical({unavailable:true,target:claimed.target})),observedRevision:{intent:null,task:null,negotiations:[]},observation:'unavailable'});
  }
 }
 private retain(id:string,token:string,t:z.infer<typeof target>,snapshot:ReturnType<RuntimeNotifications['snapshot']>){
  this.store.transaction(()=>{
   const current=this.owned(id);if(current.stopped||current.observation_token!==token||!this.active())return;
   this.store.db.prepare('UPDATE runtime_notification_subscriptions SET observed_at=?,error=?,observation_token=NULL WHERE id=?').run(this.now(),snapshot.observation==='unavailable'?'observation_unavailable':null,id);
   if(current.digest===snapshot.hash&&!current.resync)return;
   if(Number(this.store.db.prepare('SELECT COUNT(*) n FROM runtime_notifications WHERE subscription_id=? AND acknowledged=0').get(id)!.n)>=MAX_PENDING){this.store.db.prepare('UPDATE runtime_notification_subscriptions SET resync=1 WHERE id=?').run(id);return;}
   this.enqueue(id,t,snapshot,current.resync?'resync_required':'state_changed');
   this.store.db.prepare('UPDATE runtime_notification_subscriptions SET digest=?,resync=0 WHERE id=?').run(snapshot.hash,id);
  });
 }

 private claim(id:string,limit:number,authorize?:()=>void){return this.store.transaction(()=>{
  authorize?.();const s=this.owned(id),now=this.now();
  const rows=this.store.db.prepare('SELECT * FROM runtime_notifications WHERE subscription_id=? AND acknowledged=0 AND available_at<=? AND lease_until<=? ORDER BY sequence LIMIT ?').all(id,now,now,limit);
  const items=rows.map(row=>{
   const deliveryToken=randomUUID(),attempt=Number(row.attempts)+1,leaseUntil=now+LEASE_MS,backoff=Math.min(60000,1000*2**Math.min(attempt-1,6));
   this.store.db.prepare('UPDATE runtime_notifications SET delivery_token=?,attempts=?,lease_until=?,available_at=? WHERE id=?').run(deliveryToken,attempt,leaseUntil,leaseUntil+backoff,row.id!);
   const item=event.parse(JSON.parse(String(row.body)));requireThat(item.id===row.id&&item.subscriptionId===id&&canonical(item.target)===canonical(s.config.target),'notification_record_mismatch');
   return {event:item,deliveryToken,attempt,leaseExpiresAt:new Date(leaseUntil).toISOString()};
  });return {items,stopped:Boolean(s.stopped)};
 });}
 async receive(value:unknown,authorize?:()=>void){
  const q=notificationReceive.parse(value);this.owned(q.id);
  let owners=waits.get(this.store);if(!owners){owners=new Map();waits.set(this.store,owners);}const n=owners.get(this.owner)??0;requireThat(n<4,'notification_wait_capacity');owners.set(this.owner,n+1);
  try{
   const deadline=Date.now()+q.timeoutSeconds*1000;let batch=this.claim(q.id,q.limit,authorize);
   while(!batch.items.length&&!batch.stopped&&Date.now()<deadline){await delay(Math.min(250,Math.max(1,deadline-Date.now())));batch=this.claim(q.id,q.limit,authorize);}
   return notificationBatch.parse({protocol:'402mob.runtime-notifications.v1',subscriptionId:q.id,...batch,timedOut:!batch.items.length&&Date.now()>=deadline,retryAfterSeconds:1,delivery:'at_least_once',authorizesPayment:false});
  }finally{const count=(owners.get(this.owner)??1)-1;if(count)owners.set(this.owner,count);else owners.delete(this.owner);}
 }
 acknowledge(value:unknown,authorize?:()=>void){const q=notificationAck.parse(value);return this.store.transaction(()=>{
  authorize?.();this.owned(q.id);const row=this.store.db.prepare('SELECT * FROM runtime_notifications WHERE id=? AND subscription_id=?').get(q.eventId,q.id);requireThat(row,'notification_not_found');
  requireThat(row.delivery_token===q.deliveryToken,'notification_delivery_conflict');
  if(row.acknowledged)return notificationAcknowledged.parse({subscriptionId:q.id,eventId:q.eventId,acknowledged:true,replayed:true,authorizesPayment:false});
  requireThat(Number(row.lease_until)>this.now(),'notification_lease_expired');
  this.store.db.prepare('UPDATE runtime_notifications SET acknowledged=1 WHERE id=?').run(q.eventId);
  this.store.db.prepare('DELETE FROM runtime_notifications WHERE subscription_id=? AND acknowledged=1 AND sequence NOT IN (SELECT sequence FROM runtime_notifications WHERE subscription_id=? AND acknowledged=1 ORDER BY sequence DESC LIMIT 64)').run(q.id,q.id);
  return notificationAcknowledged.parse({subscriptionId:q.id,eventId:q.eventId,acknowledged:true,replayed:false,authorizesPayment:false});
 });}
}
/** At most four subscriptions and one shared ten-second read deadline per runner pass. */
export async function runNotificationPass(runtime:BuyerRuntime){
 const store=runtime.wallet.store,rows=store.db.prepare('SELECT id,owner FROM runtime_notification_subscriptions WHERE stopped=0 AND next_at<=? ORDER BY next_at,id LIMIT 4').all(runtime.wallet.clock()),deadline=Date.now()+10000;
 await Promise.all(rows.map(async r=>{try{await new RuntimeNotifications(runtime,String(r.owner)).observe(String(r.id),deadline);}catch{/* One broken subscription must not stop payment recovery. */}}));
}
