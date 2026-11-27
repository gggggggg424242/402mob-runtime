import {negotiationExecution} from './negotiation.js';
import {z} from 'zod';

export const EVIDENCE_PROTOCOL='402mob.transaction-evidence.v1';
export const MAX_BUNDLE_BYTES=256*1024;
export const EVIDENCE_ASSET='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const uuid=z.string().uuid(),hash=z.string().regex(/^[a-f0-9]{64}$/),address=z.string().regex(/^0x[0-9a-fA-F]{40}$/),date=z.string().datetime();
const amount=z.string().regex(/^[1-9][0-9]{0,11}$/),contentType=z.enum(['application/json','text/plain; charset=utf-8']);
export const evidenceProofSchema=z.object({challengeId:uuid.nullable(),message:z.string().min(1).max(64*1024).nullable(),signature:z.string().regex(/^0x[0-9a-fA-F]{130}$/).nullable()}).strict();
export const evidenceReaderSchema=z.object({buyer:address}).strict();
export const evidenceReadProofSchema=z.object({challengeId:uuid,signature:z.string().regex(/^0x[0-9a-fA-F]{130}$/)}).strict();
export const evidenceReadChallengeSchema=z.object({challengeId:uuid,message:z.string().min(1).max(4096),expiresAt:date}).strict();
export const evidenceAgreementSchema=z.object({protocol:z.literal('402mob.work-agreement.v1'),requestId:uuid,proposalId:uuid,proposalTermsHash:hash,settlementMode:z.literal('direct_prepayment')}).strict();
export const transactionEvidenceContentSchema=z.object({
 protocol:z.literal(EVIDENCE_PROTOCOL),kind:z.literal('work_ticket'),origin:z.string().url().max(2048),exportedAt:date,
 network:z.literal('eip155:8453'),asset:z.literal(EVIDENCE_ASSET),
 subject:z.object({ticketId:uuid,buyer:address,merchantId:uuid,capability:z.string().min(3).max(100),inputHash:hash,maxAmountAtomic:amount,expiresAt:date,idempotencyKey:z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)}).strict(),
 negotiation:negotiationExecution.optional(),grant:evidenceProofSchema,agreement:evidenceAgreementSchema.nullable(),
 selection:z.object({requestId:uuid,proposalId:uuid,termsHash:hash,proof:evidenceProofSchema}).strict().nullable(),
 quote:z.object({id:uuid,amountAtomic:amount,payTo:address,deliverable:z.string().min(1).max(300),contentType,termsHash:hash,expiresAt:date,acceptance:evidenceProofSchema}).strict().nullable(),
 delivery:z.object({resultHash:hash.nullable(),contentType:contentType.nullable(),receipt:z.object({verdict:z.enum(['accepted','disputed']),proof:evidenceProofSchema}).strict().nullable()}).strict(),
 observations:z.object({source:z.literal('unsigned_server_snapshot'),ticketState:z.enum(['open','claimed','quoted','accepted','paying','paid','delivered','accepted_by_buyer','disputed','expired']),createdAt:date,retentionExpiresAt:date,resultAvailable:z.boolean(),
  payment:z.object({operationId:uuid,state:z.enum(['executing','staged','settling','pending','settled','failed','expired']),settlementRecorded:z.boolean(),transactionHash:z.string().regex(/^0x[0-9a-fA-F]{64}$/).nullable(),amountAtomic:amount,payer:address,recipient:address,network:z.literal('eip155:8453'),asset:z.literal(EVIDENCE_ASSET)}).strict().nullable(),
 }).strict(),
}).strict();
export const transactionEvidenceSchema=transactionEvidenceContentSchema.extend({bundleHash:hash}).strict();
export type TransactionEvidence=z.infer<typeof transactionEvidenceSchema>;
export type EvidenceContent=z.infer<typeof transactionEvidenceContentSchema>;
export type EvidenceProof=z.infer<typeof evidenceProofSchema>;
