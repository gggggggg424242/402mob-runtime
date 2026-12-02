import {adapters} from './service-adapters.js';
import { lookupInput, lookupOutput } from '../resource-lookup-schema.js';
import { z } from 'zod';
import { parseUnits } from 'viem';
import { workerProfileViewSchema } from '../worker-profiles.js';
import { purchaseDecisionSchema } from '../transaction-evidence/offer-schema.js';
import { USDC, NETWORK } from '../payments.js';
import { RuntimeHttp } from './http.js';
import { address, atomic, canonical, digest, requireThat, sha256, uuid } from './common.js';
import type { DelegatedWallet } from './wallet.js';
import { searchText } from '../text-schemas.js';

export const catalogQuery = z.object({ query: searchText.default(''), cursor: z.coerce.number().int().min(0).max(100000000).default(0), limit: z.coerce.number().int().min(1).max(50).default(20) }).strict();
// A published worker profile can occupy almost the full 64 KiB upload envelope.
// Keep discovery pages below the HTTP reader's 1 MiB bound, including metadata.
export const WORKER_PAGE_MAX = 5;
export const resolveShareInput = z.object({ url: z.string().url().max(2048).describe('Pinned /s/{merchantId}/{offerId}/{shareId} URL on the configured service origin. No query, fragment or credentials; a changed share is rejected.') }).strict();
export const artifactMetadata = z.object({ algorithm: z.literal('sha256-private-proof-v1'), commitment: digest, sizeUpperBound: z.number().int().min(1024).max(49152).multipleOf(1024) }).strict();
const merchant = z.object({ id: uuid, name: z.string(), payoutAddress: address });
const offer = z.object({ id: uuid, version: z.string().regex(/^\d+\.\d+\.\d+$/), title: z.string(), description: z.string(), amountAtomic: atomic,
  contentType: z.enum(['application/json', 'text/plain; charset=utf-8', 'text/plain']), artifact: artifactMetadata,
  purchaseDecision: purchaseDecisionSchema.optional(), offerTermsHash: digest.optional() });
export const resourceTerms = z.object({ merchantId: uuid, offerId: uuid, version: z.string(), title: z.string(), description: z.string(),
  payee: address, network: z.literal(NETWORK), asset: address, amountAtomic: atomic, contentType: z.enum(['application/json', 'text/plain']), artifact: artifactMetadata,
  purchaseDecision: purchaseDecisionSchema.optional(), offerTermsHash: digest.optional() }).strict();
export const inspectedResource = z.object({ terms: resourceTerms,
  termsHash: digest.describe('SHA-256 of canonical normalized terms; copy this exact value into the prepared task. Distinct from offerTermsHash and artifact.commitment.'), sourceShareId: digest.optional() }).strict();
export const workerResults = z.object({ items: z.array(workerProfileViewSchema).max(WORKER_PAGE_MAX), nextCursor: z.number().int().nonnegative().nullable() }).strict();
export const resourceResults = z.object({ items: z.array(z.object({ merchant: merchant.omit({ payoutAddress: true }), offer })), nextCursor: z.number().int().nonnegative().nullable() });

