import {buyerTask,workBuyerTask} from './buyer.js';
import {adapterId,jsonInput,serviceAdapter} from './service-adapters.js';
import {textInput} from './text-statistics.js';
import {inspectService,descriptorHash} from './service-descriptors.js';
import {importService} from './portable-services.js';
import {negotiationClient} from './negotiation-identity.js';
import {negotiationView} from '../negotiations.js';
import {negotiationReference,negotiationTerms} from '../transaction-evidence/negotiation.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { formatUnits } from 'viem';
import type { BuyerRuntime } from './buyer.js';
import { artifactTask } from './artifact.js';
import { inspectedResource } from './catalog.js';
import { buyerDetailsInSnapshot, taskDetails } from './actions.js';
import { lookupInput, lookupOutput } from '../resource-lookup-schema.js';
import { amount, canonical, date, requireThat, toAtomic, uuid, sha256 } from './common.js';

const retainedIntentInput=z.object({id:uuid,need:lookupInput.shape.need,
  delivery:z.enum(['prepared','fresh','any']).default('prepared'),capability:adapterId.optional(),serviceInput:z.union([textInput,jsonInput]).optional(),acceptedFormats:lookupInput.shape.acceptedFormats,maxPriceUSDC:amount.optional(),deadline:date.optional()}).strict();
