import {evidenceReaderSchema,evidenceReadProofSchema,evidenceReadChallengeSchema,MAX_BUNDLE_BYTES,type TransactionEvidence} from './schema.js';
import {evidenceCanonical,evidenceHash,parseEvidenceBundle} from './core.js';
import {recordReadSchema,recordExportSchema,parseRecordEvidence,MAX_RECORD_BYTES,type RecordKind} from './records.js';

export function recordEvidenceReadMessage(origin:string,kind:RecordKind,id:string,wallet:string,challengeId:string,expiresAt:string):string {
 return ['402Mob private transaction record evidence read',`Origin: ${origin}`,`Kind: ${kind}`,`Subject: ${id}`,`Wallet: ${wallet.toLowerCase()}`,'Scope: retained_transaction_records',`Challenge: ${challengeId}`,`Expires: ${expiresAt}`,'Read retained participant proofs and observations only. No payment, funding, grant, receipt, dispute action, refund or settlement is authorized.'].join('\n');
}

export function evidenceReadMessage(origin:string,ticketId:string,buyer:string,challengeId:string,expiresAt:string):string {
 return ['402Mob private transaction evidence read',`Origin: ${origin}`,`Ticket: ${ticketId}`,`Buyer: ${buyer.toLowerCase()}`,`Challenge: ${challengeId}`,`Expires: ${expiresAt}`,'Read retained authorization proofs and server observations only. No payment, grant, receipt, refund or dispute action is authorized.'].join('\n');
}
export class TransactionEvidenceError extends Error {
 constructor(public readonly status:number,public readonly code:string,message:string){super(message);this.name='TransactionEvidenceError';}
}
export class TransactionEvidenceClient {
 private readonly origin:string;private readonly fetcher:typeof fetch;private readonly apiKey:string|undefined;
 constructor(options:{baseUrl:string;apiKey?:string;fetch?:typeof fetch}){
  const url=new URL(options.baseUrl);
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw new TypeError('Use an HTTPS service origin (HTTP is permitted only on loopback).');
  this.origin=url.origin;this.fetcher=options.fetch??globalThis.fetch;this.apiKey=options.apiKey;
 }
 private id(id:string){if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new TypeError('ticketId must be a UUID');return id;}
 private async request(path:string,body:unknown,merchant=false):Promise<unknown>{
  if(merchant&&!this.apiKey)throw new TypeError('A merchant:work credential is required.');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
  try {
   const response=await this.fetcher(this.origin+path,{method:body===undefined?'GET':'POST',redirect:'error',signal:controller.signal,headers:{Accept:'application/json',...(body===undefined?{}:{'Content-Type':'application/json'}),...(merchant?{Authorization:'Bearer '+this.apiKey}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
   if(!response.body)throw new TransactionEvidenceError(response.status,'invalid_response','Evidence response has no body.');
   const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;
   try {while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.length;if(size>(path.startsWith('/v1/transaction-evidence/')?MAX_RECORD_BYTES:MAX_BUNDLE_BYTES)){await reader.cancel();throw new TransactionEvidenceError(response.status,'invalid_response','Evidence response exceeds the size limit.');}parts.push(chunk.value);}}finally{reader.releaseLock();}
   let data:unknown;try{data=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{throw new TransactionEvidenceError(response.status,'invalid_response','Evidence response is not JSON.');}
   if(!response.ok){const code=data&&typeof data==='object'&&'error' in data&&typeof data.error==='string'?data.error:'http_error';throw new TransactionEvidenceError(response.status,code,'Evidence request was rejected. No payment was attempted.');}
   return data;
  }finally{clearTimeout(timer);}
 }
 async createBuyerReadChallenge(ticketId:string,buyer:string){
  const body=evidenceReaderSchema.parse({buyer}),id=this.id(ticketId),data=evidenceReadChallengeSchema.parse(await this.request(`/v1/work-tickets/${id}/evidence-challenges`,body));
  if(data.message!==evidenceReadMessage(this.origin,id,buyer,data.challengeId,data.expiresAt))throw new TransactionEvidenceError(200,'invalid_response','Evidence read challenge does not match the requested read.');
  return data;
 }
 private bundle(value:unknown,id:string,buyer?:string):TransactionEvidence {
  const b=parseEvidenceBundle(value),{bundleHash,...content}=b;
  if(b.origin!==this.origin||b.subject.ticketId!==id||(buyer!==undefined&&b.subject.buyer.toLowerCase()!==buyer.toLowerCase())||evidenceHash(evidenceCanonical(content))!==bundleHash)throw new TransactionEvidenceError(200,'invalid_response','Evidence bundle context or hash does not match.');
  return b;
 }
 async readBuyerEvidence(ticketId:string,buyer:string,proof:{challengeId:string;signature:string}):Promise<TransactionEvidence>{
  const id=this.id(ticketId);evidenceReaderSchema.parse({buyer});
  return this.bundle(await this.request(`/v1/work-tickets/${id}/evidence`,evidenceReadProofSchema.parse(proof)),id,buyer);
 }
 async readMerchantEvidence(ticketId:string):Promise<TransactionEvidence>{const id=this.id(ticketId);return this.bundle(await this.request(`/v1/agent/work-tickets/${id}/evidence`,undefined,true),id);}
 async createRecordReadChallenge(kind:RecordKind,id:string,wallet:string){
  const body=recordReadSchema.parse({kind,id,wallet}),data=evidenceReadChallengeSchema.parse(await this.request('/v1/transaction-evidence/challenges',body));
  if(data.message!==recordEvidenceReadMessage(this.origin,kind,id,wallet,data.challengeId,data.expiresAt))throw new TransactionEvidenceError(200,'invalid_response','Read challenge does not match the requested scope.');
  return data;
 }
 async readRecordEvidence(kind:RecordKind,id:string,proof:{challengeId:string;signature:string}){
  const b=parseRecordEvidence(await this.request('/v1/transaction-evidence/exports',recordExportSchema.parse({kind,id,...proof}))),{bundleHash,...content}=b;
  if(b.origin!==this.origin||b.kind!==kind||('operationId' in b.subject?b.subject.operationId:b.subject.jobId)!==id||evidenceHash(evidenceCanonical(content))!==bundleHash)throw new TransactionEvidenceError(200,'invalid_response','Evidence context or hash does not match.');
  return b;
 }
}
