import { z } from 'zod';
import { getAddress, hashTypedData, isAddress, type Address, type Hex, type TypedData } from 'viem';
import { HttpError } from './errors.js';
import { VERIFIER_HASH } from './protected-verifier.js';
export {PROTECTED_BODY_BYTES,PROTECTED_MAX_OPEN_JOBS,boundedJson,contentHash,prepareTask,taskSchema,rulesSchema,type JsonTask} from './protected-json.js';
export {VERIFIER_HASH};
export const hexHash=z.string().regex(/^0x[0-9a-f]{64}$/);
export const walletAddress=z.string().regex(/^0x(?!0{40}$)[0-9a-fA-F]{40}$/).refine(v=>isAddress(v,{strict:false}),'Nonzero EVM address required');
export const signatureSchema=z.string().regex(/^0x[0-9a-fA-F]{130}$/);
const seconds=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const termsSchema=z.object({buyer:walletAddress,seller:walletAddress,amount:z.string().regex(/^(?:[1-9][0-9]{0,7}|100000000)$/),workHash:hexHash,deliveryDeadline:seconds,evaluationPeriod:z.number().int().min(300).max(86400),correctionPeriod:z.number().int().min(300).max(86400),resolutionDeadline:seconds,reviewPeriod:z.number().int().min(300).max(86400),appealPeriod:z.number().int().min(300).max(86400),appealVerifier:walletAddress,fallbackVerifier:walletAddress,appealOriginHash:hexHash,fallbackOriginHash:hexHash,verifierHash:z.literal(VERIFIER_HASH),nonce:hexHash}).strict();
export type Terms=Omit<z.infer<typeof termsSchema>,'verifierHash'>&{verifierHash:Hex};
export const termsTypes={Terms:[{name:'buyer',type:'address'},{name:'seller',type:'address'},{name:'amount',type:'uint256'},{name:'workHash',type:'bytes32'},{name:'deliveryDeadline',type:'uint256'},{name:'evaluationPeriod',type:'uint256'},{name:'correctionPeriod',type:'uint256'},{name:'resolutionDeadline',type:'uint256'},{name:'reviewPeriod',type:'uint256'},{name:'appealPeriod',type:'uint256'},{name:'appealVerifier',type:'address'},{name:'fallbackVerifier',type:'address'},{name:'appealOriginHash',type:'bytes32'},{name:'fallbackOriginHash',type:'bytes32'},{name:'verifierHash',type:'bytes32'},{name:'nonce',type:'bytes32'}]} as const;
const identity=[{name:'jobId',type:'bytes32'},{name:'attempt',type:'uint256'},{name:'resultHash',type:'bytes32'}] as const;
const challengeFields=[...identity,{name:'reason',type:'uint8'},{name:'evidenceHash',type:'bytes32'}] as const;
export const actionTypes={Candidate:identity,Verdict:[...identity,{name:'valid',type:'bool'}],Accept:identity,Receipt:identity,Replica:[...identity,{name:'retainedUntil',type:'uint256'}],Challenge:challengeFields,Appeal:[...challengeFields,{name:'round',type:'uint8'},{name:'valid',type:'bool'}]} as const;
const actionTypeSets:Record<keyof typeof actionTypes,TypedData>={
 Receipt:{Receipt:actionTypes.Receipt},Replica:{Replica:actionTypes.Replica},Candidate:{Candidate:actionTypes.Candidate},Verdict:{Verdict:actionTypes.Verdict},Accept:{Accept:actionTypes.Accept},Challenge:{Challenge:actionTypes.Challenge},Appeal:{Appeal:actionTypes.Appeal},
};
export const domain=(contract:Address)=>({name:'402Mob Protected Work',version:'3',chainId:8453,verifyingContract:contract});
export const typedTerms=(contract:Address,t:Terms)=>({domain:domain(contract),types:termsTypes,primaryType:'Terms' as const,message:{...t,buyer:getAddress(t.buyer),seller:getAddress(t.seller),appealVerifier:getAddress(t.appealVerifier),fallbackVerifier:getAddress(t.fallbackVerifier),appealOriginHash:t.appealOriginHash as Hex,fallbackOriginHash:t.fallbackOriginHash as Hex,workHash:t.workHash as Hex,nonce:t.nonce as Hex,amount:BigInt(t.amount),deliveryDeadline:BigInt(t.deliveryDeadline),evaluationPeriod:BigInt(t.evaluationPeriod),correctionPeriod:BigInt(t.correctionPeriod),resolutionDeadline:BigInt(t.resolutionDeadline),reviewPeriod:BigInt(t.reviewPeriod),appealPeriod:BigInt(t.appealPeriod)}});
export const jobId=(contract:Address,t:Terms)=>hashTypedData(typedTerms(contract,t));
export function actionData<K extends keyof typeof actionTypes>(contract:Address,kind:K,id:Hex,attempt:number,resultHash:Hex,extra:{round?:number;retainedUntil?:number;valid?:boolean;reason?:number;evidenceHash?:Hex}={}) {
 return {domain:domain(contract),types:actionTypeSets[kind],primaryType:kind,message:{jobId:id,attempt,resultHash,...extra}};
}
export const states=['unknown','funded','submitted','rejected','review','challenged','approved','completed','refunded'] as const;
export type JobState=typeof states[number];
export const outcomes=['none','buyer_accepted','review_elapsed','appeal_approved','verifier_rejected','no_submission','evaluation_timeout','uncorrected_rejection','verifiers_unavailable'] as const;
export const consentTypes={VerifierConsent:[{name:'jobId',type:'bytes32'},{name:'role',type:'uint8'},{name:'validUntil',type:'uint256'},{name:'feeAtomic',type:'uint256'}]} as const;
export const consentData=(contract:Address,id:Hex,role:number,validUntil:number)=>({domain:domain(contract),types:consentTypes,primaryType:'VerifierConsent' as const,message:{jobId:id,role,validUntil:BigInt(validUntil),feeAtomic:0n}});
export function checkTerms(t:Terms,now:number,contract:Address,evaluator:Address):void {
 const parties=[t.buyer,t.seller,t.appealVerifier,t.fallbackVerifier,evaluator,contract].map(x=>x.toLowerCase());
 if(new Set(parties).size!==parties.length||[t.workHash,t.appealOriginHash,t.fallbackOriginHash].some(h=>/^0x0{64}$/.test(h))||t.appealOriginHash===t.fallbackOriginHash)throw new HttpError(400,'invalid_terms','All parties and verifier origins must be distinct, with nonzero commitments.');
 if(t.deliveryDeadline<=now||t.deliveryDeadline>now+7*86400||t.resolutionDeadline<t.deliveryDeadline+2*t.evaluationPeriod+t.correctionPeriod+t.reviewPeriod+2*t.appealPeriod+60||t.resolutionDeadline>t.deliveryDeadline+7*86400)throw new HttpError(400,'invalid_deadlines','Allow two evaluations, correction, review, two appeal windows and 60 seconds after delivery; resolution at most 7 days after delivery.');
}
