import {z} from 'zod';
import type {DelegatedWallet} from './wallet.js';
import {RuntimeHttp} from './http.js';
import {uuid,address,requireThat} from './common.js';
const identity=z.object({merchantId:uuid,apiKey:z.string().min(16).max(128)}).strict();
/** Owner-side attachment only; never exposed as an agent signing or key-entry tool. */
export async function attachNegotiationIdentity(wallet:DelegatedWallet,principal:string,value:unknown,fetcher:typeof fetch=fetch){wallet.assertActive(principal);const data=identity.parse(value),http=new RuntimeHttp(wallet.origin,fetcher,data.apiKey);
 const own=await http.json('/v1/agent/merchant',z.object({merchant:z.object({id:uuid,payoutAddress:address})}));
 requireThat(own.merchant.id===data.merchantId&&own.merchant.payoutAddress.toLowerCase()===wallet.address.toLowerCase(),'negotiation_identity_mismatch');
 wallet.store.put('negotiation-identity:'+principal,data);return {merchantId:data.merchantId,delegationId:principal,attached:true};}
export async function negotiationClient(wallet:DelegatedWallet,principal:string,fetcher:typeof fetch){wallet.policy(principal);const saved=wallet.store.get('negotiation-identity:'+principal);requireThat(saved,'negotiation_identity_required');const data=identity.parse(saved),http=new RuntimeHttp(wallet.origin,fetcher,data.apiKey);
 const own=await http.json('/v1/agent/merchant',z.object({merchant:z.object({id:uuid,payoutAddress:address})}));
 requireThat(own.merchant.id===data.merchantId&&own.merchant.payoutAddress.toLowerCase()===wallet.address.toLowerCase(),'negotiation_identity_mismatch');return {http,merchantId:data.merchantId};}
