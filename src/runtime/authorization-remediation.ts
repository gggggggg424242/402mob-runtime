import {z} from 'zod';
import {RuntimeFault} from './common.js';
const actions={
 connection_required:'provide_connection',
 observer_inactive:'replace_observer_connection',
 accounting_not_granted:'grant_accounting_access',
 resource_outside_scope:'grant_selected_resource_access',
 buyer_connection_required:'provide_buyer_connection',
 delegation_revoked:'restore_buyer_authority',
 delegation_expired:'restore_buyer_authority',
} as const;
export type AuthorizationReason=keyof typeof actions;
export const authorizationRemediation=z.object({protocol:z.literal('402mob.authorization-remediation.v1'),actor:z.literal('owner'),reason:z.enum(Object.keys(actions) as [AuthorizationReason,...AuthorizationReason[]]),action:z.enum(Object.values(actions) as [typeof actions[AuthorizationReason],...typeof actions[AuthorizationReason][]]),automatic:z.literal(false),preserveTask:z.literal(true)}).strict().refine(q=>actions[q.reason]===q.action,'remediation_action_mismatch').meta({allOf:Object.entries(actions).map(([reason,action])=>({if:{properties:{reason:{const:reason}},required:['reason']},then:{properties:{action:{const:action}}}}))});
export type AuthorizationRemediation=z.infer<typeof authorizationRemediation>;
export function remediation(reason:AuthorizationReason):AuthorizationRemediation{return {protocol:'402mob.authorization-remediation.v1',actor:'owner',reason,action:actions[reason],automatic:false,preserveTask:true};}
export class AuthorizationFault extends RuntimeFault{
 readonly authorizationRemediation:AuthorizationRemediation;
 constructor(code:string,reason:AuthorizationReason){super(code);this.authorizationRemediation=remediation(reason);}
}
export function defaultRemediation(code:string):AuthorizationRemediation|undefined{
 if(code==='observer_inactive')return remediation('observer_inactive');
 if(code==='delegation_revoked'||code==='delegation_expired')return remediation(code);
 if((code==='delegation_credential_required'||code==='agent_connection_required'))return remediation('connection_required');
 if(code==='observer_scope_denied')return remediation('resource_outside_scope');
 return undefined;
}
/** Only fixed structured reasons, matched to the HTTP code, survive an untrusted peer error. */
export function parseRemediation(status:number,code:string|undefined,value:unknown){
 const q=authorizationRemediation.safeParse(value);if(!q.success)return undefined;
 const allowed=code==='observer_scope_denied'&&status===403?['accounting_not_granted','resource_outside_scope','buyer_connection_required']:
  code==='observer_inactive'&&status===401?['observer_inactive']:
  code==='delegation_credential_required'&&status===401?['connection_required']:
  (code==='delegation_revoked'||code==='delegation_expired')&&[403,409].includes(status)?[code]:[];
 return allowed.includes(q.data.reason)?q.data:undefined;
}
