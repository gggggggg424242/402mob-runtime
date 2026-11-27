import {z} from 'zod';
import {adapters,serviceAdapter} from './service-adapters.js';
import {canonical,sha256,uuid} from './common.js';
import {workerProfileViewSchema} from '../worker-profiles.js';
import type {RuntimeCatalog} from './catalog.js';
export function adapterDescriptor(id:string){const a=serviceAdapter(id);return {protocol:'402mob.service-descriptor.v1' as const,capability:a.id,adapterVersion:a.version,
 inputSchema:z.toJSONSchema(a.input,{io:'input'}),outputSchema:z.toJSONSchema(a.output),settlementModes:['direct_prepayment'],contentType:'application/json',price:'quote_required',deliverable:a.deliverable,acceptanceCriterion:a.criterion,
 validation:a.inputDescription,verification:'deterministic_local_recomputation',codeSource:'trusted_installed_registry',remoteCodeExecution:false};}
export function descriptorHash(id:string){return sha256(canonical(adapterDescriptor(id)));}
export function descriptorInventory(){return {protocol:'402mob.service-descriptors.v1',descriptors:Object.keys(adapters).map(id=>({descriptor:adapterDescriptor(id),descriptorHash:descriptorHash(id)})),arbitrarySchemaExecution:false};}
export const inspectServiceInput=z.object({merchantId:uuid,capability:z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/)}).strict();
export const inspectedService=z.object({merchantId:uuid,capability:z.string(),supported:z.boolean(),reason:z.enum(['compatible','unsupported_adapter','unsupported_worker_contract']),descriptor:z.record(z.string(),z.unknown()).nullable(),descriptorHash:z.string().length(64).nullable(),declaredBySeller:z.boolean(),locallyExecutable:z.boolean(),authorizesPayment:z.literal(false)}).strict();
export async function inspectService(catalog:RuntimeCatalog,input:unknown){const q=inspectServiceInput.parse(input),profile=await catalog.http.json(`/v1/merchants/${q.merchantId}/worker-profile`,workerProfileViewSchema);
 const a=Object.hasOwn(adapters,q.capability)?adapters[q.capability]:undefined,cap=profile.workerProfile.capabilities.find(c=>c.id===q.capability);
 const supported=Boolean(a&&profile.merchant.id===q.merchantId&&profile.workerProfile.availability==='accepting'&&cap?.resultContentTypes.includes('application/json')&&(!cap.settlementModes||cap.settlementModes.includes('direct_prepayment')));
 return inspectedService.parse({...q,supported,reason:!a?'unsupported_adapter':supported?'compatible':'unsupported_worker_contract',descriptor:a?adapterDescriptor(a.id):null,descriptorHash:a?descriptorHash(a.id):null,declaredBySeller:Boolean(cap),locallyExecutable:supported,authorizesPayment:false});}
