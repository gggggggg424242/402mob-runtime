import {parseRequest,RequestValidationFault} from './request-validation.js';
import {publicCode} from './actions.js';
import {defaultRemediation} from './authorization-remediation.js';
import {connectionCapabilities} from './connection-capabilities.js';
import {retrieveAndSave} from './result-files.js';
import {commands,commandInventory,executeCommand} from './commands.js';
import {RuntimeHttp,RemoteHttpFault} from './http.js';
import {canonical,requireThat,sha256,RuntimeFault,faultCode} from './common.js';
import {skillIndex} from './installed-skills.js';

export interface BuyerConnection { gateway:string; token:string }
/** Portable declaration: consumers need no internal runtime modules or schema-library dependency. */
export interface BuyerConnectionCapabilities {
 protocol:'402mob.connection-capabilities.v1';commandContractHash:string;role:'buyer'|'observer';delegationId:string;connectionId:string;
 observedAt:string;expiresAt:string|null;delegationState:'active'|'revoked'|'expired';spendingAuthority:'delegated'|'inactive'|'none';
 policy:{name:string;maxTotalUSDC?:string|undefined;merchantId?:string|undefined;payee?:string|undefined;capability?:'text-statistics-v1'|'json-normalize-v1'|'prepared-artifact-v1'|undefined;maxPerPaymentUSDC?:string|undefined;expiresAt?:string|undefined}|null;
 resources:{scope:'owned_delegation'|'selected_resources';taskIds:string[];sessionIds:string[];subscriptionIds:string[];accounting:boolean};
 commands:Array<{name:string;effect:string;access:'local'|'delegation_checked'|'scoped'|'denied';scope:'none'|'delegation'|'connection'|'tasks'|'sessions'|'subscriptions'|'selected_accounting';reason:'buyer_connection_required'|'accounting_not_granted'|'no_selected_resource'|null}>;
 semantics:'permission_snapshot_not_execution_readiness';authorizesPayment:false;
}
export interface SpendRequest<Context> {command:string; effect:'spend'; input:Readonly<Record<string,unknown>>; context:Context}
export interface BuyerToolOptions<Context> {
 /** Called once per invocation; derive the identity from trusted host context, never model arguments. */
 resolveConnection:(context:Context)=>BuyerConnection|Promise<BuyerConnection>;
 /** Explicit true is required for spending, including recurring resume. Omission denies spending. */
 authorizeSpend?:(request:SpendRequest<Context>)=>boolean|Promise<boolean>;
 /** Exact trusted remote HTTPS origins. Without this, only loopback gateways are accepted. */
 allowedRemoteOrigins?:readonly string[];
 /** Optional command allowlist; unknown and seller-only commands fail at construction. */
 include?:readonly string[];
 fetch?:typeof globalThis.fetch;
}
export interface BuyerTool<Context> {
 name:string;description:string;effect:string;inputSchema:Record<string,unknown>;outputSchema:Record<string,unknown>;
 execute:(input:unknown,context:Context)=>Promise<unknown>;
}
/** Safe model-visible errors. Never serialize exception messages, causes or host credentials. */
export interface BuyerToolError {
 error:string;preserveTask:true;
 httpStatus?:number;
 validation?:Record<string,unknown>;
 authorizationRemediation?:Record<string,unknown>;
 retryAdvice?:Record<string,unknown>;
}
export function buyerToolError(error:unknown):BuyerToolError {
 const code=faultCode(error),repair=error instanceof RemoteHttpFault?error.authorizationRemediation:defaultRemediation(code);
 const toolCodes=new Set(['tool_spend_not_authorized','tool_connection_invalid','tool_gateway_invalid','tool_gateway_not_allowed','tool_gateway_contract_mismatch','tool_command_unavailable']);
 return {error:error instanceof RuntimeFault&&toolCodes.has(code)?code:publicCode(code)??'execution_stopped',preserveTask:true,
  ...(error instanceof RemoteHttpFault?{httpStatus:error.status}:{}),
  ...(repair?{authorizationRemediation:repair}:{}),
  ...((error instanceof RequestValidationFault||error instanceof RemoteHttpFault)&&error.validation?{validation:error.validation}:{}),
  ...(error instanceof RemoteHttpFault&&error.retryAdvice?{retryAdvice:error.retryAdvice}:{})};
}
function frozen<T>(value:T):T{if(value&&typeof value==='object'){for(const v of Object.values(value))frozen(v);Object.freeze(value);}return value;}
/** Framework-neutral tools: no environment credentials, shared HTTP client, owner keys or shell execution. */
export function createBuyerTools<Context>(options:BuyerToolOptions<Context>):Record<string,BuyerTool<Context>>{
 const inventory=commandInventory('buyer'),hash=sha256(canonical(inventory));
 const remote=new Set(options.allowedRemoteOrigins??[]);
 for(const value of remote){const u=new URL(value);requireThat(u.protocol==='https:'&&u.origin===value&&!u.username&&!u.password,'tool_gateway_invalid');}
 const names=options.include??inventory.commands.map(c=>c.name),result:Record<string,BuyerTool<Context>>=Object.create(null);
 for(const name of names){
  const definition=Object.hasOwn(commands,name)?commands[name]:undefined,metadata=inventory.commands.find(c=>c.name===name);
  requireThat(definition&&metadata&&definition.role!=='seller','tool_command_unavailable');
  result[name]={name,description:metadata.description,effect:metadata.effect,inputSchema:metadata.inputSchema,outputSchema:metadata.outputSchema,
   execute:async(input,context)=>{
    const parsed=frozen(structuredClone(parseRequest(definition.input,input))) as Record<string,unknown>;
    const reducesAuthority=name==='control_recurring_purchase'&&(parsed.action==='pause'||parsed.action==='cancel');
    const spends=definition.effect==='spend'&&!reducesAuthority;
    if(spends)requireThat(options.authorizeSpend&&await options.authorizeSpend({command:name,effect:'spend',input:parsed,context})===true,'tool_spend_not_authorized');
    if(definition.effect==='none')return executeCommand(name,parsed,{});
    const connection=await options.resolveConnection(context);
    requireThat(typeof connection?.token==='string'&&/^mobr[ot]_[A-Za-z0-9_-]+$/.test(connection.token),'tool_connection_invalid');
    const u=new URL(connection.gateway),loopback=['localhost','127.0.0.1','[::1]'].includes(u.hostname);
    requireThat((loopback||remote.has(u.origin))&&!u.username&&!u.password,'tool_gateway_not_allowed');
    const http=new RuntimeHttp(connection.gateway,options.fetch??fetch,connection.token);
    const installed=await http.json('/.well-known/skills/index.json',skillIndex);
    requireThat(installed.installation.role==='buyer'&&installed.installation.commandContractHash===hash,'tool_gateway_contract_mismatch');
    return http.json('/v1/commands/'+name,definition.output,parsed,undefined,definition.input);
   }};
 }
 return result;
}

