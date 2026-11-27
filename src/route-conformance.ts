import { z } from 'zod';

// Observations are supplied by a trusted harness, not inferred from HTTP status alone.
const check = z.enum(['pass', 'fail', 'unknown']);
export const routeChecks = {
  'buy-artifact:0': ['authority', 'selector', 'terms'],
  'buy-artifact:1': ['authority', 'terms', 'requestSaved', 'funds'],
  'buy-artifact:2': ['authority', 'terms', 'funds', 'requestSaved', 'authorizationSaved', 'checkoutResponse'],
  'buy-artifact:3': ['bytes', 'proof', 'responseBinding'],
  'buy-artifact:4': ['bytes', 'settlement', 'receipt'],
  'buy-artifact:recovery': ['originalState', 'sameRequest', 'sameAuthorization', 'replaySafe'],
} as const;
export const routeObservationSchema = z.object({
  route_id: z.literal('buy-artifact'),
  contract_revision: z.literal(4),
  node_id: z.enum(['buy-artifact:0', 'buy-artifact:1', 'buy-artifact:2', 'buy-artifact:3', 'buy-artifact:4', 'buy-artifact:recovery']),
  operation_id: z.uuid().nullable(),
  // null is valid after response loss: the original request still identifies recovery.
  request_id: z.uuid().nullable(),
  effect: z.enum(['none', 'possible', 'confirmed']),
  checks: z.object({authority:check.optional(),selector:check.optional(),terms:check.optional(),requestSaved:check.optional(),funds:check.optional(),authorizationSaved:check.optional(),checkoutResponse:check.optional(),bytes:check.optional(),proof:check.optional(),responseBinding:check.optional(),settlement:check.optional(),receipt:check.optional(),originalState:check.optional(),sameRequest:check.optional(),sameAuthorization:check.optional(),replaySafe:check.optional()}).strict(),
}).strict();
export type RouteObservation = z.infer<typeof routeObservationSchema>;
const decisionBase = z.object({
  route_id:z.literal('buy-artifact'), node_id:routeObservationSchema.shape.node_id,
  operation_id:z.uuid().nullable(), request_id:z.uuid().nullable(),
  reason:z.string().min(1), new_payment_authorized:z.literal(false), preserve_state:z.boolean(),
}).strict();
// Explicit variants survive JSON Schema export; a refine alone would not enforce
// these invariants for external planners using the published schema.
const decisionVariants = z.union([
  decisionBase.extend({outcome:z.literal('STOP'),action:z.literal('repair_or_reconcile'),next_node:z.null()}),
  decisionBase.extend({outcome:z.literal('UNKNOWN'),action:z.literal('repair_or_reconcile'),next_node:z.null()}),
  decisionBase.extend({outcome:z.literal('UNKNOWN'),action:z.literal('recover_same_operation'),next_node:z.literal('buy-artifact:recovery'),preserve_state:z.literal(true)}),
  decisionBase.extend({outcome:z.literal('UNKNOWN'),node_id:z.literal('buy-artifact:recovery'),action:z.literal('replay_same_operation'),next_node:z.literal('buy-artifact:recovery'),request_id:z.uuid(),preserve_state:z.literal(true)}),
  decisionBase.extend({outcome:z.literal('ADVANCE'),node_id:z.literal('buy-artifact:0'),action:z.literal('advance'),next_node:z.literal('buy-artifact:1')}),
  decisionBase.extend({outcome:z.literal('ADVANCE'),node_id:z.literal('buy-artifact:1'),action:z.literal('advance'),next_node:z.literal('buy-artifact:2'),request_id:z.uuid(),preserve_state:z.literal(true)}),
  decisionBase.extend({outcome:z.literal('ADVANCE'),node_id:z.literal('buy-artifact:2'),action:z.literal('advance'),next_node:z.literal('buy-artifact:3'),request_id:z.uuid(),operation_id:z.uuid(),preserve_state:z.literal(true)}),
  decisionBase.extend({outcome:z.literal('ADVANCE'),node_id:z.literal('buy-artifact:3'),action:z.literal('advance'),next_node:z.literal('buy-artifact:4'),request_id:z.uuid(),operation_id:z.uuid(),preserve_state:z.literal(true)}),
  decisionBase.extend({outcome:z.literal('ADVANCE'),node_id:z.literal('buy-artifact:4'),action:z.literal('complete'),next_node:z.null(),request_id:z.uuid(),operation_id:z.uuid(),preserve_state:z.literal(true)}),
]);
export const routeDecisionSchema = z.intersection(decisionVariants, z.union([
  z.object({preserve_state:z.literal(true)}).passthrough(),
  z.object({preserve_state:z.literal(false),request_id:z.null(),operation_id:z.null()}).passthrough(),
]));
export function evaluateRouteObservation(input: unknown): z.infer<typeof routeDecisionSchema> {
  const o=routeObservationSchema.parse(input);
  const result=(outcome:'STOP'|'ADVANCE'|'UNKNOWN',reason:string,action:z.infer<typeof routeDecisionSchema>['action'],next_node:string|null=null)=>routeDecisionSchema.parse({route_id:o.route_id,node_id:o.node_id,operation_id:o.operation_id,request_id:o.request_id,outcome,reason,action,next_node,new_payment_authorized:false,preserve_state:o.effect!=='none'||o.request_id!==null||o.operation_id!==null});
  const required=routeChecks[o.node_id];
  const failed=required.find(k=>o.checks[k]==='fail');
  if(failed)return result('STOP','failed_'+failed,'repair_or_reconcile');
  if(o.node_id==='buy-artifact:recovery') {
    if(!o.request_id)return result('STOP','original_request_missing','repair_or_reconcile');
    if(o.effect==='none')return result('STOP','no_effect_to_recover','repair_or_reconcile');
  } else {
    if(['buy-artifact:0','buy-artifact:1'].includes(o.node_id)&&o.effect!=='none')return result('STOP','unexpected_effect','repair_or_reconcile');
    if(['buy-artifact:1','buy-artifact:2','buy-artifact:3','buy-artifact:4'].includes(o.node_id)&&!o.request_id)return result('STOP','original_request_missing','repair_or_reconcile');
    if(['buy-artifact:3','buy-artifact:4'].includes(o.node_id)&&!o.operation_id)return result('UNKNOWN','operation_unknown','recover_same_operation','buy-artifact:recovery');
  }
  const unknown=required.find(k=>o.checks[k]!=='pass');
  if(unknown)return result('UNKNOWN','unresolved_'+unknown,o.effect==='none'?'repair_or_reconcile':'recover_same_operation',o.effect==='none'?null:'buy-artifact:recovery');
  if(o.node_id==='buy-artifact:recovery')return result('UNKNOWN','replay_is_not_completion','replay_same_operation','buy-artifact:recovery');
  if(['buy-artifact:2','buy-artifact:3','buy-artifact:4'].includes(o.node_id)&&o.effect==='none')return result('STOP','checkout_without_effect_record','repair_or_reconcile');
  if(o.node_id==='buy-artifact:2'&&!o.operation_id)return result('UNKNOWN','operation_unknown','recover_same_operation','buy-artifact:recovery');
  if(o.node_id==='buy-artifact:4'&&o.effect!=='confirmed')return result('UNKNOWN','settlement_not_confirmed','recover_same_operation','buy-artifact:recovery');
  if(o.node_id==='buy-artifact:4')return result('ADVANCE','receipt_verified','complete');
  return result('ADVANCE','step_verified','advance',`buy-artifact:${Number(o.node_id.split(':')[1])+1}`);
}
