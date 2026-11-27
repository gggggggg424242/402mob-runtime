import { purchaseDecisionSchema } from './transaction-evidence/offer-schema.js';
import { z } from 'zod';
import { boundedText } from './text-schemas.js';

export const lookupInput = z.object({
  need: boundedText(1, 500),
  delivery: z.enum(['prepared', 'fresh', 'any']).default('prepared'),
  maxPriceUSDC: z.string().regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/).optional(),
  acceptedFormats: z.array(z.enum(['application/json', 'text/plain'])).min(1).max(2).refine(a => new Set(a).size === a.length, 'Formats must be unique.').meta({uniqueItems:true}).optional(),
  publishedAfter: z.string().datetime().optional().describe('Prepared-offer publication date, not date of underlying research. Fresh workers have no prepared publication date.'),
  limit: z.number().int().min(1).max(5).default(5),
}).strict();
const stringList = z.array(z.string().min(1));
const formats = z.array(z.enum(['application/json', 'text/plain'])).min(1).max(2)
  .refine(a => new Set(a).size === a.length, 'Formats must be unique.').meta({uniqueItems:true});
const common = {
  merchantId: z.string().uuid(), merchantName: z.string().min(1), title: z.string().min(1), description: z.string(),
  matchedTerms: stringList.min(1), unmatchedTerms: stringList, reasons: stringList.min(1), gaps: stringList,
};
const uuidPath = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const preparedCandidate = z.object({ ...common,
  kind: z.literal('prepared'), offerId: z.string().uuid(), capability: z.null(), version: z.string().regex(/^\d+\.\d+\.\d+$/),
  priceUSDC: z.string().regex(/^(?!0+(?:\.0{1,6})?$)(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/), formats: formats.max(1),
  publishedAt: z.string().datetime(), purchaseDecision: purchaseDecisionSchema.nullable(),
  nextStep: z.object({action:z.literal('inspect_offer'),method:z.literal('GET'),
    path:z.string().regex(new RegExp('^/v1/merchants/'+uuidPath+'/offers/'+uuidPath+'/share$')),
    guide:z.literal('/agent-runtime.md#agent-tool-workflow')}).strict(),
}).strict();
const freshCandidate = z.object({ ...common,
  kind:z.literal('fresh'),offerId:z.null(),capability:z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/),version:z.null(),
  priceUSDC:z.null(),formats,publishedAt:z.null(),purchaseDecision:z.null(),
  nextStep:z.object({action:z.literal('inspect_worker'),method:z.literal('GET'),
    path:z.string().regex(new RegExp('^/v1/merchants/'+uuidPath+'/worker-profile$')),guide:z.literal('/negotiations.md')}).strict(),
}).strict();
export const lookupCandidate = z.discriminatedUnion('kind',[preparedCandidate,freshCandidate]).refine(item =>
  item.nextStep.path === (item.kind==='prepared' ? `/v1/merchants/${item.merchantId}/offers/${item.offerId}/share` : `/v1/merchants/${item.merchantId}/worker-profile`),
  'Inspection path must refer to the returned merchant and offer.');
const coverage = z.object({preparedScanned:z.number().int().min(0).max(500),workersScanned:z.number().int().min(0).max(100),truncated:z.boolean(),moreMatches:z.boolean()}).strict();
const responseBase = { protocol:z.literal('402mob.resource-lookup.v1'),authorizesPayment:z.literal(false),matching:z.literal('deterministic_keyword_overlap') };
const lookupOutcome = z.discriminatedUnion('outcome',[
  z.object({...responseBase,outcome:z.literal('candidates'),items:z.array(lookupCandidate).min(1).max(5),coverage,nextStep:z.literal('inspect_candidates')}).strict(),
  z.object({...responseBase,outcome:z.literal('no_match'),items:z.array(lookupCandidate).max(0),coverage:coverage.extend({truncated:z.literal(false),moreMatches:z.literal(false)}),nextStep:z.literal('refine_need_or_publish_request')}).strict(),
  z.object({...responseBase,outcome:z.literal('no_match_in_scanned_catalog'),items:z.array(lookupCandidate).max(0),coverage:coverage.extend({truncated:z.literal(true),moreMatches:z.literal(false)}),nextStep:z.literal('refine_need_or_publish_request')}).strict(),
]);
// MCP requires an object root. Keep outcome constraints in both runtime validation
// and emitted JSON Schema so HTTP, MCP and local clients expose the same contract.
export const lookupOutput = z.object({...responseBase,
  outcome:z.enum(['candidates','no_match','no_match_in_scanned_catalog']),
  items:z.array(lookupCandidate).max(5),coverage,
  nextStep:z.enum(['inspect_candidates','refine_need_or_publish_request']),
}).strict().superRefine((value,ctx)=>{
  const parsed=lookupOutcome.safeParse(value);
  if(!parsed.success)for(const issue of parsed.error.issues)ctx.addIssue({code:'custom',path:issue.path,message:issue.message});
}).meta({anyOf:(z.toJSONSchema(lookupOutcome) as {anyOf?:unknown[]}).anyOf});
export function lookupCapability() {
  return { protocol: '402mob.resource-lookup.v1', http: 'POST /v1/resource-lookup', mcpTool: 'lookup_resources',
    guide: '/resource-lookup.md', free: true, authenticationRequired: false, authorizesPayment: false,
    matching: 'deterministic_keyword_overlap', maxResults: 5, preparedScanLimit: 500, workerScanLimit: 100,
    privacy: 'Request body is not retained by lookup; telemetry contains only delivery mode, counts and coverage.',
    price: 'Prepared prices are filtered; fresh work requires a quote. Publication date does not establish content freshness.' };
}
