import {z} from 'zod';
import {evidenceCanonical as canonical} from './core.js';
const text=(max:number)=>z.string().trim().min(1).refine(v=>Array.from(v).length<=max,`Use at most ${max} Unicode code points.`).meta({maxLength:max});
const https=z.string().url().max(2048).refine(value=>{const u=new URL(value);return value.startsWith('https://')&&!/[\s#]/u.test(value)&&u.protocol==='https:'&&!u.username&&!u.password&&!u.hash;},'Use an HTTPS URL without credentials or a fragment.');
export const purchaseDecisionSchema=z.object({
  protocol:z.literal('402mob.purchase-decision.v1'),
  intendedUse:text(500),
  resultSchema:z.object({uri:https,version:z.string().regex(/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict().nullable(),
  coverage:z.object({asOf:z.string().datetime(),from:z.string().datetime().optional(),through:z.string().datetime().optional()}).strict().superRefine((c,ctx)=>{
    if((c.from===undefined)!==(c.through===undefined))ctx.addIssue({code:'custom',message:'Provide both coverage from and through, or neither.'});
    if(c.from&&c.through&&Date.parse(c.from)>Date.parse(c.through))ctx.addIssue({code:'custom',path:['through'],message:'Coverage through must not precede from.'});
  }),
  limitations:z.array(text(300)).min(1).max(8),
  reuseTerms:text(3000),
  publicSample:text(1024).optional(),
}).strict().refine(v=>Buffer.byteLength(canonical(v),'utf8')<=8192,'Purchase decision metadata must fit 8 KiB of canonical UTF-8 JSON.');
export type PurchaseDecision=z.infer<typeof purchaseDecisionSchema>;

const wallet=z.string().regex(/^0x[0-9a-fA-F]{40}$/),digest=z.string().regex(/^[a-f0-9]{64}$/);
export const evidenceOfferTermsSchema=z.object({
 schema:z.literal('402mob.offer-terms.v1'),merchantId:z.string().uuid(),offerId:z.string().uuid(),
 version:z.string().regex(/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/),
 title:text(100),description:text(300),payee:wallet,network:z.literal('eip155:8453'),asset:wallet,
 amountAtomic:z.string().regex(/^[1-9][0-9]{0,11}$/),contentType:z.enum(['application/json','text/plain']),
 artifact:z.object({algorithm:z.literal('sha256-private-proof-v1'),commitment:digest,sizeUpperBound:z.number().int().min(1024).max(48*1024).multipleOf(1024)}).strict(),
 purchaseDecision:purchaseDecisionSchema,
}).strict();
