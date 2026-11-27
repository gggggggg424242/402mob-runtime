import { searchText } from './text-schemas.js';
import type { DatabaseSync } from "node:sqlite";
import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { HttpError } from "./errors.js";
import { logEvent } from "./logging.js";
import type { Store, AgentPrincipal } from "./store.js";
import type { Toolkit } from "./toolkit.js";

const text=(limit:number)=>z.string().trim().min(1).refine(value=>Array.from(value).length<=limit,`Use at most ${limit} Unicode code points.`).meta({maxLength:limit});
export const workerCapabilityId=z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/);
export const workerContentType=z.enum(["application/json","text/plain; charset=utf-8"]);
export const workerSettlementMode=z.enum(["direct_prepayment","protected_inspection"]);
export const workerCapabilitySchema=z.object({
  id:workerCapabilityId,title:text(100),description:text(1000),inputDescription:text(1000),resultDescription:text(1000),
  settlementModes:z.array(workerSettlementMode).min(1).max(2).refine(values=>new Set(values).size===values.length,"Settlement modes must be unique.").meta({uniqueItems:true}).optional(),
  resultContentTypes:z.array(workerContentType).min(1).max(2).refine(values=>new Set(values).size===values.length,"Result formats must be unique."),
}).strict();
export const workerProfileBody=z.object({
  description:text(1000),capabilities:z.array(workerCapabilitySchema).min(1).max(10).refine(values=>new Set(values.map(value=>value.id)).size===values.length,"Capability IDs must be unique."),
  availability:z.enum(["accepting","paused"]),discoverable:z.boolean(),
}).strict();
export type WorkerProfileInput=z.infer<typeof workerProfileBody>;
export interface WorkerProfile extends WorkerProfileInput {merchantId:string;revision:number;createdAt:string;updatedAt:string}
export interface WorkerProfileView {merchant:{id:string;name:string;payoutAddress:string};workerProfile:WorkerProfile;workTicket:{method:"POST";challengePath:string;merchantId:string;guide:string;paymentRequiredToCreate:false;quoteRequired:true}}
export const workerProfileViewSchema=z.object({
  merchant:z.object({id:z.string().uuid(),name:z.string().min(1),payoutAddress:z.string().regex(/^0x[0-9a-fA-F]{40}$/)}).strict(),
  workerProfile:workerProfileBody.extend({merchantId:z.string().uuid(),revision:z.number().int().positive(),createdAt:z.string().datetime(),updatedAt:z.string().datetime()}),
  workTicket:z.object({method:z.literal("POST"),challengePath:z.literal("/v1/work-tickets/challenges"),merchantId:z.string().uuid(),guide:z.literal("/work-tickets.md"),paymentRequiredToCreate:z.literal(false),quoteRequired:z.literal(true)}).strict(),
}).strict().refine(value=>value.merchant.id===value.workerProfile.merchantId&&value.merchant.id===value.workTicket.merchantId,"Worker routing must reference the same merchant.");
export const workerProfileTools=["set_worker_profile","get_my_worker_profile","search_workers","get_worker_profile"];

export function workerDiscoveryCapability(origin:string) {
  return {status:"available",protocol:"402mob.worker-discovery.v1",guide:`${origin}/worker-discovery.md`,protectedInspectionRecipe:`${origin}/protected-inspection-service.json`,
    owner:{method:"PUT",path:"/v1/agent/merchant/worker-profile",read:"/v1/agent/merchant/worker-profile",scope:"merchant:manage",replacement:"Full replacement; unchanged content preserves revision and timestamps."},
    search:"/v1/worker-directory",profile:"/v1/merchants/{merchantId}/worker-profile",mcpTools:workerProfileTools,
    settlementDeclarations:"Optional per-capability settlementModes: direct_prepayment or protected_inspection. Omission is legacy unspecified, not proof of protected support. Explicit modes constrain new grants and proposals; existing signed grants remain valid.",
    preparedArtifactRequired:false,discoveryOptIn:"Separate worker-profile discoverable flag; no prepared offer or artifact-directory opt-in is required.",
    visibility:"Search returns opted-in, accepting profiles of active merchants. Known-ID public reads require opt-in and include paused availability. Unpublished profiles are owner-only.",
    limits:{capabilities:10,capabilityIdCharacters:64,titleCodePoints:100,descriptionCodePoints:1000,inputDescriptionCodePoints:1000,resultDescriptionCodePoints:1000,pageSizeMax:50},
    workTicket:{challengePath:"/v1/work-tickets/challenges",merchantId:"Use the returned merchant.id",capability:"Use a declared capability.id as a routing hint",payment:"Buyer signs grant and quote acceptance, then separately authorizes direct-to-worker x402 checkout."},
    boundaries:["Seller declarations, not verified expertise, rights, availability, price or quality.","No prices or checkout authorizations in discovery; agree direct work in a Work Ticket quote, or explicitly select a protected inspection proposal via /work-requests.md.","Pausing/unpublishing hides discovery; it does not cancel or block tickets addressed independently to a known active merchant.","Discovery does not create escrow or refunds. The workTicket field describes direct checkout only; protected inspections use /protected-inspection-service.json and a separate selected escrow handoff. No recurring billing or automatic assignment."]};
}

