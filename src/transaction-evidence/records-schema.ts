import {z} from 'zod';
import {EVIDENCE_ASSET} from './schema.js';
export const digest=z.string().regex(/^[a-f0-9]{64}$/),hexDigest=z.string().regex(/^0x[a-f0-9]{64}$/),wallet=z.string().regex(/^0x[0-9a-fA-F]{40}$/),signature=z.string().regex(/^0x[0-9a-fA-F]{130}$/);
export const transactionHashSchema=z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const seconds=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),amount=z.string().regex(/^[1-9][0-9]{0,11}$/),date=z.string().datetime();
export const recordKindSchema=z.enum(['operation','protected_json','protected_inspection']);
export const recordIdSchema=z.union([z.string().uuid(),hexDigest]);
const uuid=z.string().uuid();
const {$schema:_uuidSchema,...uuidJson}=z.toJSONSchema(uuid);
const {$schema:_hexSchema,...hexJson}=z.toJSONSchema(hexDigest);
const recordReferenceConstraint={allOf:[{oneOf:[
 {type:'object',properties:{kind:{const:'operation'},id:uuidJson}},
 {type:'object',properties:{kind:{enum:['protected_json','protected_inspection']},id:hexJson}},
]}]};
const correctRecordId=(r:{kind:z.infer<typeof recordKindSchema>;id:string})=>(r.kind==='operation'?uuid:hexDigest).safeParse(r.id).success;
export const recordReadSchema=z.object({kind:recordKindSchema,id:recordIdSchema,wallet}).strict().refine(correctRecordId,{path:['id'],message:'Use a UUID for operations or lowercase bytes32 for protected jobs.'}).meta(recordReferenceConstraint);
export const recordExportSchema=z.object({kind:recordKindSchema,id:recordIdSchema,challengeId:uuid,signature}).strict().refine(correctRecordId,{path:['id'],message:'Use a UUID for operations or lowercase bytes32 for protected jobs.'}).meta(recordReferenceConstraint);
export const signedRecordSchema=z.object({message:z.string().min(1).max(20000),signature}).strict();
const complaintBinding=z.object({payer:wallet,recipient:wallet,requestHash:digest,workTicketId:z.string().uuid().nullable(),quoteTermsHash:digest.nullable(),resultHashAtOpen:digest.nullable(),transaction:transactionHashSchema.nullable(),amountAtomic:amount,asset:wallet,network:z.literal('eip155:8453')}).strict();
const complaintFields={wallet,expectedRevision:z.number().int().min(0).max(32),binding:complaintBinding,detail:z.string().min(1).refine(s=>s.trim()===s&&Array.from(s).length<=2000),evidenceHashes:z.array(digest).max(8)};
export const complaintStatementSchema=z.discriminatedUnion('action',[
 z.object({...complaintFields,action:z.literal('open'),expectedRevision:z.literal(0),reason:z.enum(['not_delivered','unreadable','terms_mismatch'])}).strict(),
 z.object({...complaintFields,action:z.literal('respond')}).strict(),
 z.object({...complaintFields,action:z.literal('close'),outcome:z.enum(['resolved','unresolved'])}).strict(),
]);
export const protectedTermsSchema=z.object({buyer:wallet,seller:wallet,amount,workHash:hexDigest,deliveryDeadline:seconds,evaluationPeriod:seconds,correctionPeriod:seconds,resolutionDeadline:seconds,reviewPeriod:seconds,appealPeriod:seconds,appealVerifier:wallet,fallbackVerifier:wallet,appealOriginHash:hexDigest,fallbackOriginHash:hexDigest,verifierHash:hexDigest,nonce:hexDigest}).strict();
export const protectedJobSchema=z.object({terms:protectedTermsSchema,state:z.number().int().min(1).max(8),resultHash:hexDigest,attempt:z.number().int().min(0).max(2),evaluationUntil:seconds,correctionUntil:seconds,fallbackUntil:seconds,buyerReceived:z.boolean(),outcome:z.number().int().min(0).max(8),reviewUntil:seconds,appealUntil:seconds,appealUsed:z.boolean(),reason:z.number().int().min(0).max(255),evidenceHash:hexDigest}).strict();
const common={protocol:z.literal('402mob.transaction-evidence.v2'),origin:z.string().url().max(2048),exportedAt:date,network:z.literal('eip155:8453'),asset:z.literal(EVIDENCE_ASSET),source:z.literal('unsigned_server_snapshot')};
export const operationContentSchema=z.object({...common,kind:z.literal('operation'),
 subject:z.object({operationId:z.string().uuid(),buyer:wallet,seller:wallet,route:z.string().min(1).max(2048),requestHash:digest,amountAtomic:amount}).strict(),
 payment:z.object({state:z.enum(['executing','staged','settling','pending','settled','failed','expired']),transactionHash:transactionHashSchema.nullable(),settlementRecorded:z.boolean(),createdAt:date,retentionExpiresAt:date}).strict(),
 offer:z.object({merchantId:z.string().uuid(),offerId:z.string().uuid(),terms:z.object({document:z.string().min(1).max(20000),hash:digest}).strict().nullable()}).strict().nullable(),
 delivery:z.object({resultHash:digest.nullable(),contentType:z.string().max(128).nullable(),receipts:z.array(signedRecordSchema).max(100)}).strict(),
 complaint:z.object({availability:z.enum(['absent','expired','retained']),events:z.array(signedRecordSchema).max(32)}).strict(),
}).strict();
export const protectedContentSchema=z.object({...common,kind:z.enum(['protected_json','protected_inspection']),
 subject:z.object({jobId:hexDigest,contract:wallet,buyer:wallet,seller:wallet}).strict(),
 snapshot:z.object({observedAtSeconds:seconds,job:protectedJobSchema}).strict(),
 candidates:z.array(z.object({attempt:z.number().int().min(1).max(2),resultHash:hexDigest,signature,replicaA:signature.nullable(),replicaB:signature.nullable()}).strict()).max(2),
 // These records are not retained by the source services. Never reconstruct signatures.
 unretainedProofs:z.tuple([z.literal('funding_authorization'),z.literal('buyer_acceptance'),z.literal('verdicts'),z.literal('appeals')]),
}).strict();
export const recordContentSchema=z.union([operationContentSchema,protectedContentSchema]);
export const recordEvidenceSchema=z.union([operationContentSchema.extend({bundleHash:digest}).strict(),protectedContentSchema.extend({bundleHash:digest}).strict()]);
export type RecordContent=z.infer<typeof recordContentSchema>;
export type RecordEvidence=z.infer<typeof recordEvidenceSchema>;
export type RecordKind=z.infer<typeof recordKindSchema>;
export interface RecordExpectation {origin:string;kind:RecordKind;id:string;buyer:string;seller:string;contract?:string|undefined;bundleHash?:string|undefined;resultBytes?:Uint8Array;offerTermsHash?:string|undefined;artifactProof?:string|undefined}

export const verificationReportSchema=z.object({
 protocol:z.literal('402mob.transaction-evidence-report.v1'),outcome:z.enum(['invalid','incomplete','checked']),
 checks:z.array(z.object({code:z.string().min(1).max(128),status:z.enum(['verified','invalid','missing','not_applicable']),detail:z.string().min(1).max(2000)}).strict()).max(256),
 chainVerification:z.literal('not_performed'),qualityAssessment:z.literal('not_performed'),snapshotAuthenticity:z.literal('not_proven'),
}).strict();
