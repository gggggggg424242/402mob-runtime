import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {canonical,requireThat,uuid} from './common.js';
export const workflowLabel=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);
export const workflowLabels=z.object({workflowId:workflowLabel,runId:workflowLabel,stepId:workflowLabel.optional()}).strict();
export const attributionTarget=z.object({kind:z.enum(['intent','task']),id:uuid}).strict();
export const attributionInput=attributionTarget.extend({labels:workflowLabels}).strict();
export const attributionView=z.object({target:attributionTarget,labels:workflowLabels.nullable(),source:z.literal('private_agent_labels'),authorizesPayment:z.literal(false)}).strict();
/** Shared by writes and ledger reads; reject disagreements rather than picking a label silently. */
export function attributedLabels(runtime:BuyerRuntime,owner:string,taskId:string|null,intentId:string|null){
 const rows=runtime.wallet.store.db.prepare('SELECT body FROM workflow_attributions WHERE owner=? AND ((kind=\'task\' AND target_id=?) OR (kind=\'intent\' AND target_id=?))').all(owner,taskId,intentId);
 const values=rows.map(r=>workflowLabels.parse(JSON.parse(String(r.body))));
 requireThat(values.every(v=>canonical(v)===canonical(values[0])),'workflow_attribution_conflict');return values[0]??null;
}
export class WorkflowAttribution{
 constructor(readonly runtime:BuyerRuntime,readonly owner:string){}
 private targets(q:z.infer<typeof attributionTarget>){
  this.runtime.wallet.policy(this.owner);const db=this.runtime.wallet.store.db;
  if(q.kind==='intent'){const row=db.prepare('SELECT task_id FROM buyer_intents WHERE id=? AND owner=?').get(q.id,this.owner);requireThat(row,'intent_not_found');return {taskId:row.task_id?String(row.task_id):null,intentId:q.id};}
  const job=this.runtime.core.get(q.id),occ=db.prepare('SELECT owner FROM recurring_occurrences WHERE task_id=?').get(q.id),reservation=this.runtime.wallet.reservation(q.id);
  requireThat((job&&job.owner===this.owner)||(!job&&occ?.owner===this.owner)||(!job&&!occ&&reservation?.delegation===this.owner),'job_not_found');
  const intent=db.prepare('SELECT id FROM buyer_intents WHERE task_id=? AND owner=?').get(q.id,this.owner);return {taskId:q.id,intentId:intent?String(intent.id):null};
 }
 get(value:unknown){const q=attributionTarget.parse(value);return this.runtime.wallet.store.snapshot(()=>{const t=this.targets(q);return attributionView.parse({target:q,labels:attributedLabels(this.runtime,this.owner,t.taskId,t.intentId),source:'private_agent_labels',authorizesPayment:false});});}
 attach(value:unknown){const q=attributionInput.parse(value);
  this.runtime.wallet.store.transaction(()=>{
   const t=this.targets(q),existing=attributedLabels(this.runtime,this.owner,t.taskId,t.intentId);
   if(existing){requireThat(canonical(existing)===canonical(q.labels),'workflow_attribution_conflict');return;}
   this.runtime.wallet.assertActive(this.owner);
   this.runtime.wallet.store.db.prepare('INSERT INTO workflow_attributions VALUES(?,?,?,?)').run(this.owner,q.kind,q.id,canonical(q.labels));
  });return this.get({kind:q.kind,id:q.id});
 }
}