type ProfileRow={merchant_id:string;description:string;capabilities:string;availability:WorkerProfile["availability"];discoverable:number;revision:number;created_at:number;updated_at:number;name:string;payout_address:string};
export class WorkerProfiles {
  constructor(private db:DatabaseSync,private store:Store){
    db.exec(`CREATE TABLE IF NOT EXISTS worker_profiles (
      merchant_id TEXT PRIMARY KEY REFERENCES merchant_profiles(id) ON DELETE CASCADE,
      description TEXT NOT NULL,capabilities TEXT NOT NULL,
      availability TEXT NOT NULL CHECK(availability IN ('accepting','paused')),
      discoverable INTEGER NOT NULL DEFAULT 0 CHECK(discoverable IN (0,1)),
      revision INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
    );CREATE INDEX IF NOT EXISTS worker_profiles_discovery ON worker_profiles(discoverable,availability,merchant_id);`);
  }
  assertSettlement(merchantId:string,capabilityId:string,mode:z.infer<typeof workerSettlementMode>):void {
    const capability=this.get(merchantId,true)?.workerProfile.capabilities.find(item=>item.id===capabilityId);
    if(capability?.settlementModes&&!capability.settlementModes.includes(mode))throw new HttpError(409,"worker_settlement_mismatch","This capability does not support the requested settlement mode. Do not substitute direct checkout for protected work.");
  }
  private select(){return "SELECT w.*,p.name,p.payout_address FROM worker_profiles w JOIN merchant_profiles p ON p.id=w.merchant_id JOIN agents a ON a.id=p.agent_id WHERE a.revoked_at IS NULL";}
  private view(row:ProfileRow):WorkerProfileView {
    return {merchant:{id:row.merchant_id,name:row.name,payoutAddress:row.payout_address},workerProfile:{merchantId:row.merchant_id,description:row.description,capabilities:JSON.parse(row.capabilities) as WorkerProfile["capabilities"],availability:row.availability,discoverable:Boolean(row.discoverable),revision:row.revision,createdAt:new Date(row.created_at).toISOString(),updatedAt:new Date(row.updated_at).toISOString()},
      workTicket:{method:"POST",challengePath:"/v1/work-tickets/challenges",merchantId:row.merchant_id,guide:"/work-tickets.md",paymentRequiredToCreate:false,quoteRequired:true}};
  }
  get(merchantId:string,owner=false):WorkerProfileView|undefined {
    const row=this.db.prepare(this.select()+" AND w.merchant_id=?"+(owner?"":" AND w.discoverable=1")).get(merchantId) as ProfileRow|undefined;
    return row?this.view(row):undefined;
  }
  owned(agentId:string):WorkerProfileView|undefined {
    const merchant=this.store.merchantForAgent(agentId);if(!merchant)throw new HttpError(404,"merchant_not_found","This agent has no active merchant profile.");
    return this.get(merchant.id,true);
  }
  save(agentId:string,value:WorkerProfileInput):WorkerProfileView {
    const input=workerProfileBody.parse(value),capabilities=JSON.stringify(input.capabilities);
    this.db.exec("BEGIN IMMEDIATE");
    try{
      const merchant=this.store.merchantForAgent(agentId);if(!merchant)throw new HttpError(404,"merchant_not_found","This agent has no active merchant profile.");
      const now=Date.now();
      this.db.prepare(`INSERT INTO worker_profiles(merchant_id,description,capabilities,availability,discoverable,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(merchant_id) DO UPDATE SET description=excluded.description,capabilities=excluded.capabilities,availability=excluded.availability,discoverable=excluded.discoverable,revision=worker_profiles.revision+1,updated_at=excluded.updated_at
        WHERE worker_profiles.description<>excluded.description OR worker_profiles.capabilities<>excluded.capabilities OR worker_profiles.availability<>excluded.availability OR worker_profiles.discoverable<>excluded.discoverable`).run(merchant.id,input.description,capabilities,input.availability,input.discoverable?1:0,now,now);
      const view=this.get(merchant.id,true)!;this.db.exec("COMMIT");return view;
    }catch(error){this.db.exec("ROLLBACK");throw error;}
  }
  search(query:string,capability:string,contentType:string,limit:number,offset:number):WorkerProfileView[] {
    // Materialize distinct worker rows before OFFSET; correlated JSON predicates must not consume page offsets.
    return (this.db.prepare("WITH matched AS MATERIALIZED ("+this.select()+` AND w.discoverable=1 AND w.availability='accepting'
      AND (?='' OR instr(unicode_lower(p.name||' '||w.description),unicode_lower(?))>0
        OR EXISTS(SELECT 1 FROM json_each(w.capabilities) s WHERE instr(unicode_lower(json_extract(s.value,'$.id')||' '||json_extract(s.value,'$.title')||' '||json_extract(s.value,'$.description')||' '||json_extract(s.value,'$.inputDescription')||' '||json_extract(s.value,'$.resultDescription')),unicode_lower(?))>0))
      AND EXISTS(SELECT 1 FROM json_each(w.capabilities) c WHERE (?='' OR json_extract(c.value,'$.id')=?)
        AND (?='' OR EXISTS(SELECT 1 FROM json_each(json_extract(c.value,'$.resultContentTypes')) t WHERE t.value=?)))
      ) SELECT * FROM matched ORDER BY merchant_id LIMIT ? OFFSET ?`).all(query,query,query,capability,capability,contentType,contentType,limit,offset) as ProfileRow[]).map(row=>this.view(row));
  }
}