export class RuntimeCatalog {
  readonly http: RuntimeHttp;
  constructor(readonly wallet: DelegatedWallet, fetcher: typeof fetch = fetch) { this.http = new RuntimeHttp(wallet.origin, fetcher, undefined, wallet.clock); }
  async lookup(input: unknown) {
    const q=lookupInput.parse(input), result=await this.http.json('/v1/resource-lookup',lookupOutput,q);
    const keys=new Set<string>();
    requireThat(result.items.length<=q.limit,'remote_schema_mismatch');
    for(const item of result.items){
      const key=item.merchantId+':'+(item.offerId??item.capability);
      requireThat(!keys.has(key) && (q.delivery==='any'||q.delivery===item.kind),'remote_schema_mismatch');keys.add(key);
      requireThat(!q.acceptedFormats||item.formats.some(f=>q.acceptedFormats!.includes(f)),'remote_schema_mismatch');
      if(item.kind==='prepared'){
        requireThat(q.maxPriceUSDC===undefined||parseUnits(item.priceUSDC,6)<=parseUnits(q.maxPriceUSDC,6),'remote_schema_mismatch');
        requireThat(!q.publishedAfter||Date.parse(item.publishedAt)>=Date.parse(q.publishedAfter),'remote_schema_mismatch');
      }else requireThat(!q.publishedAfter,'remote_schema_mismatch');
    }
    return result;
  }
  async workers(delegation: string, input: unknown) {
    const p = this.wallet.policy(delegation).policy, q = catalogQuery.parse(input);
    if (p.capability && !Object.hasOwn(adapters,p.capability)) return workerResults.parse({ items: [], nextCursor: null });
    const params = new URLSearchParams({ q: q.query, cursor: String(q.cursor), limit: String(Math.min(q.limit, WORKER_PAGE_MAX)), ...(p.capability?{capability:p.capability}:{}), contentType: 'application/json' });
    const result = await this.http.json('/v1/worker-directory?' + params, workerResults);
    return workerResults.parse({ ...result, items: result.items.filter(item => (!p.merchantId || p.merchantId === item.merchant.id) && (!p.payee || p.payee.toLowerCase() === item.merchant.payoutAddress.toLowerCase()) &&
      item.workerProfile.availability === 'accepting' && item.workerProfile.capabilities.some(c => Object.hasOwn(adapters,c.id) && (!p.capability||c.id===p.capability) && c.resultContentTypes.includes('application/json') && (!c.settlementModes || c.settlementModes.includes('direct_prepayment')))) });
  }
  async resources(delegation: string, input: unknown) {
    const p = this.wallet.policy(delegation).policy, q = catalogQuery.parse(input);
    if (p.capability && p.capability !== 'prepared-artifact-v1') return resourceResults.parse({ items: [], nextCursor: null });
    const result = await this.http.json('/v1/merchant-directory?' + new URLSearchParams({ q: q.query, cursor: String(q.cursor), limit: String(q.limit) }), resourceResults);
    return resourceResults.parse({ ...result, items: result.items.filter(item => (!p.merchantId || p.merchantId === item.merchant.id)) });
  }
  async share(value: string) {
    const url = new URL(value);
    requireThat(url.origin === this.http.origin && !url.username && !url.password && !url.search && !url.hash, 'share_origin_mismatch');
    const match = url.pathname.match(/^\/s\/([^/]+)\/([^/]+)\/([a-f0-9]{64})$/); requireThat(match, 'invalid_share_url');
    const merchantId = uuid.parse(match[1]), offerId = uuid.parse(match[2]);
    const { resource, shareId } = await this.readOffer(merchantId, offerId);
    requireThat(shareId === match[3], 'share_terms_changed');
    return inspectedResource.parse({ ...resource, sourceShareId: shareId });
  }
  async inspect(merchantId: string, offerId: string) {
    return (await this.readOffer(merchantId, offerId)).resource;
  }
  /** Resolve only within the explicitly authorized series, then inspect exact checkout terms. */
  async latestInSeries(merchantId:string, anchorOfferId:string, seriesId:string) {
    uuid.parse(merchantId);uuid.parse(anchorOfferId);uuid.parse(seriesId);
    const latest=await this.http.json(`/v1/merchants/${merchantId}/offers/${anchorOfferId}/latest`,z.object({merchant:z.object({id:uuid}),offer:z.object({id:uuid,merchantId:uuid,seriesId:uuid,version:offer.shape.version,active:z.literal(true)})}));
    requireThat(latest.merchant.id===merchantId&&latest.offer.merchantId===merchantId&&latest.offer.seriesId===seriesId,'recurring_series_mismatch');
    const resource=await this.inspect(merchantId,latest.offer.id);
    requireThat(resource.terms.version===latest.offer.version,'recurring_version_changed');
    return resource;
  }
  private async readOffer(merchantId: string, offerId: string) {
    uuid.parse(merchantId); uuid.parse(offerId);
    // The exact-offer share stays bounded even when the merchant's complete catalog does not.
    const raw = await this.http.json(`/v1/merchants/${merchantId}/offers/${offerId}/share`, z.object({ schema: z.enum(['402mob.checkout-share.v3', '402mob.checkout-share.v4']), origin: z.string(), offer: z.record(z.string(), z.unknown()), id: digest }).strict());
    return inspectCheckoutShare(raw,this.http.origin,merchantId,offerId);
  }
}

/** One normalization/validation path for gateway inspection and public browser drafts. */
export function inspectCheckoutShare(value:unknown,origin:string,merchantId:string,offerId:string){
    const raw=z.object({schema:z.enum(['402mob.checkout-share.v3','402mob.checkout-share.v4']),origin:z.string(),offer:z.record(z.string(),z.unknown()),id:digest}).strict().parse(value);
    requireThat(raw.origin === origin && sha256(JSON.stringify({ schema: raw.schema, origin: raw.origin, offer: raw.offer })) === raw.id, 'share_terms_changed');
    const terms = resourceTerms.extend({ version: offer.shape.version }).parse(Object.fromEntries(Object.entries(raw.offer).filter(([key]) => !['amountUSDC', 'resultSizeKnownBeforePayment', 'checkout'].includes(key))));
    requireThat(terms.merchantId === merchantId && terms.offerId === offerId && terms.asset.toLowerCase() === USDC.toLowerCase() &&
      raw.offer.checkout === `${origin}/v1/merchants/${merchantId}/offers/${offerId}/checkout` && raw.offer.resultSizeKnownBeforePayment === false &&
      raw.offer.amountUSDC === `${BigInt(terms.amountAtomic) / 1000000n}.${String(BigInt(terms.amountAtomic) % 1000000n).padStart(6, '0')}`, 'offer_terms_mismatch');
    requireThat(raw.schema === '402mob.checkout-share.v4' ? Boolean(terms.purchaseDecision && terms.offerTermsHash) : !terms.purchaseDecision && !terms.offerTermsHash, 'offer_terms_mismatch');
    if (terms.purchaseDecision || terms.offerTermsHash) {
      const { offerTermsHash, ...document } = terms;
      requireThat(terms.purchaseDecision && offerTermsHash === sha256(canonical({ schema: '402mob.offer-terms.v1', ...document })), 'offer_terms_mismatch');
    }
    return { resource: inspectedResource.parse({ terms, termsHash: sha256(canonical(terms)) }), shareId: raw.id };
}
