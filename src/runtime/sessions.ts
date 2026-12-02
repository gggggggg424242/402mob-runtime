import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { BuyerIntents, intentView } from './intents.js';
import type { BuyerRuntime } from './buyer.js';
import { negotiationView } from '../negotiations.js';
import { negotiationClient } from './negotiation-identity.js';
import { canonical, sha256, uuid, digest, requireThat, faultCode } from './common.js';
import { publicCode } from './actions.js';

export const sessionId = z.object({ id: uuid }).strict();
export const usefulnessInput = sessionId.extend({ requestId: uuid, taskId: uuid, resultHash: digest, usefulness: z.enum(['useful','not_useful','uncertain']), note: z.string().max(1000).default('') }).strict();
const feedback = usefulnessInput.omit({id:true}).extend({reportedAt:z.string().datetime(),source:z.literal('buyer_report')}).strict();
const negotiations = z.object({status:z.enum(['not_requested','observed','unavailable']),items:z.array(negotiationView).max(3),observedAt:z.string().datetime().nullable(),error:z.string().nullable()}).strict();
const outcomes = z.object({payment:z.enum(['not_authorized','reserved','signed','settled','confirmed','not_observed']),delivered:z.boolean(),verification:z.enum(['accepted','disputed','not_observed']),receiptRecorded:z.boolean().nullable(),usefulness:z.enum(['useful','not_useful','uncertain','not_reported']),source:z.literal('local_task_and_buyer_report')}).strict();
const sessionIntent = intentView.omit({input:true,lookup:true,selection:true,task:true,dispatch:true,proposal:true}).extend({
  need:z.string(), taskId:uuid.nullable(),
  candidates:z.array(z.object({kind:z.enum(['prepared','fresh']),merchantId:uuid,offerId:uuid.nullable(),capability:z.string().nullable(),title:z.string()}).strict()).max(100),
  selected:z.object({merchantId:uuid,offerId:uuid.nullable(),termsHash:digest,negotiationId:uuid.nullable(),acceptedRevision:z.number().int().positive().nullable()}).strict().nullable(),
  inquiryIds:z.array(uuid).max(3),
}).strict();
export const purchaseSession = z.object({protocol:z.literal('402mob.purchase-session.v1'),id:uuid,intent:sessionIntent,negotiations,feedback:feedback.nullable(),outcomes,authorizesPayment:z.literal(false)}).strict();
export const observeSessionInput = sessionId.extend({refreshNegotiations:z.boolean().default(false)}).strict();
export const waitSessionInput = observeSessionInput.extend({after:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),limit:z.number().int().min(1).max(100).default(20),timeoutSeconds:z.number().int().min(0).max(10).default(0)}).strict();
const event = z.object({sequence:z.number().int().positive(),at:z.string().datetime(),stage:intentView.shape.stage,intentRevision:z.number().int().nonnegative(),taskRevision:z.number().int().nonnegative().nullable(),negotiationStatus:negotiations.shape.status,negotiationError:z.string().nullable(),negotiationRevisions:z.array(z.object({id:uuid,revision:z.number().int().positive(),state:negotiationView.shape.state,communicationBlocked:z.boolean().optional()}).strict()).max(3),outcomes}).strict();
export const sessionEvents = z.object({protocol:z.literal('402mob.purchase-session-events.v1'),id:uuid,items:z.array(event).max(100),nextCursor:z.number().int().nonnegative(),hasMore:z.boolean(),refreshSnapshot:z.boolean(),timedOut:z.boolean(),session:purchaseSession,semantics:z.literal('durable_observations_not_every_remote_transition'),authorizesPayment:z.literal(false)}).strict();
const waiting = new WeakMap<object, Map<string, number>>();
const emptyNegotiations = () => negotiations.parse({status:'not_requested',items:[],observedAt:null,error:null});

