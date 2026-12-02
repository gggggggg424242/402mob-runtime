import type {DatabaseSync} from 'node:sqlite';
import type {MerchantOffer,Store} from './store.js';
import {canonical,sha256} from './crypto.js';
import {USDC} from './payments.js';
import {HttpError} from './errors.js';
export {purchaseDecisionSchema,type PurchaseDecision} from './transaction-evidence/offer-schema.js';
import {purchaseDecisionSchema,type PurchaseDecision} from './transaction-evidence/offer-schema.js';
export interface OfferTermsDocument {
  schema:'402mob.offer-terms.v1';merchantId:string;offerId:string;version:string;title:string;description:string;payee:string;
  network:'eip155:8453';asset:string;amountAtomic:string;contentType:'application/json'|'text/plain';
  artifact:{algorithm:string;commitment:string;sizeUpperBound:number};purchaseDecision:PurchaseDecision;
}
export class OfferDecisions {
  constructor(private db:DatabaseSync,private store:Store){
    db.exec(`CREATE TABLE IF NOT EXISTS merchant_offer_terms(offer_id TEXT PRIMARY KEY REFERENCES merchant_offers(id),document TEXT NOT NULL,hash TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS merchant_offer_terms_immutable BEFORE UPDATE ON merchant_offer_terms BEGIN SELECT RAISE(ABORT,'Offer decision terms are immutable; publish a new version.'); END;
      CREATE TRIGGER IF NOT EXISTS merchant_offer_terms_no_delete BEFORE DELETE ON merchant_offer_terms BEGIN SELECT RAISE(ABORT,'Retain immutable public offer terms.'); END;`);
  }
  /** Run inside offer creation's transaction. No retrofit to previously published IDs. */
  freeze(offer:MerchantOffer,payee:string,input:PurchaseDecision){
    const decision=purchaseDecisionSchema.parse(input);
    const document:OfferTermsDocument={schema:'402mob.offer-terms.v1',merchantId:offer.merchantId,offerId:offer.id,version:offer.version,title:offer.title,description:offer.description,payee:payee.toLowerCase(),network:'eip155:8453',asset:USDC.toLowerCase(),amountAtomic:offer.amount,contentType:offer.contentType==='application/json'?'application/json':'text/plain',artifact:this.store.offerArtifactMetadata(offer.id),purchaseDecision:decision};
    const encoded=canonical(document);this.db.prepare('INSERT INTO merchant_offer_terms(offer_id,document,hash) VALUES(?,?,?)').run(offer.id,encoded,sha256(encoded));
  }
  get(offerId:string):{document:OfferTermsDocument;hash:string}|undefined {
    const row=this.db.prepare('SELECT document,hash FROM merchant_offer_terms WHERE offer_id=?').get(offerId) as {document:string;hash:string}|undefined;
    if(!row)return undefined;
    if(sha256(row.document)!==row.hash)throw new HttpError(503,'offer_terms_unavailable','Stored offer terms failed integrity verification. Do not start another purchase.');
    return {document:JSON.parse(row.document) as OfferTermsDocument,hash:row.hash};
  }
  publicFields(offerId:string){const terms=this.get(offerId);return terms?{purchaseDecision:terms.document.purchaseDecision,offerTermsHash:terms.hash,offerTermsPath:`/v1/merchants/${terms.document.merchantId}/offers/${offerId}/terms`}:{};}
}
export function purchaseDecisionCapability(origin:string){return {protocol:'402mob.purchase-decision.v1',guide:origin+'/purchase-decisions.md',publicationField:'purchaseDecision',mcpTool:'get_prepared_offer_terms',optional:true,maxCanonicalBytes:8192,immutablePerOfferVersion:true,terms:'/v1/merchants/{merchantId}/offers/{offerId}/terms',termsSchema:'402mob.offer-terms.v1',shareSchema:'402mob.checkout-share.v4',checkoutSourceVersion:'0.3.0',checkoutSourcePublished:false,publishedCheckoutVersion:'0.2.1',publishedCheckoutSupportsMetadata:false,legacyShareSchema:'402mob.checkout-share.v3',schemaReferencesFetched:false,sellerClaimsVerified:false,serverValidatesArtifactAgainstSchema:false,sellerSignature:false,buyerLicenseConsentAttested:false};}
