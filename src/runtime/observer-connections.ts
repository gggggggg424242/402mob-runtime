import {AuthorizationFault} from './authorization-remediation.js';
import {createHmac} from 'node:crypto';
import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {canonical,origin,requireThat,sha256,uuid} from './common.js';
import {RuntimeNotifications} from './notifications.js';

const ids=z.array(uuid).max(64).default([]);
export const observerGrant=z.object({id:uuid,name:z.string().min(1).max(80),taskIds:ids,sessionIds:ids,subscriptionIds:ids,accounting:z.boolean().default(false),expiresAt:z.string().datetime().optional()}).strict().refine(q=>q.taskIds.length+q.sessionIds.length+q.subscriptionIds.length>0,'observer_scope_required').meta({anyOf:['taskIds','sessionIds','subscriptionIds'].map(key=>({required:[key],properties:{[key]:{minItems:1}}}))});
const target=z.object({kind:z.enum(['task','session']),id:uuid}).strict();
const scope=z.object({taskIds:z.array(uuid),sessionIds:z.array(uuid),subscriptions:z.array(z.object({id:uuid,target}).strict()),accounting:z.boolean()}).strict();
export const observerStatus=z.object({role:z.literal('observer'),connectionId:uuid,delegationId:uuid,name:z.string(),scope,expiresAt:z.string().datetime().nullable(),authorizesPayment:z.literal(false)}).strict();
type Status=z.infer<typeof observerStatus>;
export const observerCommands=['get_connection_capabilities','get_task','get_task_events','get_purchase_session','get_runtime_notification_subscription','receive_runtime_notifications','acknowledge_runtime_notification','list_purchase_transactions','get_purchase_costs','get_seller_outcomes'] as const;