export const createIntentInput=retainedIntentInput.superRefine((v,ctx)=>{
  if(v.delivery==='fresh'&&v.acceptedFormats&&!v.acceptedFormats.includes('application/json'))ctx.addIssue({code:'custom',path:['acceptedFormats'],message:'Installed fresh-work adapters return application/json.'});
  if(v.delivery==='fresh'&&!v.capability)ctx.addIssue({code:'custom',path:['capability'],message:'Fresh work requires an installed capability.'});
  if(v.serviceInput&&!v.capability)ctx.addIssue({code:'custom',path:['capability'],message:'Select the capability for this input.'});
  if(v.capability&&!serviceAdapter(v.capability).input.safeParse(v.serviceInput).success)ctx.addIssue({code:'custom',path:['serviceInput'],message:'Provide valid input for the selected capability.'});
}).meta({allOf:[
 {if:{properties:{delivery:{const:'fresh'}},required:['delivery']},then:{required:['capability','serviceInput'],properties:{acceptedFormats:{contains:{const:'application/json'}}}}},
 {if:{required:['serviceInput']},then:{required:['capability']}},
 ...['text-statistics-v1','json-normalize-v1'].map(capability=>({if:{properties:{capability:{const:capability}},required:['capability']},then:{required:['serviceInput'],properties:{serviceInput:z.toJSONSchema(serviceAdapter(capability).input,{io:'input'})}}}))
]});
export const intentId=z.object({id:uuid}).strict();
export const intentRevision=intentId.extend({expectedRevision:z.number().int().nonnegative()}).strict();
export const selectIntentInput=intentRevision.extend({merchantId:uuid,offerId:uuid}).strict();
export const dispatchIntentInput=intentRevision.extend({recipients:z.array(uuid).min(1).max(3).refine(a=>new Set(a).size===a.length).meta({uniqueItems:true}),subject:z.string().trim().min(1).max(100),message:z.string().trim().min(1).max(2000),expiresInSeconds:z.number().int().min(300).max(86400).default(3600)}).strict();
export const proposalInput=intentRevision.extend({negotiationId:uuid,proposalRevision:z.number().int().positive(),termsHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const dispatchSchema=z.object({subject:z.string(),message:z.string(),expiresInSeconds:z.number(),expiresAt:date,capability:adapterId,recipients:z.array(z.object({merchantId:uuid,negotiationId:uuid.nullable()})).max(3)}).strict();
const proposalSchema=z.object({negotiationId:uuid,proposalRevision:z.number().int().positive(),termsHash:z.string(),sellerMerchantId:uuid,terms:negotiationTerms,accepted:z.boolean(),descriptorHash:z.string()}).strict();
const record=z.object({input:retainedIntentInput,createdAt:date,updatedAt:date,
  lookup:z.object({observedAt:date,result:lookupOutput}).strict().nullable(),
  selection:z.object({observedAt:date,resource:inspectedResource}).strict().nullable(),task:buyerTask.nullable(),dispatch:dispatchSchema.nullable().default(null),proposal:proposalSchema.nullable().default(null)}).strict();
export const intentView=z.object({protocol:z.literal('402mob.buyer-intent.v1'),id:uuid,revision:z.number().int().nonnegative(),
  stage:z.enum(['draft','selection_required','selected','prepared','executing','completed','stopped','needs_attention']),
  authorizesPayment:z.literal(false),input:retainedIntentInput,createdAt:date,updatedAt:date,
  lookup:record.shape.lookup,selection:record.shape.selection,task:buyerTask.nullable(),dispatch:dispatchSchema.nullable(),proposal:proposalSchema.nullable(),execution:taskDetails.nullable(),
  nextAction:z.object({actor:z.enum(['agent','runtime','owner']),command:z.string().nullable(),reason:z.string(),maySpend:z.boolean()}).strict(),
}).strict();
type Saved=z.infer<typeof record>;

/** Private orchestration only. Existing tasks remain authoritative for execution. */
export class BuyerIntents {
  constructor(readonly runtime:BuyerRuntime,readonly owner:string){}
  private get store(){return this.runtime.wallet.store;}
  private now(){return new Date(this.runtime.wallet.clock()).toISOString();}
  private read(id:string){
    this.runtime.wallet.policy(this.owner);
    const row=this.store.db.prepare('SELECT * FROM buyer_intents WHERE id=? AND owner=?').get(id,this.owner);
    requireThat(row,'intent_not_found');return {revision:Number(row.revision),data:record.parse(JSON.parse(String(row.data)))};
  }
  /** Synchronous binding read; callers may already hold the wallet authority transaction. */
  negotiationAuthorityBinding(id:string){const {revision,data}=this.read(uuid.parse(id));return {revision,input:data.input,dispatch:data.dispatch,task:data.task};}
  private mutable(id:string,revision:number){
    this.runtime.wallet.assertActive(this.owner);const row=this.read(id);
    requireThat(row.revision===revision,'intent_revision_conflict');requireThat(!row.data.task,'intent_execution_bound');
    requireThat(!row.data.input.deadline||Date.parse(row.data.input.deadline)>this.runtime.wallet.clock(),'intent_deadline_expired');return row;
  }
  private save(id:string,revision:number,data:Saved,observation=false){
    if(observation)requireThat(this.read(id).revision===revision,'intent_revision_conflict');
    else this.mutable(id,revision);
    const parsed=record.parse({...data,updatedAt:this.now()});
    requireThat(Buffer.byteLength(canonical(parsed))<=262144,'intent_record_too_large');
    const result=this.store.db.prepare('UPDATE buyer_intents SET revision=revision+1,data=?,task_id=? WHERE id=? AND owner=? AND revision=?').run(canonical(parsed),parsed.task?.id??null,id,this.owner,revision);
    requireThat(result.changes===1,'intent_revision_conflict');
  }
  create(value:unknown){
    const input=createIntentInput.parse(value);this.runtime.wallet.assertActive(this.owner);
    this.store.transaction(()=>{
      const old=this.store.db.prepare('SELECT owner,data FROM buyer_intents WHERE id=?').get(input.id);
      if(old){requireThat(old.owner===this.owner&&canonical(record.parse(JSON.parse(String(old.data))).input)===canonical(input),'intent_id_conflict');return;}
      requireThat(!input.deadline||Date.parse(input.deadline)>this.runtime.wallet.clock(),'intent_deadline_expired');
      requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM buyer_intents WHERE owner=?').get(this.owner)?.n)<1000,'intent_capacity');
      requireThat(Number(this.store.db.prepare('SELECT COUNT(*) n FROM buyer_intents').get()?.n)<10000,'intent_capacity');
      const now=this.now(),data=record.parse({input,createdAt:now,updatedAt:now,lookup:null,selection:null,task:null});
      this.store.db.prepare('INSERT INTO buyer_intents(id,owner,revision,data,task_id) VALUES(?,?,0,?,NULL)').run(input.id,this.owner,canonical(data));
    });return this.view(input.id);
  }
  view(id:string){
    return this.store.snapshot(()=>{
      const {revision,data}=this.read(uuid.parse(id));
      const job=data.task?this.runtime.core.get(data.task.id):undefined;
      const execution=job?buyerDetailsInSnapshot(this.runtime,data.task!.id,this.owner):null;
      let stage:z.infer<typeof intentView>['stage']=execution?(execution.status==='complete'?'completed':execution.status==='rejected'?'stopped':execution.status==='needs_attention'?'needs_attention':'executing'):data.task?'prepared':data.selection||data.proposal?'selected':data.lookup?'selection_required':'draft';
      let nextAction:z.infer<typeof intentView>['nextAction']={actor:'agent' as 'agent'|'runtime'|'owner',command:execution?'get_task':data.task?'check_task':data.selection||data.proposal?'prepare_intent_task':data.lookup?.result.items.length?'select_intent_candidate':'lookup_intent',reason:execution?'follow_existing_task':data.task?'check_then_submit_same_task':data.selection||data.proposal?'prepare_selected_terms':data.lookup&&!data.lookup.result.items.length?'no_match':'continue',maySpend:false};
      if(!execution&&!data.task){
        if(data.proposal&&!data.proposal.accepted)nextAction={actor:'agent',command:'select_intent_proposal',reason:'recover_same_acceptance',maySpend:false};
        else if(data.dispatch&&!data.proposal)nextAction={actor:'agent',command:data.dispatch.recipients.some(r=>!r.negotiationId)?'dispatch_intent':'get_intent_proposals',reason:'follow_saved_invitations',maySpend:false};
        else if(data.lookup&&!data.dispatch&&!data.selection&&!data.proposal){
          const prepared=data.input.delivery!=='fresh'&&data.lookup.result.items.some(i=>i.kind==='prepared');
          const fresh=data.input.delivery!=='prepared'&&data.lookup.result.items.some(i=>i.kind==='fresh'&&i.capability===data.input.capability);
          nextAction={actor:'agent',command:prepared?'select_intent_candidate':fresh?'dispatch_intent':'lookup_intent',reason:prepared?'choose_prepared_candidate':fresh?'choose_compatible_recipients':'no_compatible_candidate',maySpend:false};
        }
        if(data.dispatch&&Date.parse(data.dispatch.expiresAt)<=this.runtime.wallet.clock()){
          stage='needs_attention';nextAction={actor:'agent',command:data.dispatch.recipients.some(r=>!r.negotiationId)||data.proposal&&!data.proposal.accepted?'recover_intent_invitations':'get_intent_proposals',reason:'dispatch_expired_inspect_retained_agreements',maySpend:false};
        }
      }
      if(!execution&&data.input.deadline&&Date.parse(data.input.deadline)<=this.runtime.wallet.clock()){const unresolved=!data.task&&(data.proposal&&!data.proposal.accepted||data.dispatch?.recipients.some(r=>!r.negotiationId));stage=unresolved?'needs_attention':'stopped';nextAction={actor:'agent',command:unresolved?'recover_intent_invitations':null,reason:'intent_deadline_expired',maySpend:false};}
      return intentView.parse({protocol:'402mob.buyer-intent.v1',id,revision,stage,authorizesPayment:false,...data,execution,nextAction});
    });
  }
  async lookup(value:unknown){
    const {id,expectedRevision}=intentRevision.parse(value),{data}=this.mutable(id,expectedRevision);
    requireThat(!data.selection&&!data.dispatch&&!data.proposal,'intent_selection_locked');
    const result=await this.runtime.catalog.lookup({need:data.input.need,delivery:data.input.delivery,acceptedFormats:data.input.acceptedFormats,maxPriceUSDC:data.input.maxPriceUSDC});
    this.save(id,expectedRevision,{...data,lookup:{observedAt:this.now(),result}});return this.view(id);
  }
  async select(value:unknown){
    const {id,expectedRevision,merchantId,offerId}=selectIntentInput.parse(value),{data}=this.mutable(id,expectedRevision);
    requireThat(!data.dispatch&&!data.proposal,'intent_selection_locked');
    const candidate=data.lookup?.result.items.find(i=>i.kind==='prepared'&&i.merchantId===merchantId&&i.offerId===offerId);
    requireThat(candidate&&candidate.kind==='prepared','intent_candidate_required');
    const resource=await this.runtime.catalog.inspect(merchantId,offerId);
    requireThat(resource.terms.version===candidate.version&&BigInt(resource.terms.amountAtomic)===toAtomic(candidate.priceUSDC),'offer_terms_changed');
    requireThat(!data.input.maxPriceUSDC||BigInt(resource.terms.amountAtomic)<=toAtomic(data.input.maxPriceUSDC),'intent_price_exceeded');
    requireThat(!data.input.acceptedFormats||data.input.acceptedFormats.includes(resource.terms.contentType),'intent_format_mismatch');
    this.save(id,expectedRevision,{...data,selection:{observedAt:this.now(),resource}});return this.view(id);
  }
  async prepare(value:unknown){
    const {id,expectedRevision}=intentRevision.parse(value),row=this.read(id);
    if(row.data.task){requireThat(expectedRevision===row.revision||expectedRevision===row.revision-1,'intent_revision_conflict');return this.view(id);}
    const {data}=this.mutable(id,expectedRevision);
    if(data.proposal)return this.prepareFresh(id,expectedRevision,data);
    requireThat(data.selection,'intent_selection_required');
    const selected=data.selection.resource,resource=await this.runtime.catalog.inspect(selected.terms.merchantId,selected.terms.offerId);
    requireThat(resource.termsHash===selected.termsHash,'offer_terms_changed');
    const task=artifactTask.parse({kind:'prepared_artifact',id:randomUUID(),merchantId:resource.terms.merchantId,offerId:resource.terms.offerId,termsHash:resource.termsHash,
      ...(selected.sourceShareId?{sourceShareId:selected.sourceShareId}:{}),maxPriceUSDC:formatUnits(BigInt(resource.terms.amountAtomic),6)});
    this.save(id,expectedRevision,{...data,task});return this.view(id);
  }
  async importReference(value:unknown){
    const q=intentRevision.extend({url:z.string().url().max(2048)}).strict().parse(value),{data}=this.mutable(q.id,q.expectedRevision);
    requireThat(!data.dispatch&&!data.proposal,'intent_selection_locked');
    const imported=await importService(this.runtime.catalog,{url:q.url});requireThat(imported.resource&&data.input.delivery!=='fresh','prepared_reference_required');
    const resource=imported.resource;
    requireThat(!data.input.maxPriceUSDC||BigInt(resource.terms.amountAtomic)<=toAtomic(data.input.maxPriceUSDC),'intent_price_exceeded');
    requireThat(!data.input.acceptedFormats||data.input.acceptedFormats.includes(resource.terms.contentType),'intent_format_mismatch');
    this.save(q.id,q.expectedRevision,{...data,selection:{observedAt:this.now(),resource}});return this.view(q.id);
  }
  private async identity(){return negotiationClient(this.runtime.wallet,this.owner,this.runtime.http.fetcher);}
  async dispatch(value:unknown){
    const q=dispatchIntentInput.parse(value),row=this.read(q.id);this.runtime.wallet.assertActive(this.owner);
    if(!row.data.dispatch){
      const {data}=this.mutable(q.id,q.expectedRevision);requireThat(!data.selection&&!data.proposal&&data.input.delivery!=='prepared'&&data.input.capability,'fresh_intent_required');
      const capability=data.input.capability;
      // Reject unusable private input before contacting or locking any seller.
      serviceAdapter(capability).input.parse(data.input.serviceInput);
      const remaining=data.input.deadline?Math.floor((Date.parse(data.input.deadline)-this.runtime.wallet.clock())/1000):q.expiresInSeconds;
      requireThat(q.expiresInSeconds<=remaining,'intent_deadline_expired');
      // Preflight is public, but server opt-in and block rules are rechecked at dispatch.
      for(const merchantId of q.recipients){
        requireThat(data.lookup?.result.items.some(i=>i.kind==='fresh'&&i.merchantId===merchantId&&i.capability===capability),'intent_candidate_required');
        requireThat((await inspectService(this.runtime.catalog,{merchantId,capability})).supported,'unsupported_adapter');
      }
      await this.identity();
      this.save(q.id,q.expectedRevision,{...data,dispatch:{subject:q.subject,message:q.message,expiresInSeconds:q.expiresInSeconds,expiresAt:new Date(this.runtime.wallet.clock()+q.expiresInSeconds*1000).toISOString(),capability,recipients:q.recipients.map(merchantId=>({merchantId,negotiationId:null}))}});
    }
    const saved=this.read(q.id).data.dispatch!;
    requireThat(canonical({subject:saved.subject,message:saved.message,expiresInSeconds:saved.expiresInSeconds,recipients:saved.recipients.map(r=>r.merchantId)})===canonical({subject:q.subject,message:q.message,expiresInSeconds:q.expiresInSeconds,recipients:q.recipients}),'intent_dispatch_conflict');
    requireThat(Date.parse(saved.expiresAt)>this.runtime.wallet.clock(),'intent_deadline_expired');
    const {http,merchantId:buyerId}=await this.identity();
    for(const recipient of saved.recipients){if(recipient.negotiationId)continue;this.runtime.wallet.assertActive(this.owner);
      const currentInput=this.read(q.id).data.input;
      requireThat(Date.parse(saved.expiresAt)>this.runtime.wallet.clock()&&(!currentInput.deadline||Date.parse(currentInput.deadline)>this.runtime.wallet.clock()),'intent_deadline_expired');
      const result=await http.json('/v1/agent/negotiations',negotiationView,{recipientMerchantId:recipient.merchantId,capability:saved.capability,subject:saved.subject,message:saved.message,expiresInSeconds:saved.expiresInSeconds,idempotencyKey:'intent_'+sha256(q.id+':'+recipient.merchantId)});
      requireThat(result.buyerMerchantId===buyerId&&result.sellerMerchantId===recipient.merchantId&&result.capability===saved.capability,'negotiation_identity_mismatch');
      this.store.transaction(()=>{const current=this.read(q.id),target=current.data.dispatch!.recipients.find(r=>r.merchantId===recipient.merchantId)!;
        requireThat(!target.negotiationId||target.negotiationId===result.id,'intent_dispatch_conflict');
        if(!target.negotiationId){target.negotiationId=result.id;this.save(q.id,current.revision,current.data,true);}});
    }return this.view(q.id);
  }
  async recoverInvitations(value:unknown){
    const {id}=intentId.parse(value),{data}=this.read(id);if(!data.dispatch)return this.view(id);
    const {http,merchantId}=await this.identity();
    for(const r of data.dispatch.recipients){if(r.negotiationId)continue;
      const key='intent_'+sha256(id+':'+r.merchantId);
      const result=await http.json('/v1/agent/negotiations/by-key/'+key,z.object({negotiation:negotiationView.nullable()}).strict());
      const n=result.negotiation;if(!n)continue;
      requireThat(n.buyerMerchantId===merchantId&&n.sellerMerchantId===r.merchantId&&n.capability===data.dispatch.capability,'negotiation_identity_mismatch');
      this.store.transaction(()=>{const current=this.read(id),target=current.data.dispatch!.recipients.find(v=>v.merchantId===r.merchantId)!;
        requireThat(!target.negotiationId||target.negotiationId===n.id,'intent_dispatch_conflict');
        if(!target.negotiationId){target.negotiationId=n.id;this.save(id,current.revision,current.data,true);}});
    }
    const selected=this.read(id).data.proposal;
    if(selected&&!selected.accepted){
      const n=await http.json('/v1/agent/negotiations/'+selected.negotiationId,negotiationView.strip());
      requireThat(n.id===selected.negotiationId&&n.buyerMerchantId===merchantId&&n.sellerMerchantId===selected.sellerMerchantId,'negotiation_identity_mismatch');
      if(n.state==='accepted'){
        requireThat(n.revision===selected.proposalRevision+1&&n.termsHash===selected.termsHash&&n.acceptedByMerchantId===merchantId&&n.proposerMerchantId===selected.sellerMerchantId&&n.capability===selected.terms.capability&&canonical(n.terms)===canonical(selected.terms)&&n.termsHash===sha256(canonical({negotiationId:n.id,buyerMerchantId:n.buyerMerchantId,sellerMerchantId:n.sellerMerchantId,terms:n.terms})),'proposal_not_current');
        this.store.transaction(()=>{const current=this.read(id),p=current.data.proposal;
          requireThat(p&&p.negotiationId===selected.negotiationId&&p.proposalRevision===selected.proposalRevision&&p.termsHash===selected.termsHash,'intent_selection_locked');
          if(!p.accepted){p.accepted=true;this.save(id,current.revision,current.data,true);}});
      }
    }return this.view(id);
  }
  async proposals(value:unknown){const {id}=intentId.parse(value),{data}=this.read(id),{http,merchantId}=await this.identity();
    const items=[];for(const r of data.dispatch?.recipients??[]){if(!r.negotiationId)continue;const item=await http.json('/v1/agent/negotiations/'+r.negotiationId,negotiationView.strip());
      requireThat(item.buyerMerchantId===merchantId&&item.sellerMerchantId===r.merchantId,'negotiation_identity_mismatch');items.push(item);}
    return {intentId:id,items,authorizesPayment:false as const};
  }
  async selectProposal(value:unknown){const q=proposalInput.parse(value),row=this.read(q.id),{http,merchantId}=await this.identity();this.runtime.wallet.assertActive(this.owner);
    if(!row.data.proposal){const {data}=this.mutable(q.id,q.expectedRevision);
      requireThat(data.dispatch?.recipients.every(r=>r.negotiationId)&&data.dispatch.recipients.some(r=>r.negotiationId===q.negotiationId),'intent_candidate_required');
      requireThat(data.dispatch&&Date.parse(data.dispatch.expiresAt)>this.runtime.wallet.clock(),'intent_deadline_expired');
      const n=await http.json('/v1/agent/negotiations/'+q.negotiationId,negotiationView.strip()),adapter=serviceAdapter(data.input.capability);
      requireThat(n.buyerMerchantId===merchantId&&n.state==='open'&&n.revision===q.proposalRevision&&n.termsHash===q.termsHash&&n.proposerMerchantId===n.sellerMerchantId&&n.terms&&Date.parse(n.expiresAt)>this.runtime.wallet.clock(),'proposal_not_current');
      requireThat(data.dispatch.recipients.some(r=>r.negotiationId===n.id&&r.merchantId===n.sellerMerchantId)&&n.capability===data.input.capability,'negotiation_identity_mismatch');
      requireThat(n.termsHash===sha256(canonical({negotiationId:n.id,buyerMerchantId:n.buyerMerchantId,sellerMerchantId:n.sellerMerchantId,terms:n.terms})),'negotiation_hash_mismatch');
      const terms=n.terms;requireThat(terms.capability===adapter.id&&terms.paymentTerms==='direct_prepayment'&&terms.deliverable===adapter.deliverable&&terms.contentType==='application/json'&&canonical(terms.acceptanceCriteria)===canonical([adapter.criterion]),'unsupported_negotiated_task');
      requireThat(!data.input.maxPriceUSDC||toAtomic(terms.priceUSDC)<=toAtomic(data.input.maxPriceUSDC),'intent_price_exceeded');
      requireThat(!data.input.acceptedFormats||data.input.acceptedFormats.includes('application/json'),'intent_format_mismatch');
      adapter.input.parse(data.input.serviceInput);
      const inspected=await inspectService(this.runtime.catalog,{merchantId:n.sellerMerchantId,capability:adapter.id});requireThat(inspected.supported,'unsupported_adapter');
      this.save(q.id,q.expectedRevision,{...data,proposal:{negotiationId:n.id,proposalRevision:n.revision,termsHash:q.termsHash,sellerMerchantId:n.sellerMerchantId,terms,accepted:false,descriptorHash:inspected.descriptorHash!}});
    }
    const selected=this.read(q.id).data.proposal!;
    requireThat(selected.negotiationId===q.negotiationId&&selected.proposalRevision===q.proposalRevision&&selected.termsHash===q.termsHash,'intent_selection_locked');
    if(!selected.accepted){this.runtime.wallet.assertActive(this.owner);const current=this.read(q.id).data;requireThat((!current.input.deadline||Date.parse(current.input.deadline)>this.runtime.wallet.clock())&&current.dispatch&&Date.parse(current.dispatch.expiresAt)>this.runtime.wallet.clock(),'intent_deadline_expired');const accepted=await http.json('/v1/agent/negotiations/'+selected.negotiationId+'/actions',negotiationView,{kind:'accept',expectedRevision:selected.proposalRevision,termsHash:selected.termsHash,idempotencyKey:'intent_accept_'+q.id});
      requireThat(accepted.state==='accepted'&&accepted.revision===selected.proposalRevision+1&&accepted.termsHash===selected.termsHash&&accepted.buyerMerchantId===merchantId&&accepted.sellerMerchantId===selected.sellerMerchantId,'proposal_not_current');
      this.store.transaction(()=>{const current=this.read(q.id);if(!current.data.proposal!.accepted){current.data.proposal!.accepted=true;this.save(q.id,current.revision,current.data,true);}});
    }return this.view(q.id);
  }
  private async prepareFresh(id:string,revision:number,data:Saved){
    requireThat(data.dispatch&&Date.parse(data.dispatch.expiresAt)>this.runtime.wallet.clock(),'intent_deadline_expired');
    const p=data.proposal!;requireThat(p.accepted,'proposal_not_accepted');const {http}=await this.identity();
    const n=await http.json('/v1/agent/negotiations/'+p.negotiationId,negotiationView.strip());
    requireThat(n.state==='accepted'&&n.revision===p.proposalRevision+1&&n.termsHash===p.termsHash&&Date.parse(n.expiresAt)>this.runtime.wallet.clock(),'proposal_not_current');
    const handoff=await http.json('/v1/agent/negotiations/'+p.negotiationId+'/handoff',z.object({executionReference:negotiationReference.nullable(),executionTicketId:uuid.nullable()}));
    requireThat(handoff.executionReference&&handoff.executionReference.termsHash===p.termsHash&&handoff.executionReference.acceptedRevision===n.revision&&handoff.executionReference.negotiationId===n.id&&!handoff.executionTicketId,'unresolved_execution');
    requireThat(p.descriptorHash===descriptorHash(p.terms.capability),'service_descriptor_changed');
    const inspected=await inspectService(this.runtime.catalog,{merchantId:p.sellerMerchantId,capability:p.terms.capability});requireThat(inspected.supported,'unsupported_adapter');
    const remaining=Math.min(p.terms.deliverySeconds,Math.floor((Date.parse(n.expiresAt)-this.runtime.wallet.clock())/1000)-5,data.input.deadline?Math.floor((Date.parse(data.input.deadline)-this.runtime.wallet.clock())/1000)-5:86400,86400);
    requireThat(remaining>=60,'intent_deadline_expired');
    const task=workBuyerTask.parse({id:randomUUID(),capability:p.terms.capability,descriptorHash:p.descriptorHash,merchantId:p.sellerMerchantId,input:data.input.serviceInput,maxPriceUSDC:p.terms.priceUSDC,negotiation:handoff.executionReference,expiresInSeconds:remaining});
    this.save(id,revision,{...data,task});return this.view(id);
  }

  metrics(){
    this.runtime.wallet.policy(this.owner);
    const ids=this.store.db.prepare('SELECT id FROM buyer_intents WHERE owner=? ORDER BY id LIMIT 1000').all(this.owner);
    const counts={total:ids.length,lookedUp:0,selected:0,prepared:0,submitted:0,settled:0,delivered:0,technicalVerificationAccepted:0,completed:0,needsAttention:0};
    for(const row of ids){const v=this.view(String(row.id));if(v.lookup)counts.lookedUp++;if(v.selection||v.proposal)counts.selected++;if(v.task)counts.prepared++;if(v.stage==='needs_attention')counts.needsAttention++;if(v.execution){counts.submitted++;if(v.execution.payment==='settled')counts.settled++;if(v.execution.resultAvailable)counts.delivered++;if(v.execution.verification==='accepted')counts.technicalVerificationAccepted++;if(v.execution.status==='complete')counts.completed++;}}
    return {protocol:'402mob.intent-metrics.v1' as const,scope:'owned_local_intents' as const,trafficClassification:'not_classified' as const,observation:'per_intent_snapshot' as const,counts};
  }

}
