import {z} from 'zod';
import {canonical,sha256,requireThat,toAtomic} from './common.js';
import {TEXT_CAPABILITY,TEXT_DELIVERABLE,TEXT_ACCEPTANCE_CRITERION,textInput,textResult,textStatistics,evaluateTextStatistics} from './text-statistics.js';
import type {NegotiationExecution} from '../transaction-evidence/negotiation.js';
export const JSON_CAPABILITY='json-normalize-v1';
/** Bounded parser: reject duplicate keys and numbers whose integer precision JS would lose. */
export function parseStrictJson(source:string):unknown {
 requireThat(Buffer.byteLength(source)<=12000,'json_input_too_large');let i=0,nodes=0;
 const ws=()=>{while(/[\x20\t\r\n]/.test(source[i]??'!'))i++;};
 const str=()=>{const start=i;requireThat(source[i++]==='"','invalid_json');while(i<source.length){if(source[i]==='\\'){i+=2;continue;}if(source[i++]==='"'){const value=JSON.parse(source.slice(start,i)) as string;requireThat(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value),'json_invalid_unicode');return value;}}throw Error('invalid_json');};
 const read=(depth:number):unknown=>{requireThat(depth<=32&&++nodes<=5000,'json_complexity_limit');ws();const ch=source[i];
  if(ch==='"')return str();
  if(ch==='{'||ch==='['){i++;const array=ch==='[',out:any=array?[]:Object.create(null),keys=new Set<string>();ws();if(source[i]===(array?']':'}')){i++;return out;}
   for(;;){ws();let key='';if(!array){key=str();requireThat(!keys.has(key),'json_duplicate_key');keys.add(key);ws();requireThat(source[i++]===':','invalid_json');}
    const value=read(depth+1);if(array)out.push(value);else out[key]=value;ws();const next=source[i++];if(next===(array?']':'}'))return out;requireThat(next===',','invalid_json');}
  }
  for(const [word,value] of [['true',true],['false',false],['null',null]] as const)if(source.startsWith(word,i)){i+=word.length;return value;}
  const token=/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(i));requireThat(token,'invalid_json');i+=token[0].length;const value=Number(token[0]);requireThat(Number.isFinite(value)&&(!Number.isInteger(value)||Number.isSafeInteger(value)),'json_number_out_of_range');return value;
 };
 const value=read(0);ws();requireThat(i===source.length,'invalid_json');return value;
}
export const jsonInput=z.object({json:z.string().max(12000).refine(s=>{try{const parsed=parseStrictJson(s);return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(JSON.stringify(parsed));}catch{return false;}},'Use bounded JSON without duplicate keys or unsafe integers.'),
 rules:z.object({rootType:z.enum(['object','array']).optional(),requiredKeys:z.array(z.string().min(1).max(100)).max(20).refine(a=>new Set(a).size===a.length).meta({uniqueItems:true}).optional()}).strict().optional()}).strict();
export const jsonResult=z.object({version:z.literal(JSON_CAPABILITY),inputSha256:z.string().length(64),normalized:z.string().max(24000),valid:z.boolean(),errors:z.array(z.enum(['root_type','missing_required_key'])).max(2)}).strict();
export function normalizeJson(input:unknown){const q=jsonInput.parse(input),value=parseStrictJson(q.json),errors:('root_type'|'missing_required_key')[]=[];
 const type=Array.isArray(value)?'array':value!==null&&typeof value==='object'?'object':'scalar';
 if(q.rules?.rootType&&q.rules.rootType!==type)errors.push('root_type');
 if(q.rules?.requiredKeys?.some(k=>type!=='object'||!Object.hasOwn(value as object,k)))errors.push('missing_required_key');
 return jsonResult.parse({version:JSON_CAPABILITY,inputSha256:sha256(Buffer.from(q.json)),normalized:canonical(value),valid:errors.length===0,errors});}
export interface ServiceAdapter {id:string;version:'1.0.0';deliverable:string;criterion:string;input:z.ZodType;output:z.ZodType;execute:(input:unknown)=>unknown;verify:(input:unknown,bytes:Buffer)=>boolean;inputDescription:string;resultDescription:string}
const jsonAdapter:ServiceAdapter={id:JSON_CAPABILITY,version:'1.0.0',deliverable:'json-normalize-v1: duplicate-free bounded JSON, sorted object keys, source SHA-256 and fixed root/required-key checks.',criterion:'Result equals json-normalize-v1 for the exact signed input.',input:jsonInput,output:jsonResult,execute:normalizeJson,
 verify:(input,bytes)=>{try{return canonical(jsonResult.parse(JSON.parse(bytes.toString('utf8'))))===canonical(normalizeJson(input));}catch{return false;}},inputDescription:'JSON {json:string,rules?:{rootType?:object|array,requiredKeys?:string[]}}; 12000 UTF-8 source bytes, depth 32, 5000 values; duplicate keys and unsafe integers rejected before quote.',resultDescription:'Canonical JSON text, source SHA-256, valid boolean and fixed validation errors. No remote schema references or arbitrary schema execution.'};
export const adapters:Readonly<Record<string,ServiceAdapter>>=Object.freeze({[TEXT_CAPABILITY]:{id:TEXT_CAPABILITY,version:'1.0.0',deliverable:TEXT_DELIVERABLE,criterion:TEXT_ACCEPTANCE_CRITERION,input:textInput,output:textResult,execute:textStatistics,verify:evaluateTextStatistics,inputDescription:'JSON {text:string}, at most 16000 UTF-8 text bytes and 30000 compact JSON bytes; valid Unicode; no normalization.',resultDescription:'JSON counts and source SHA-256. Whitespace uses ECMAScript whitespace; lines split on LF including trailing empty lines.'},[JSON_CAPABILITY]:jsonAdapter});
export const adapterId=z.enum([TEXT_CAPABILITY,JSON_CAPABILITY]);
export function serviceAdapter(id:string=TEXT_CAPABILITY){requireThat(Object.hasOwn(adapters,id),'unsupported_adapter');return adapters[id]!;}
export function checkAdapterNegotiation(n:NegotiationExecution,buyer:string,merchantId:string,priceUSDC:string,adapter:ServiceAdapter){
 requireThat(n.buyer.toLowerCase()===buyer.toLowerCase()&&n.sellerMerchantId===merchantId&&n.terms.capability===adapter.id&&n.terms.paymentTerms==='direct_prepayment'&&n.terms.deliverable===adapter.deliverable&&n.terms.contentType==='application/json'&&toAtomic(n.terms.priceUSDC)===toAtomic(priceUSDC)&&canonical(n.terms.acceptanceCriteria)===canonical([adapter.criterion]),'unsupported_negotiated_task');
 requireThat(n.reference.termsHash===sha256(canonical({negotiationId:n.reference.negotiationId,buyerMerchantId:n.buyerMerchantId,sellerMerchantId:n.sellerMerchantId,terms:n.terms})),'negotiation_hash_mismatch');
}
