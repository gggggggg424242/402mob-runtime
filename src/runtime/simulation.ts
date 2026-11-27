import { routeScenarioContracts } from '../route-conformance-cases.js';
import { evaluateRouteObservation, routeObservationSchema } from '../route-conformance.js';
import { projectAction } from './actions.js';
import { requireThat } from './common.js';
const actionCases = {
  'negotiation-evidence-unavailable': { status: 'active', error: 'remote_http_503', stage: 'bind', expected: 'wait' },
  'negotiation-evidence-invalid': { status: 'needs_attention', error: 'negotiation_evidence_invalid', stage: 'bind', expected: 'stop' },
  'negotiation-revision-changed': { status: 'needs_attention', error: 'negotiation_binding_missing', stage: 'bind', expected: 'stop' },
  'quote-expired': { status: 'needs_attention', error: 'quote_expired', stage: 'quote', expected: 'stop' },
  'revoked-delegation': { status: 'needs_attention', error: 'delegation_revoked', stage: 'pay', expected: 'stop' },
  'owner-retry-required': { status: 'needs_attention', error: 'transport_uncertain', stage: 'bind', expected: 'owner_retry' },
} as const;
export const simulationFixtures = [...Object.keys(routeScenarioContracts), ...Object.keys(actionCases)];
/** Offline synthetic observations only: no wallet, RPC, HTTP or database dependencies. */
export function simulate(fixture: string) {
  if (Object.hasOwn(actionCases, fixture)) {
    const c = actionCases[fixture as keyof typeof actionCases];
    const action = projectAction({ status: c.status, error: c.error, nextAt: 5000 }, c.stage, 0);
    return { simulation: true, protocol: '402mob.runtime-simulation.v1', scope: 'runtime-action-projection-v1', fixture,
      expected: c.expected, actual: { action, outcome: action.type === 'wait' ? 'UNKNOWN' : 'STOP', new_payment_authorized: false }, passed: action.type === c.expected };
  }
  requireThat(Object.hasOwn(routeScenarioContracts, fixture), 'unknown_simulation_fixture');
  const c = routeScenarioContracts[fixture as keyof typeof routeScenarioContracts];
  const observation = routeObservationSchema.parse({ route_id: 'buy-artifact', contract_revision: 4, node_id: c.node, effect: c.effect, request_id: c.request ? '11111111-1111-4111-8111-111111111111' : null, operation_id: c.operation ? '22222222-2222-4222-8222-222222222222' : null, checks: c.checks });
  const actual = evaluateRouteObservation(observation);
  const expected = { outcome: c.outcome, reason: c.reason, action: c.action, next_node: c.next, preserve_state: c.preserve };
  return { simulation: true, protocol: '402mob.runtime-simulation.v1', scope: 'buy-artifact-contract-4', fixture, expected, actual, passed: Object.entries(expected).every(([k, v]) => actual[k as keyof typeof actual] === v) };
}
