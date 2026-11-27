import {z} from 'zod';
import {RuntimeCatalog,inspectedResource} from './catalog.js';
import {inspectService,inspectedService} from './service-descriptors.js';
import {requireThat,uuid} from './common.js';
export const portableInput=z.object({url:z.string().url().max(2048)}).strict();
export const portableResult=z.object({protocol:z.literal('402mob.portable-service.v1'),reference:z.string(),kind:z.enum(['prepared','fresh']),resource:inspectedResource.nullable(),service:inspectedService.nullable(),authorizesPayment:z.literal(false)}).strict();
export async function importService(catalog:RuntimeCatalog,value:unknown){const {url}=portableInput.parse(value),u=new URL(url);
 requireThat(u.origin===catalog.http.origin&&!u.username&&!u.password&&!u.hash,'share_origin_mismatch');
 if(u.pathname.startsWith('/s/'))return portableResult.parse({protocol:'402mob.portable-service.v1',reference:url,kind:'prepared',resource:await catalog.share(url),service:null,authorizesPayment:false});
 const match=/^\/v1\/merchants\/([^/]+)\/worker-profile$/.exec(u.pathname),parameters=[...u.searchParams];
 requireThat(match&&parameters.length===1&&parameters[0]![0]==='capability','invalid_service_reference');
 return portableResult.parse({protocol:'402mob.portable-service.v1',reference:url,kind:'fresh',resource:null,service:await inspectService(catalog,{merchantId:uuid.parse(match[1]),capability:parameters[0]![1]}),authorizesPayment:false});
}
