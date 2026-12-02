import { canonical, requireThat } from './common.js';
import type { DelegatedWallet } from './wallet.js';

/** Bind retained intent tasks even when submitted through a legacy task endpoint. */
export function intentTaskDeadline(wallet: DelegatedWallet, owner: string, task: {id:string}, recovering: boolean): string | undefined {
  const row=wallet.store.db.prepare('SELECT owner,data FROM buyer_intents WHERE task_id=?').get(task.id);
  if(!row){
    const occurrence=wallet.store.db.prepare('SELECT owner,body FROM recurring_occurrences WHERE task_id=?').get(task.id);
    if(!occurrence)return undefined;
    const saved=JSON.parse(String(occurrence.body)) as {task:unknown;deadline:string};
    requireThat(occurrence.owner===owner&&canonical(saved.task)===canonical(task),'recurring_task_conflict');
    requireThat(!wallet.store.db.prepare('SELECT 1 FROM recurring_occurrence_expirations WHERE task_id=?').get(task.id),'recurring_task_expired');
    if(!recovering)requireThat(Date.parse(saved.deadline)>wallet.clock(),'recurring_task_expired');
    return saved.deadline;
  }
  const value=JSON.parse(String(row.data)) as {task:unknown; input:{deadline?:string}};
  requireThat(row.owner===owner && canonical(value.task)===canonical(task),'intent_task_conflict');
  if(!recovering && value.input.deadline)requireThat(Date.parse(value.input.deadline)>wallet.clock(),'intent_deadline_expired');
  return value.input.deadline;
}
