import { z } from 'zod';
import type { Hex } from 'viem';
import { canonical, sha256 } from './crypto.js';
import { HttpError } from './errors.js';

export const PROTECTED_BODY_BYTES=64*1024;
export const PROTECTED_MAX_OPEN_JOBS=100;
export const rulesSchema = z.object({
  version:z.literal('json-conversion-v1'),
  fields:z.array(z.object({
    output:z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/).refine(v=>!['constructor','prototype','__proto__'].includes(v)),
    source:z.string().max(512).regex(/^(?:\/(?:[^~]|~[01])*)?$/),
    type:z.enum(['string','number','boolean']),convert:z.boolean(),
  }).strict()).min(1).max(32).refine(v=>new Set(v.map(f=>f.output)).size===v.length,'Output fields must be unique'),
}).strict();
export const taskSchema=z.object({input:z.unknown().refine(v=>v!==undefined,'input is required'),rules:rulesSchema}).strict();
export type JsonTask=z.infer<typeof taskSchema>;
// Deliberately bounded JSON, not executable schemas, JSONPath, URLs or arbitrary code.
export function boundedJson(value:unknown):void {
  let nodes=0;
  function visit(v:unknown,depth:number):void {
    if(depth>16||++nodes>4096)throw new HttpError(400,'json_limit','JSON is limited to depth 16 and 4096 values.');
    if(v===null||typeof v==='string'||typeof v==='boolean')return;
    if(typeof v==='number'&&Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v)))return;
    if(Array.isArray(v)){for(const item of v)visit(item,depth+1);return;}
    if(v&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype){for(const item of Object.values(v))visit(item,depth+1);return;}
    throw new HttpError(400,'invalid_json','Only JSON values with finite, safe-range numbers are supported.');
  }
  visit(value,0);
  if(Buffer.byteLength(canonical(value))>24*1024)throw new HttpError(400,'json_limit','Each input or result is limited to 24 KiB.');
}
export const contentHash=(v:unknown):Hex=>`0x${sha256(canonical(v))}`;
export function prepareTask(raw:unknown):{task:JsonTask;workHash:Hex;expected:Record<string,string|number|boolean>} {
  const task=taskSchema.parse(raw);boundedJson(task.input);
  const expected:Record<string,string|number|boolean>={};
  for(const field of task.rules.fields){
    let value:unknown=task.input;
    const parts=field.source===''?[]:field.source.slice(1).split('/').map(p=>p.replace(/~1/g,'/').replace(/~0/g,'~'));
    if(parts.length>16)throw new HttpError(400,'invalid_mapping','JSON pointers are limited to 16 segments.');
    for(const part of parts){
      if(value===null||typeof value!=='object'||!Object.hasOwn(value,part)||(Array.isArray(value)&&!/^(0|[1-9][0-9]*)$/.test(part)))throw new HttpError(400,'invalid_mapping',`Source for output ${field.output} does not exist.`);
      value=(value as Record<string,unknown>)[part];
    }
    if(typeof value!==field.type&&field.convert){
      if(field.type==='string'&&(typeof value==='number'||typeof value==='boolean'))value=String(value);
      else if(field.type==='number'&&typeof value==='string'&&/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(value))value=Number(value);
      else if(field.type==='boolean'&&(value==='true'||value==='false'))value=value==='true';
    }
    if(typeof value!==field.type||(typeof value==='number'&&(!Number.isFinite(value)||(Number.isInteger(value)&&!Number.isSafeInteger(value)))))throw new HttpError(400,'invalid_mapping',`Output ${field.output} cannot be converted to ${field.type}.`);
    expected[field.output]=value as string|number|boolean;
  }
  boundedJson(expected);
  // Validate the complete successful delivery before any quote or verifier consent.
  const delivery={task,result:expected,attempt:2,signature:'0x'+'00'.repeat(65)};
  if(Buffer.byteLength(canonical(delivery))>PROTECTED_BODY_BYTES)throw new HttpError(400,'delivery_envelope_too_large','Task, expected result and signature must fit the 64 KiB submission envelope. Reduce input or mapping size before funding.');
  return {task,workHash:contentHash(task),expected};
}
