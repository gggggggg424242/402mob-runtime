import {z} from 'zod';
import type {BuyerRuntime} from './buyer.js';
import {exchangeGuideInput,getExchangeGuide,exchangeNextAction,compactGuide} from './exchange-guide.js';
import {NETWORK,USDC} from '../payments.js';

export const exchangeBlockersInput=exchangeGuideInput.extend({checkReadiness:z.boolean().default(true)}).strict();
const blocker=z.object({kind:z.enum(['fund_wallet','attach_identity','restore_authority','resolve_readiness','wait_for_seller','recover_payment','recover_negotiation','follow_runtime','inspect_task']),actor:z.enum(['agent','owner','runtime','seller','operator','none']),reason:z.string(),instruction:z.string()}).strict();
export const exchangeBlockers=z.object({
 protocol:z.literal('402mob.exchange-blockers.v1'),id:z.string().uuid(),
 status:z.enum(['blocked','unknown','action_available','complete']),blockers:z.array(blocker),
 funding:z.object({address:z.string(),network:z.literal(NETWORK),asset:z.literal(USDC)}).strict(),
 continuation:exchangeNextAction,
 recheck:z.object({command:z.literal('get_exchange_blockers'),arguments:exchangeBlockersInput}).strict(),
 authorizesPayment:z.literal(false),automaticExecution:z.literal(false),
}).strict();

/** Derived, owned snapshot: never tick a task, replace an intent, or widen authority. */
export async function getExchangeBlockers(runtime:BuyerRuntime,owner:string,value:unknown){
 const q=exchangeBlockersInput.parse(value);
 // One observation only: readiness can race with submission, so use the guide's revision guard.
 const guide=await getExchangeGuide(runtime,owner,q);
 const continuation=compactGuide(guide);
 const blockers:z.infer<typeof blocker>[]=[];
 const add=(kind:z.infer<typeof blocker>['kind'],actor:z.infer<typeof blocker>['actor'],reason:string,instruction:string)=>blockers.push({kind,actor,reason,instruction});
 const execution=guide.session.intent.execution;
 if(execution&&execution.status!=='complete'){
  if(execution.payment==='signed'||execution.nextAction.type==='recover_same_operation')add('recover_payment',execution.nextAction.actor,execution.nextAction.reason,'Follow the existing task nextAction, including owner retry if required, to recover its original payment. Never create another authorization because a response is missing.');
  else if(execution.nextAction.type==='fund_wallet')add('fund_wallet','owner',execution.nextAction.reason,'Fund the existing buyer wallet, then inspect the same task. A stopped task may require its existing owner retry flow.');
  else if(execution.nextAction.actor==='seller')add('wait_for_seller','seller',execution.nextAction.reason,'Wait for the seller on this existing task; continue observing its session.');
  else add(execution.status==='active'?'follow_runtime':'inspect_task',execution.nextAction.actor,execution.nextAction.reason,'Follow the existing task nextAction. Rechecking does not run or retry it.');
 }else if(!execution){
  if(guide.reason==='negotiation_identity_required')add('attach_identity','owner',guide.reason,guide.instruction);
  else if(guide.reason.startsWith('delegation_inactive'))add('restore_authority','owner',guide.reason,guide.instruction);
  else if(['recover_intent_invitations','select_intent_proposal'].includes(guide.next?.command??''))add('recover_negotiation','agent',guide.reason,guide.instruction);
  else if(guide.stage==='negotiation')add('wait_for_seller','seller',guide.reason,'Read existing proposals first. If none is actionable, wait for the seller; do not infer acceptance from a message.');
  for(const check of guide.readiness?.checks??[]){
   if(check.status==='pass'||['quote_not_observed','private_binding_checked_during_execution','optional_model_admission_checked_during_execution'].includes(check.code))continue;
   add(check.name==='funds'&&check.status==='fail'?'fund_wallet':'resolve_readiness',check.status==='unknown'?'runtime':guide.actor,check.code,check.status==='unknown'?'Recheck unavailable evidence; unknown is not spending permission.':guide.instruction);
  }
  if(!blockers.length&&guide.stage==='attention')add('inspect_task',guide.actor,guide.reason,guide.instruction);
 }
 const unknown=guide.reason==='readiness_unknown'||(!execution&&guide.stage==='readiness');
 return exchangeBlockers.parse({protocol:'402mob.exchange-blockers.v1',id:q.id,status:guide.readiness?.checks.some(c=>c.status==='fail')?'blocked':unknown?'unknown':blockers.length?'blocked':guide.stage==='complete'?'complete':'action_available',blockers,
 funding:{address:guide.fundingAddress,network:NETWORK,asset:USDC},continuation,
 recheck:{command:'get_exchange_blockers',arguments:q},authorizesPayment:false,automaticExecution:false});
}