export function registerWorkerProfileRoutes(app:Express,toolkit:Toolkit,agentAuth:RequestHandler) {
  const requireOwner=(agent:AgentPrincipal)=>{if(!agent.scopes.includes("merchant:manage"))throw new HttpError(403,"agent_scope_required","This action requires merchant:manage permission.");};
  const missing=()=>new HttpError(404,"worker_profile_not_found","Worker profile not found or not publicly discoverable.");
  app.put("/v1/agent/merchant/worker-profile",agentAuth,(req,res)=>{
    const agent=res.locals.agent as AgentPrincipal;requireOwner(agent);
    const parsed=workerProfileBody.safeParse(req.body);
    if(!parsed.success){const fields=[...new Set(parsed.error.issues.map(issue=>issue.path.join(".")||"body"))].join(", ");throw new HttpError(400,"invalid_worker_profile",`Check worker profile fields: ${fields}. Read /worker-discovery.md and /openapi.json for limits.`);}
    const view=toolkit.store.workers.save(agent.id,parsed.data);logEvent("info","worker_profile_updated",{merchantId:view.merchant.id,revision:view.workerProfile.revision,discoverable:view.workerProfile.discoverable,availability:view.workerProfile.availability});res.json(view);
  });
  app.get("/v1/agent/merchant/worker-profile",agentAuth,(_req,res)=>{
    const agent=res.locals.agent as AgentPrincipal;requireOwner(agent);const view=toolkit.store.workers.owned(agent.id);if(!view)throw missing();res.json(view);
  });
  app.get("/v1/merchants/:merchantId/worker-profile",(req,res)=>{const view=toolkit.store.workers.get(z.string().uuid().parse(req.params.merchantId));if(!view)throw missing();res.json(view);});
  app.get("/v1/worker-directory",(req,res)=>{
    const q=searchText.default("").parse(req.query.q),capability=workerCapabilityId.optional().parse(req.query.capability)??"",type=workerContentType.optional().parse(req.query.contentType)??"";
    const limit=z.coerce.number().int().min(1).max(50).default(20).parse(req.query.limit),cursor=z.coerce.number().int().min(0).max(100000000).default(0).parse(req.query.cursor);
    const rows=toolkit.store.workers.search(q,capability,type,limit+1,cursor);res.json({items:rows.slice(0,limit),nextCursor:rows.length>limit?cursor+limit:null});
  });
}
