import {constants,mkdirSync,lstatSync,openSync,fstatSync,readFileSync,writeFileSync,fsyncSync,closeSync,linkSync,unlinkSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {purchaseResultManifest,verifiedPurchaseBytes} from './result-retrieval.js';
import {requireThat,uuid} from './common.js';
/** Filesystem destination belongs to the host, never the merchant or remote tool arguments. */
export async function retrieveAndSave(call:(name:string,input:{id:string})=>Promise<unknown>,id:string,directory:string){
 uuid.parse(id);
 const m=purchaseResultManifest.parse(await call('retrieve_purchase_result',{id}));
 requireThat(m.taskId===id&&m.retrieval.arguments.id===id,'purchase_result_identity_mismatch');
 const {view:v,bytes}=verifiedPurchaseBytes(await call('get_task_result',{id}));
 requireThat(v.id===id&&v.merchantId===m.merchantId&&v.operationId===m.operationId&&v.transaction===m.transaction&&v.resultHash===m.sha256&&bytes.length===m.bytes,'purchase_result_identity_mismatch');
 const root=resolve(directory);try{mkdirSync(root,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
 const info=lstatSync(root);requireThat(info.isDirectory()&&!info.isSymbolicLink()&&info.uid===process.getuid?.()&&(info.mode&0o077)===0,'unsafe_result_directory');
 const path=join(root,`${id}-${m.sha256}.result`),temp=join(root,`.result-${randomUUID()}.tmp`);
 let reused=false;
 const fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{writeFileSync(fd,bytes);fsyncSync(fd);}catch(e){unlinkSync(temp);throw e;}finally{closeSync(fd);}
 try{try{linkSync(temp,path);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;reused=true;}}finally{unlinkSync(temp);}
 const saved=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const s=fstatSync(saved);requireThat(s.isFile()&&s.uid===process.getuid?.()&&(s.mode&0o077)===0&&s.size===bytes.length&&s.nlink===1,'unsafe_result_file');requireThat(readFileSync(saved).equals(bytes),'purchase_result_file_conflict');}finally{closeSync(saved);}
 const dir=openSync(root,constants.O_RDONLY);try{fsyncSync(dir);}finally{closeSync(dir);}
 return {taskId:id,merchantId:v.merchantId,offerId:v.offerId??null,path,sha256:m.sha256,bytes:m.bytes,contentType:m.contentType,operationId:m.operationId,transaction:m.transaction,payment:m.payment,verification:m.verification,receiptRecorded:m.receiptRecorded,reused};
}