export interface SavedPurchaseResult {taskId:string;merchantId:string;offerId:string|null;path:string;sha256:string;bytes:number;contentType:string;operationId:string;transaction:string;payment:'settled';verification:'accepted';receiptRecorded:true;reused:boolean}
/** Host-only file export. Directory is configured by the application, not exposed as model tool input. */
export async function retrievePurchaseResult<Context>(tools:Record<string,BuyerTool<Context>>,input:{id:string},context:Context,directory:string):Promise<SavedPurchaseResult>{
 return retrieveAndSave(async(name,args)=>{requireThat(Object.hasOwn(tools,name),'tool_command_unavailable');return tools[name]!.execute(args,context);},input.id,directory);
}

/** Host-only opt-in discovery. Build per agent/context; re-run after changing connections or grants.
 * Selection is a snapshot. Every later invocation still resolves credentials anew and the gateway enforces access.
 */
export async function createConnectionBuyerTools<Context>(options:BuyerToolOptions<Context>,context:Context):Promise<{capabilities:BuyerConnectionCapabilities;tools:Record<string,BuyerTool<Context>>}>{
 const all=createBuyerTools(options),connection=await options.resolveConnection(context);
 requireThat(typeof connection?.token==='string'&&/^mobr[ot]_[A-Za-z0-9_-]+$/.test(connection.token),'tool_connection_invalid');
 const u=new URL(connection.gateway),loopback=['localhost','127.0.0.1','[::1]'].includes(u.hostname);
 requireThat((loopback||(options.allowedRemoteOrigins??[]).includes(u.origin))&&!u.username&&!u.password,'tool_gateway_not_allowed');
 const http=new RuntimeHttp(connection.gateway,options.fetch??fetch,connection.token),hash=sha256(canonical(commandInventory('buyer')));
 const installed=await http.json('/.well-known/skills/index.json',skillIndex);
 requireThat(installed.installation.role==='buyer'&&installed.installation.commandContractHash===hash,'tool_gateway_contract_mismatch');
 const capabilities=await http.json('/v1/commands/get_connection_capabilities',connectionCapabilities,{});
 requireThat(capabilities.commandContractHash===hash,'tool_gateway_contract_mismatch');
 const permitted=new Set(capabilities.commands.filter(c=>c.access!=='denied').map(c=>c.name));
 const tools:Record<string,BuyerTool<Context>>=Object.create(null);
 for(const [name,tool] of Object.entries(all))if(permitted.has(name))tools[name]=tool;
 return {capabilities,tools};
}