/** Only the owner process can issue these credentials. There is no grant/revoke HTTP command. */
export class ObserverConnections {
 constructor(readonly runtime:BuyerRuntime){}
 private get wallet(){return this.runtime.wallet;}
 private get store(){return this.wallet.store;}
 private token(id:string){const secret=this.store.require<{privateKey:string}>('wallet').privateKey;return 'mobro_'+createHmac('sha256',secret).update('402mob-observer-v1:'+id).digest('hex');}
 grant(delegationId:string,input:unknown,gatewayInput='http://127.0.0.1:4031'){
  uuid.parse(delegationId);const q=observerGrant.parse(input),gateway=origin(gatewayInput),request=canonical({delegationId,...q,gateway});
  const saved=this.wallet.commitAuthorityChange(()=>{
   const prior=this.store.db.prepare('SELECT * FROM runtime_observer_connections WHERE id=?').get(q.id);
   if(prior){requireThat(prior.request===request,'observer_grant_conflict');return this.active(q.id);}
   this.wallet.assertActive(delegationId);
   requireThat(q.taskIds.length+q.sessionIds.length+q.subscriptionIds.length>0,'observer_scope_required');
   requireThat(!q.expiresAt||Date.parse(q.expiresAt)>this.wallet.clock(),'observer_expired');
   requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM runtime_observer_connections').get()!.n)<1024,'observer_capacity');
   for(const id of q.taskIds){const j=this.runtime.core.get(id);requireThat(j?.owner===delegationId&&j.profile===this.runtime.name,'job_not_found');}
   for(const id of q.sessionIds)requireThat(this.store.db.prepare('SELECT id FROM buyer_intents WHERE id=? AND owner=?').get(id,delegationId),'intent_not_found');
   const subscriptions=q.subscriptionIds.map(id=>({id,target:new RuntimeNotifications(this.runtime,delegationId).get({id}).target}));
   const body=observerStatus.parse({role:'observer',connectionId:q.id,delegationId,name:q.name,scope:{taskIds:[...new Set(q.taskIds)],sessionIds:[...new Set(q.sessionIds)],subscriptions,accounting:q.accounting},expiresAt:q.expiresAt??null,authorizesPayment:false});
   this.store.db.prepare('INSERT INTO runtime_observer_connections(id,token_hash,request,body) VALUES(?,?,?,?)').run(q.id,sha256(this.token(q.id)),request,canonical(body));return body;
  });
  return {id:delegationId,connectionId:q.id,role:'observer' as const,token:this.token(q.id),gateway,scope:saved.scope,expiresAt:saved.expiresAt};
 }
 authenticate(token:string){
  if(!/^mobro_[0-9a-f]{64}$/.test(token))return undefined;
  this.wallet.assertAuthorityIntegrity();
  const row=this.store.db.prepare('SELECT id FROM runtime_observer_connections WHERE token_hash=?').get(sha256(token));
  if(!row)return undefined;return this.active(String(row.id));
 }
 active(id:string):Status{
  const row=this.store.db.prepare('SELECT body,revoked FROM runtime_observer_connections WHERE id=?').get(id);
  requireThat(row&&!row.revoked,'observer_inactive');const s=observerStatus.parse(JSON.parse(String(row.body)));
  requireThat(!s.expiresAt||Date.parse(s.expiresAt)>this.wallet.clock(),'observer_inactive');return s;
 }
 revoke(id:string){uuid.parse(id);return this.wallet.commitAuthorityChange(()=>{
  requireThat(this.store.db.prepare('SELECT id FROM runtime_observer_connections WHERE id=?').get(id),'observer_not_found');
  this.store.db.prepare('UPDATE runtime_observer_connections SET revoked=1 WHERE id=?').run(id);return {connectionId:id,revoked:true};
 });}
 private currentSubscription(s:Status,id:string){
  const pinned=s.scope.subscriptions.find(v=>v.id===id);requireThat(pinned,'observer_scope_denied');
  const row=this.store.db.prepare('SELECT config FROM runtime_notification_subscriptions WHERE id=? AND owner=?').get(id,s.delegationId);
  requireThat(row&&canonical(JSON.parse(String(row.config)).target)===canonical(pinned.target),'observer_scope_denied');return pinned.target;
 }
 private targets(s:Status){
  const tasks=new Set(s.scope.taskIds),sessions=new Set(s.scope.sessionIds);
  for(const sub of s.scope.subscriptions){
   // Removed/rebound subscriptions grant no indirect read authority.
   const row=this.store.db.prepare('SELECT config FROM runtime_notification_subscriptions WHERE id=? AND owner=?').get(sub.id,s.delegationId);
   if(row&&canonical(JSON.parse(String(row.config)).target)===canonical(sub.target))(sub.target.kind==='task'?tasks:sessions).add(sub.target.id);
  }
  for(const id of sessions){const row=this.store.db.prepare('SELECT task_id FROM buyer_intents WHERE id=? AND owner=?').get(id,s.delegationId);if(row?.task_id)tasks.add(String(row.task_id));}
  return {tasks,sessions};
 }
 effectiveScope(id:string){
  const s=this.active(id),targets=this.targets(s);
  const taskIds=[...targets.tasks].filter(task=>{const row=this.runtime.core.get(task);return row?.owner===s.delegationId&&row.profile===this.runtime.name;});
  const sessionIds=[...targets.sessions].filter(session=>Boolean(this.store.db.prepare('SELECT id FROM buyer_intents WHERE id=? AND owner=?').get(session,s.delegationId)));
  const subscriptionIds=s.scope.subscriptions.filter(sub=>{const row=this.store.db.prepare('SELECT config FROM runtime_notification_subscriptions WHERE id=? AND owner=?').get(sub.id,s.delegationId);return row&&canonical(JSON.parse(String(row.config)).target)===canonical(sub.target);}).map(sub=>sub.id);
  return {taskIds,sessionIds,subscriptionIds};
 }
 allowedTasks(id:string){return this.targets(this.active(id)).tasks;}
 authorize(id:string,name:string,input:unknown){
  const s=this.active(id),q=input as {id?:unknown};
  if(name==='get_connection_capabilities')return;
  if(!(observerCommands as readonly string[]).includes(name))throw new AuthorizationFault('observer_scope_denied','buyer_connection_required');
  if(['list_purchase_transactions','get_purchase_costs','get_seller_outcomes'].includes(name)){if(!s.scope.accounting)throw new AuthorizationFault('observer_scope_denied','accounting_not_granted');return;}
  requireThat(typeof q?.id==='string','observer_scope_denied');
  if(['get_runtime_notification_subscription','receive_runtime_notifications','acknowledge_runtime_notification'].includes(name)){this.currentSubscription(s,q.id);return;}
  const targets=this.targets(s);requireThat((name==='get_purchase_session'?targets.sessions:targets.tasks).has(q.id),'observer_scope_denied');
 }
}
