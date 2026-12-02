import {closeSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,unlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {canonical,requireThat} from './common.js';
import {readPrivateJson,writeNewPrivate} from './store.js';
import {ObserverConnections} from './observer-connections.js';
import type {BuyerRuntime} from './buyer.js';
function exists(path:string){try{lstatSync(path);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}}
/** Owner-only file export. The input's UUID identifies the grant across response loss and retries. */
export function exportObserver(runtime:BuyerRuntime,delegationId:string,input:unknown,destination:string,gateway?:string){
 const path=resolve(destination),directory=dirname(path);mkdirSync(directory,{recursive:true,mode:0o700});
 const info=lstatSync(directory);requireThat(info.isDirectory()&&!info.isSymbolicLink()&&info.uid===process.getuid?.()&&(info.mode&0o077)===0,'unsafe_connection_directory');
 const connection=new ObserverConnections(runtime).grant(delegationId,input,gateway);
 if(exists(path))requireThat(canonical(readPrivateJson(path))===canonical(connection),'connection_export_conflict');
 else {const temp=join(directory,'.observer-'+randomUUID()+'.tmp');try{
  writeNewPrivate(temp,connection);try{linkSync(temp,path);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;requireThat(canonical(readPrivateJson(path))===canonical(connection),'connection_export_conflict');}
 }finally{if(exists(temp))unlinkSync(temp);}}
 const fd=openSync(directory,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
 return {delegationId,connectionId:connection.connectionId,role:connection.role,credentialFile:path,scope:connection.scope,expiresAt:connection.expiresAt};
}
