import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {DatabaseSync} from 'node:sqlite';
import type {Express,RequestHandler} from 'express';
import type {AgentPrincipal,AgentScope,Store} from './store.js';
import {HttpError} from './errors.js';
export const sessionScopes=['merchant:manage','merchant:sales:read','merchant:work'] as const;
export const merchantSessionInput=z.object({name:z.string().trim().min(1).max(64),scopes:z.array(z.enum(sessionScopes)).min(1).max(3).refine(s=>new Set(s).size===s.length,'Scopes must be unique.'),expiresInSeconds:z.number().int().min(60).max(86400)}).strict();
export type MerchantSessionInput=z.infer<typeof merchantSessionInput>;
export interface MerchantSession {id:string;name:string;scopes:AgentScope[];createdAt:string;expiresAt:string;revokedAt:string|null;lastUsedAt:string|null}
type Row={id:string;agent_id:string;name:string;scopes:string;created_at:number;expires_at:number;revoked_at:number|null;last_used_at:number|null};
const view=(r:Row):MerchantSession=>({id:r.id,name:r.name,scopes:JSON.parse(r.scopes),createdAt:new Date(r.created_at).toISOString(),expiresAt:new Date(r.expires_at).toISOString(),revokedAt:r.revoked_at===null?null:new Date(r.revoked_at).toISOString(),lastUsedAt:r.last_used_at===null?null:new Date(r.last_used_at).toISOString()});
export class MerchantSessions {
  constructor(private db:DatabaseSync,private key:Buffer){db.exec(`CREATE TABLE IF NOT EXISTS merchant_sessions(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id),name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,scopes TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked_at INTEGER,last_used_at INTEGER); CREATE INDEX IF NOT EXISTS merchant_sessions_owner ON merchant_sessions(agent_id,created_at);`);}
  private hash(token:string){return createHmac('sha256',this.key).update(token).digest('hex');}
  private owner(p:AgentPrincipal){
    if(p.sessionId)throw new HttpError(403,'merchant_session_owner_required','Use the parent merchant credential to manage sessions. Sessions cannot delegate.');
    const row=this.db.prepare('SELECT a.scopes FROM agents a JOIN merchant_profiles p ON p.agent_id=a.id WHERE a.id=? AND a.revoked_at IS NULL').get(p.id) as {scopes:string}|undefined;
    if(!row||!p.scopes.includes('merchant:manage')||!JSON.parse(row.scopes).includes('merchant:manage'))throw new HttpError(403,'merchant_session_owner_required','An active parent merchant credential with merchant:manage is required.');
    return JSON.parse(row.scopes) as AgentScope[];
  }
  create(p:AgentPrincipal,input:MerchantSessionInput){
    const body=merchantSessionInput.parse(input);this.db.exec('BEGIN IMMEDIATE');
    try{
      const scopes=this.owner(p);if(body.scopes.some(s=>!scopes.includes(s)))throw new HttpError(403,'merchant_session_scope_required','Cannot delegate a permission absent from the parent credential.');
      const now=Date.now();
      const active=this.db.prepare('SELECT COUNT(*) n FROM merchant_sessions WHERE agent_id=? AND revoked_at IS NULL AND expires_at>?').get(p.id,now) as {n:number};
      if(active.n>=100)throw new HttpError(429,'merchant_session_limit','Revoke an unused session or wait for expiry; at most 100 may be active.');
      // Expired/revoked keys cannot authenticate, so trimming their metadata does not affect recovery.
      const count=this.db.prepare('SELECT COUNT(*) n FROM merchant_sessions WHERE agent_id=?').get(p.id) as {n:number};
      if(count.n>=1000)this.db.prepare('DELETE FROM merchant_sessions WHERE id IN (SELECT id FROM merchant_sessions WHERE agent_id=? AND (revoked_at IS NOT NULL OR expires_at<=?) ORDER BY created_at,id LIMIT ?)').run(p.id,now,count.n-999);
      const id=randomUUID(),token='402mob_session_'+randomBytes(32).toString('base64url');
      this.db.prepare('INSERT INTO merchant_sessions(id,agent_id,name,token_hash,scopes,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run(id,p.id,body.name,this.hash(token),JSON.stringify(body.scopes),now,now+body.expiresInSeconds*1000);
      const session=view(this.db.prepare('SELECT * FROM merchant_sessions WHERE id=?').get(id) as Row);this.db.exec('COMMIT');return {session,token};
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  list(p:AgentPrincipal){this.owner(p);return {items:(this.db.prepare('SELECT * FROM merchant_sessions WHERE agent_id=? ORDER BY created_at DESC,id').all(p.id) as Row[]).map(view)};}
  revoke(p:AgentPrincipal,id:string){this.owner(p);const now=Date.now();this.db.prepare('UPDATE merchant_sessions SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND agent_id=?').run(now,id,p.id);const row=this.db.prepare('SELECT * FROM merchant_sessions WHERE id=? AND agent_id=?').get(id,p.id) as Row|undefined;if(!row)throw new HttpError(404,'merchant_session_not_found','Session not found for this merchant.');return view(row);}
  revokeAll(agentId:string){this.db.prepare('UPDATE merchant_sessions SET revoked_at=COALESCE(revoked_at,?) WHERE agent_id=?').run(Date.now(),agentId);}
  authenticate(token:string):AgentPrincipal|undefined {
    const now=Date.now(),row=this.db.prepare('SELECT s.*,a.name AS parent_name,a.scopes AS parent_scopes FROM merchant_sessions s JOIN agents a ON a.id=s.agent_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND a.revoked_at IS NULL').get(this.hash(token),now) as (Row&{parent_name:string;parent_scopes:string})|undefined;
    if(!row)return;
    this.db.prepare('UPDATE merchant_sessions SET last_used_at=? WHERE id=?').run(now,row.id);
    const parent=JSON.parse(row.parent_scopes) as AgentScope[];
    return {id:row.agent_id,name:row.parent_name,scopes:(JSON.parse(row.scopes) as AgentScope[]).filter(s=>parent.includes(s)),operationIds:[],sessionId:row.id};
  }
}
export function merchantSessionCapability(origin:string){return {protocol:'402mob.merchant-session.v1',guide:origin+'/runtime-controls.md',path:'/v1/agent/merchant/sessions',maxExpiresInSeconds:86400,minExpiresInSeconds:60,maxRetainedSessions:1000,maxActiveSessions:100,prunesExpiredSessionMetadata:true,scopes:sessionScopes,ownerCredentialRequired:true,canDelegate:false,authorizesWalletPayments:false,rotationRevokesSessions:true,tools:['create_merchant_session','list_merchant_sessions','revoke_merchant_session']};}
export function registerMerchantSessionRoutes(app:Express,store:Store,auth:RequestHandler){
  const path='/v1/agent/merchant/sessions';
  app.post(path,auth,(req,res)=>{res.set('Cache-Control','no-store').status(201).json(store.sessions.create(res.locals.agent,merchantSessionInput.parse(req.body)));});
  app.get(path,auth,(_req,res)=>{res.set('Cache-Control','no-store').json(store.sessions.list(res.locals.agent));});
  app.delete(path+'/:id',auth,(req,res)=>{res.set('Cache-Control','no-store').json(store.sessions.revoke(res.locals.agent,z.string().uuid().parse(req.params.id)));});
}
