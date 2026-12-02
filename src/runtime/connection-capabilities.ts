import {z} from 'zod';
import {uuid,canonical,sha256,digest,requireThat} from './common.js';
import type {BuyerRuntime} from './buyer.js';
import {ObserverConnections,observerCommands} from './observer-connections.js';
import {delegationPolicy} from './wallet.js';
export const connectionCapabilities=z.object({
 protocol:z.literal('402mob.connection-capabilities.v1'),commandContractHash:digest,role:z.enum(['buyer','observer']),delegationId:uuid,connectionId:uuid,
 observedAt:z.string().datetime(),expiresAt:z.string().datetime().nullable(),delegationState:z.enum(['active','revoked','expired']),
 spendingAuthority:z.enum(['delegated','inactive','none']),policy:delegationPolicy.nullable(),
 resources:z.object({scope:z.enum(['owned_delegation','selected_resources']),taskIds:z.array(uuid),sessionIds:z.array(uuid),subscriptionIds:z.array(uuid),accounting:z.boolean()}).strict(),
 commands:z.array(z.object({name:z.string(),effect:z.string(),access:z.enum(['local','delegation_checked','scoped','denied']),scope:z.enum(['none','delegation','connection','tasks','sessions','subscriptions','selected_accounting']),reason:z.enum(['buyer_connection_required','accounting_not_granted','no_selected_resource']).nullable()}).strict()),
 semantics:z.literal('permission_snapshot_not_execution_readiness'),authorizesPayment:z.literal(false),
}).strict();
export type ConnectionCapabilities=z.infer<typeof connectionCapabilities>;
type Inventory={commands:Array<{name:string;effect:string}>};
/** No RPC, credential output, queue mutation, payment or policy expansion. */
export function getConnectionCapabilities(runtime:BuyerRuntime,principal:string,observerId:string|undefined,inventory:Inventory):ConnectionCapabilities{
 runtime.wallet.assertAuthorityIntegrity();
 const grant=runtime.wallet.policy(principal),now=runtime.wallet.clock(),state=grant.revoked?'revoked':grant.policy.expiresAt&&Date.parse(grant.policy.expiresAt)<=now?'expired':'active';
 const observers=new ObserverConnections(runtime),observer=observerId?observers.active(observerId):undefined;
 if(observer)requireThat(observer.delegationId===principal,'observer_scope_denied');
 const targets=observer?observers.effectiveScope(observer.connectionId):undefined;
 const rows=inventory.commands.map(({name,effect})=>{const c={name,effect};
  if(c.effect==='none')return {...c,access:'local',scope:'none',reason:null};
  if(!observer)return {...c,access:'delegation_checked',scope:'delegation',reason:null};
  if(c.name==='get_connection_capabilities')return {...c,access:'scoped',scope:'connection',reason:null};
  if(!(observerCommands as readonly string[]).includes(c.name))return {...c,access:'denied',scope:'none',reason:'buyer_connection_required'};
  const accounting=['list_purchase_transactions','get_purchase_costs','get_seller_outcomes'].includes(c.name);
  const scope=accounting?'selected_accounting':c.name==='get_purchase_session'?'sessions':c.name.includes('notification')?'subscriptions':'tasks';
  const count=scope==='sessions'?targets!.sessionIds.length:scope==='subscriptions'?targets!.subscriptionIds.length:targets!.taskIds.length;
  const reason=accounting?!observer.scope.accounting?'accounting_not_granted':null:!count?'no_selected_resource':null;
  return {...c,access:reason?'denied':'scoped',scope,reason};
 });
 return connectionCapabilities.parse({protocol:'402mob.connection-capabilities.v1',commandContractHash:sha256(canonical(inventory)),role:observer?'observer':'buyer',delegationId:principal,connectionId:observer?.connectionId??principal,observedAt:new Date(now).toISOString(),expiresAt:observer?.expiresAt??(observer?null:grant.policy.expiresAt??null),delegationState:state,spendingAuthority:observer?'none':state==='active'?'delegated':'inactive',policy:observer?null:grant.policy,resources:{scope:observer?'selected_resources':'owned_delegation',taskIds:targets?.taskIds??[],sessionIds:targets?.sessionIds??[],subscriptionIds:targets?.subscriptionIds??[],accounting:observer?.scope.accounting??true},commands:rows,semantics:'permission_snapshot_not_execution_readiness',authorizesPayment:false});
}
