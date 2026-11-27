import { canonical, requireThat } from './common.js';
import type { DelegatedWallet } from './wallet.js';

/** Bind retained intent tasks even when submitted through a legacy task endpoint. */
export function intentTaskDeadline(wallet: DelegatedWallet, owner: string, task: {id:string}, recovering: boolean): string | undefined {
  const row=wallet.store.db.prepare('SELECT owner,data FROM buyer_intents WHERE task_id=?').get(task.id);
  if(!row)return undefined;
  const value=JSON.parse(String(row.data)) as {task:unknown; input:{deadline?:string}};
  requireThat(row.owner===owner && canonical(value.task)===canonical(task),'intent_task_conflict');
  if(!recovering && value.input.deadline)requireThat(Date.parse(value.input.deadline)>wallet.clock(),'intent_deadline_expired');
  return value.input.deadline;
}
