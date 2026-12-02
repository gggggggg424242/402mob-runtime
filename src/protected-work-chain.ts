import { encodeFunctionData, erc20Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Toolkit } from './toolkit.js';
import { USDC } from './payments.js';
import { HttpError } from './errors.js';
import { protectedWorkAbi } from './protected-work-abi.js';
import { domain, typedTerms, VERIFIER_HASH, type Terms } from './protected-work-core.js';
export interface ChainJob { terms:Terms; state:number; resultHash:Hex; attempt:number; evaluationUntil:number; correctionUntil:number; fallbackUntil:number; buyerReceived:boolean; outcome:number; reviewUntil:number; appealUntil:number; appealUsed:boolean; reason:number; evidenceHash:Hex }
export interface ChainSnapshot { job:ChainJob; now:number }
export interface ProtectedChain { ready():Promise<number>; snapshot(id:Hex):Promise<ChainSnapshot> }
function configurationCheck(client:Toolkit['payments']['chain'],contract:Address,expectedEvaluator?:Address,expectedHash:Hex=VERIFIER_HASH) {
 async function ready(){
  const [chainId,token,signer,block,eip712,hash]=await Promise.all([client.getChainId(),client.readContract({address:contract,abi:protectedWorkAbi,functionName:'token'}),client.readContract({address:contract,abi:protectedWorkAbi,functionName:'evaluator'}),client.getBlock(),client.readContract({address:contract,abi:protectedWorkAbi,functionName:'eip712Domain'}),client.readContract({address:contract,abi:protectedWorkAbi,functionName:'verifierHash'})]);
  if(chainId!==8453||token.toLowerCase()!==USDC.toLowerCase()||(expectedEvaluator&&signer.toLowerCase()!==expectedEvaluator.toLowerCase())||hash!==expectedHash||eip712[1]!==domain(contract).name||eip712[2]!=='3'||eip712[3]!==8453n||eip712[4].toLowerCase()!==contract.toLowerCase())throw new HttpError(503,'protected_configuration_mismatch','Contract network, token, v3 domain, verifier hash or evaluator does not match configuration.');
  return Number(block.timestamp);
 }
 return {ready};
}
export function protectedChainAtDepth(client:Toolkit['payments']['chain'],contract:Address,confirmations:bigint,expectedEvaluator?:Address,expectedHash:Hex=VERIFIER_HASH):ProtectedChain {
 const base=configurationCheck(client,contract,expectedEvaluator,expectedHash);
 return {ready:base.ready,async snapshot(id){
  await base.ready();const head=await client.getBlock(),stable=head.number-confirmations+1n;
  if(stable<0n)throw new HttpError(409,'confirmation_pending','Waiting for confirmation depth.');
  const read=(blockNumber:bigint)=>client.readContract({address:contract,abi:protectedWorkAbi,functionName:'getJob',args:[id],blockNumber});
  const [confirmed,current]=await Promise.all([read(stable),read(head.number)]);
  const encoded=(v:unknown)=>JSON.stringify(v,(_k,x)=>typeof x==='bigint'?x.toString():x);
  if(encoded(confirmed)!==encoded(current))throw new HttpError(409,'confirmation_pending','A state transition is awaiting confirmation.');
  if(confirmed.state===0)throw new HttpError(404,'protected_job_not_found','No confirmed funded job exists at this contract.');
  const t=confirmed.terms;
  if(t.verifierHash!==expectedHash)throw new HttpError(409,'verifier_mismatch','This job uses a different verifier specification.');
  return {now:Number(head.timestamp),job:{...confirmed,attempt:Number(confirmed.attempt),evaluationUntil:Number(confirmed.evaluationUntil),correctionUntil:Number(confirmed.correctionUntil),fallbackUntil:Number(confirmed.fallbackUntil),reviewUntil:Number(confirmed.reviewUntil),appealUntil:Number(confirmed.appealUntil),terms:{...t,verifierHash:expectedHash,amount:t.amount.toString(),deliveryDeadline:Number(t.deliveryDeadline),evaluationPeriod:Number(t.evaluationPeriod),correctionPeriod:Number(t.correctionPeriod),resolutionDeadline:Number(t.resolutionDeadline),reviewPeriod:Number(t.reviewPeriod),appealPeriod:Number(t.appealPeriod)}}};
 }};
}
export const protectedChain=(toolkit:Toolkit)=>protectedChainAtDepth(toolkit.payments.chain,toolkit.config.protectedWorkContract!,toolkit.config.confirmations,privateKeyToAccount(toolkit.config.protectedWorkEvaluatorKey!).address);
export interface UnsignedProtectedTransaction {chainId:8453;to:Address;data:Hex;value:'0';from?:string}
export function transaction(to:Address,data:Hex,from?:string):UnsignedProtectedTransaction{return {chainId:8453,to,data,value:'0',...(from?{from}:{})};}
export function fundingTransactions(contract:Address,t:Terms,signature:Hex,consentUntil:number,appealConsent:Hex,fallbackConsent:Hex){return [transaction(USDC,encodeFunctionData({abi:erc20Abi,functionName:'approve',args:[contract,BigInt(t.amount)]}),t.buyer),transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'fund',args:[typedTerms(contract,t).message,signature,BigInt(consentUntil),appealConsent,fallbackConsent]}),t.buyer)];}
export const refundTransaction=(contract:Address,id:Hex)=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'claimRefund',args:[id]}));
export const finalizeTransaction=(contract:Address,id:Hex)=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'finalize',args:[id]}));
export const submissionTransaction=(contract:Address,id:Hex,attempt:number,hash:Hex,signature:Hex)=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'submit',args:[id,BigInt(attempt),hash,signature]}));
export const evaluationTransaction=(contract:Address,id:Hex,valid:boolean,signature:Hex,replicaA:Hex='0x',replicaB:Hex='0x')=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'evaluate',args:[id,valid,signature,replicaA,replicaB]}));
export const acceptTransaction=(contract:Address,id:Hex,signature:Hex)=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'accept',args:[id,signature]}));
export const challengeTransaction=(contract:Address,id:Hex,reason:number,evidenceHash:Hex,signature:Hex)=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'challenge',args:[id,reason,evidenceHash,signature]}));
export const appealTransaction=(contract:Address,id:Hex,round:number,valid:boolean,signature:Hex,replicaA:Hex='0x',replicaB:Hex='0x')=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'resolveAppeal',args:[id,round,valid,signature,replicaA,replicaB]}));
export const refundable=(s:ChainSnapshot)=>s.job.state===5?s.now>=s.job.fallbackUntil:[1,2,3].includes(s.job.state)&&s.now>=s.job.terms.resolutionDeadline;
export const payable=(s:ChainSnapshot)=>s.job.state===6||(s.job.state===4&&s.now>=s.job.reviewUntil);

export const receiptTransaction=(contract:Address,id:Hex,signature:Hex)=>transaction(contract,encodeFunctionData({abi:protectedWorkAbi,functionName:'recordReceipt',args:[id,signature]}));
