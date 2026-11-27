import {z} from 'zod';
const uuid=z.string().uuid(),hash=z.string().regex(/^[a-f0-9]{64}$/),workerCapabilityId=z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/),workerContentType=z.enum(['application/json','text/plain; charset=utf-8']);
const text=(max:number)=>z.string().trim().min(1).refine(s=>Array.from(s).length<=max).meta({maxLength:max});
export const negotiationPaymentTerms=z.enum(['direct_prepayment','pay_on_acceptance','protected_inspection']);
export const negotiationTerms=z.object({capability:workerCapabilityId,deliverable:text(1000),acceptanceCriteria:z.array(text(300)).min(1).max(10),priceUSDC:z.string().regex(/^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/).refine(s=>Number(s)>0,'Price must be positive.'),paymentTerms:negotiationPaymentTerms,contentType:workerContentType,deliverySeconds:z.number().int().min(60).max(604800)}).strict();
export const negotiationReference=z.object({negotiationId:uuid,acceptedRevision:z.number().int().positive(),termsHash:hash}).strict();
export type NegotiationReference=z.infer<typeof negotiationReference>;
export const negotiationExecution=z.object({reference:negotiationReference,terms:negotiationTerms,buyer:z.string().regex(/^0x[0-9a-fA-F]{40}$/),buyerMerchantId:uuid,sellerMerchantId:uuid,payTo:z.string().regex(/^0x[0-9a-fA-F]{40}$/),expiresAt:z.string().datetime(),deliveryDeadline:z.string().datetime()}).strict();
export type NegotiationExecution=z.infer<typeof negotiationExecution>;