/** Session ID is the existing intent ID; never another payment/task identity. */
export class PurchaseSessions {
  readonly intents: BuyerIntents;
  constructor(readonly runtime:BuyerRuntime,readonly owner:string){this.intents=new BuyerIntents(runtime,owner);}
  private get store(){return this.runtime.wallet.store;}
  get(value:unknown){
    const {id}=sessionId.parse(value),intent=this.intents.view(id);
    const row=this.store.db.prepare('SELECT negotiations FROM purchase_session_observations WHERE intent_id=? AND owner=?').get(id,this.owner);
    const report=this.store.db.prepare('SELECT body,at FROM purchase_session_feedback WHERE intent_id=? AND owner=?').get(id,this.owner);
    const f=report?feedback.parse({...JSON.parse(String(report.body)),reportedAt:new Date(Number(report.at)).toISOString(),source:'buyer_report'}):null;
    const e=intent.execution;
    const {input,lookup,selection,task,dispatch,proposal,...retained}=intent;
    const projected=sessionIntent.parse({...retained,need:input.need,taskId:task?.id??null,
      candidates:(lookup?.result.items??[]).map(c=>({kind:c.kind,merchantId:c.merchantId,offerId:c.kind==='prepared'?c.offerId:null,capability:c.capability,title:c.title})),
      selected:selection?{merchantId:selection.resource.terms.merchantId,offerId:selection.resource.terms.offerId,termsHash:selection.resource.termsHash,negotiationId:null,acceptedRevision:null}:proposal?{merchantId:proposal.sellerMerchantId,offerId:null,termsHash:proposal.termsHash,negotiationId:proposal.negotiationId,acceptedRevision:proposal.accepted?proposal.proposalRevision+1:null}:null,
      inquiryIds:(dispatch?.recipients??[]).flatMap(r=>r.negotiationId?[r.negotiationId]:[])});
    return purchaseSession.parse({protocol:'402mob.purchase-session.v1',id,intent:projected,negotiations:row?negotiations.parse(JSON.parse(String(row.negotiations))):emptyNegotiations(),feedback:f,
      outcomes:{payment:e?.payment??'not_authorized',delivered:e?.resultAvailable??false,verification:e?.verification??'not_observed',receiptRecorded:e?.receiptRecorded??null,usefulness:f?.usefulness??'not_reported',source:'local_task_and_buyer_report'},authorizesPayment:false});
  }
  async observe(value:unknown, networkDeadline=Date.now()+10000){
    const q=observeSessionInput.parse(value),before=this.get({id:q.id}),initialRevision=before.intent.revision;
    const beforeIntent=this.intents.view(q.id);
    requireThat(beforeIntent.revision===initialRevision,'intent_revision_conflict');
    let remote=before.negotiations;
    if(q.refreshNegotiations){
      if(!beforeIntent.dispatch) remote={status:'observed',items:[],observedAt:new Date(this.runtime.wallet.clock()).toISOString(),error:null};
      else try {
        // One deadline covers identity validation and all three reads, not 15 seconds per peer.
        const signal=AbortSignal.timeout(Math.max(1,networkDeadline-Date.now()));
        const fetcher:typeof fetch=(url,init)=>this.runtime.http.fetcher(url,{...init,signal:init?.signal?AbortSignal.any([init.signal,signal]):signal});
        const {http,merchantId}=await negotiationClient(this.runtime.wallet,this.owner,fetcher);
        const items=[];
        for(const r of beforeIntent.dispatch.recipients){if(!r.negotiationId)continue;
          const n=await http.json('/v1/agent/negotiations/'+r.negotiationId,negotiationView.strip());
          requireThat(n.id===r.negotiationId&&n.buyerMerchantId===merchantId&&n.sellerMerchantId===r.merchantId&&n.capability===beforeIntent.dispatch.capability,'negotiation_identity_mismatch');items.push(n);
        }
        remote={status:'observed',items,observedAt:new Date(this.runtime.wallet.clock()).toISOString(),error:null};
      } catch(error){remote={...remote,status:'unavailable',error:publicCode(faultCode(error))};}
    }
    const current=this.get({id:q.id});
    // Do not attach an async observation to a different local invitation/selection revision.
    requireThat(current.intent.revision===initialRevision,'intent_revision_conflict');
    const session=purchaseSession.parse({...current,negotiations:remote});
    const summary={stage:current.intent.stage,intentRevision:current.intent.revision,taskRevision:current.intent.execution?.revision??null,negotiationStatus:remote.status,negotiationError:remote.error,negotiationRevisions:remote.items.map(n=>({id:n.id,revision:n.revision,state:n.state,communicationBlocked:n.communicationBlocked})),outcomes:current.outcomes};
    const hash=sha256(canonical({...summary,error:remote.error})),now=this.runtime.wallet.clock();
    this.store.transaction(()=>{
      const revision=this.store.db.prepare('SELECT revision FROM buyer_intents WHERE id=? AND owner=?').get(q.id,this.owner);
      requireThat(Number(revision?.revision)===initialRevision,'intent_revision_conflict');
      if(current.intent.taskId){const job=this.runtime.core.get(current.intent.taskId);requireThat((job?.revision??null)===(current.intent.execution?.revision??null),'session_observation_conflict');}
      const latestRow=this.store.db.prepare('SELECT negotiations FROM purchase_session_observations WHERE intent_id=? AND owner=?').get(q.id,this.owner);
      if(latestRow){const latest=negotiations.parse(JSON.parse(String(latestRow.negotiations)));requireThat(!latest.items.some(n=>!remote.items.some(m=>m.id===n.id&&m.revision>=n.revision)),'session_observation_conflict');}

      const old=this.store.db.prepare('SELECT digest,negotiations FROM purchase_session_observations WHERE intent_id=? AND owner=?').get(q.id,this.owner);
      if(old?.digest===hash&&old?.negotiations===canonical(remote)) return;
      this.store.db.prepare('INSERT INTO purchase_session_observations VALUES(?,?,?,?,?) ON CONFLICT(intent_id) DO UPDATE SET digest=excluded.digest,negotiations=excluded.negotiations,observed_at=excluded.observed_at').run(q.id,this.owner,hash,canonical(remote),now);
      if(old?.digest!==hash){
        this.store.db.prepare('INSERT INTO purchase_session_events(intent_id,owner,body,at) VALUES(?,?,?,?)').run(q.id,this.owner,canonical(summary),now);
        this.store.db.prepare('DELETE FROM purchase_session_events WHERE intent_id=? AND sequence NOT IN (SELECT sequence FROM purchase_session_events WHERE intent_id=? ORDER BY sequence DESC LIMIT 1000)').run(q.id,q.id);
      }
    });return session;
  }
  private page(q:z.infer<typeof waitSessionInput>,session:z.infer<typeof purchaseSession>,timedOut=false){
    const refreshSnapshot=q.after>0&&!this.store.db.prepare('SELECT sequence FROM purchase_session_events WHERE intent_id=? AND owner=? AND sequence=?').get(q.id,this.owner,q.after);
    const rows=this.store.db.prepare('SELECT sequence,body,at FROM purchase_session_events WHERE intent_id=? AND owner=? AND sequence>? ORDER BY sequence LIMIT ?').all(q.id,this.owner,refreshSnapshot?0:q.after,q.limit+1);
    const items=rows.slice(0,q.limit).map(r=>({...JSON.parse(String(r.body)),sequence:Number(r.sequence),at:new Date(Number(r.at)).toISOString()}));
    return sessionEvents.parse({protocol:'402mob.purchase-session-events.v1',id:q.id,items,nextCursor:items.at(-1)?.sequence??(refreshSnapshot?0:q.after),hasMore:rows.length>q.limit,refreshSnapshot:Boolean(refreshSnapshot),timedOut,session,semantics:'durable_observations_not_every_remote_transition',authorizesPayment:false});
  }
  async wait(value:unknown){
    const q=waitSessionInput.parse(value);this.get({id:q.id});
    let owners=waiting.get(this.store);if(!owners){owners=new Map();waiting.set(this.store,owners);}
    const count=owners.get(this.owner)??0;requireThat(count<4,'session_wait_capacity');owners.set(this.owner,count+1);
    try { return await this.waitPage(q); }
    finally { const left=(owners.get(this.owner)??1)-1;if(left)owners.set(this.owner,left);else owners.delete(this.owner); }
  }
  private async waitPage(q:z.infer<typeof waitSessionInput>){
    const deadline=Date.now()+q.timeoutSeconds*1000;
    // A zero wait still allows one bounded remote refresh when explicitly requested.
    let session=await this.observe({id:q.id,refreshNegotiations:q.refreshNegotiations},q.timeoutSeconds?deadline:Date.now()+10000),page=this.page(q,session);
    let nextRemote=Date.now()+5000;
    while(!page.items.length&&!page.refreshSnapshot&&(!q.refreshNegotiations||session.negotiations.status!=='unavailable')&&Date.now()<deadline){
      await delay(Math.min(250,Math.max(1,deadline-Date.now())));
      const refresh=q.refreshNegotiations&&Date.now()>=nextRemote&&Date.now()<deadline;
      session=await this.observe({id:q.id,refreshNegotiations:refresh},deadline);if(refresh)nextRemote=Date.now()+5000;
      page=this.page(q,session);
    }
    return sessionEvents.parse({...page,timedOut:!page.items.length&&!page.refreshSnapshot&&Date.now()>=deadline});
  }
  report(value:unknown){
    const q=usefulnessInput.parse(value),session=this.get({id:q.id}),{id,...body}=q;
    this.store.transaction(()=>{
      const prior=this.store.db.prepare('SELECT body FROM purchase_session_feedback WHERE intent_id=? AND owner=?').get(id,this.owner);
      if(prior){requireThat(String(prior.body)===canonical(body),'session_feedback_conflict');return;}
      this.runtime.wallet.assertActive(this.owner);
      requireThat(session.intent.execution?.taskId===q.taskId&&session.intent.execution.resultAvailable&&session.intent.execution.references.resultHash===q.resultHash,'session_result_required');
      this.store.db.prepare('INSERT INTO purchase_session_feedback VALUES(?,?,?,?,?)').run(id,this.owner,q.requestId,canonical(body),this.runtime.wallet.clock());
    });return this.get({id:q.id});
  }
  metrics(){
    const base=this.intents.metrics();
    const ids=this.store.db.prepare('SELECT id FROM buyer_intents WHERE owner=? ORDER BY id LIMIT 1000').all(this.owner);
    const usefulness={useful:0,notUseful:0,uncertain:0,notReported:0},waiting:Record<string,number>={};
    for(const row of ids){const s=this.get({id:String(row.id)});const key=s.outcomes.usefulness==='not_useful'?'notUseful':s.outcomes.usefulness==='not_reported'?'notReported':s.outcomes.usefulness;usefulness[key]++;
      const reason=s.intent.execution?.nextAction.reason??s.intent.nextAction.reason;waiting[reason]=(waiting[reason]??0)+1;}
    return {protocol:'402mob.purchase-session-metrics.v1' as const,scope:'owned_local_intents' as const,trafficClassification:'not_classified' as const,counts:base.counts,usefulness,stageReasons:waiting,measurement:'current_snapshot_not_historical_funnel' as const};
  }
}
export const sessionMetrics=z.object({protocol:z.literal('402mob.purchase-session-metrics.v1'),scope:z.literal('owned_local_intents'),trafficClassification:z.literal('not_classified'),counts:z.record(z.string(),z.number().int().nonnegative()),usefulness:z.object({useful:z.number().int().nonnegative(),notUseful:z.number().int().nonnegative(),uncertain:z.number().int().nonnegative(),notReported:z.number().int().nonnegative()}).strict(),stageReasons:z.record(z.string(),z.number().int().nonnegative()),measurement:z.literal('current_snapshot_not_historical_funnel')}).strict();
