import type {NegotiationExecution} from '../transaction-evidence/negotiation.js';
import { z } from 'zod';
import { canonical, digest, sha256, requireThat, toAtomic } from './common.js';

export const TEXT_CAPABILITY = 'text-statistics-v1';
export const TEXT_DELIVERABLE = 'text-statistics-v1: SHA-256, UTF-8 bytes, Unicode code points, whitespace-delimited words and LF lines; no normalization';
export const textInput = z.object({ text: z.string().refine(v => Buffer.byteLength(v, 'utf8') <= 16000 && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v)) }).strict()
  .refine(v => Buffer.byteLength(JSON.stringify(v), 'utf8') <= 30000);
export const textResult = z.object({ version: z.literal(TEXT_CAPABILITY), sha256: digest, utf8Bytes: z.number().int().nonnegative(),
  codePoints: z.number().int().nonnegative(), words: z.number().int().nonnegative(), lines: z.number().int().nonnegative() }).strict();
/** Pure trusted handler; no network, external code, normalization or model call. */
export function textStatistics(input: unknown): z.infer<typeof textResult> {
  const { text } = textInput.parse(input);
  return { version: TEXT_CAPABILITY, sha256: sha256(Buffer.from(text)), utf8Bytes: Buffer.byteLength(text), codePoints: [...text].length,
    words: text.match(/\S+/gu)?.length ?? 0, lines: text.length ? text.split('\n').length : 0 };
}
export function evaluateTextStatistics(input: unknown, bytes: Buffer): boolean {
  try { return canonical(textResult.parse(JSON.parse(bytes.toString('utf8')))) === canonical(textStatistics(input)); }
  catch { return false; }
}

export const TEXT_ACCEPTANCE_CRITERION='Result equals text-statistics-v1 for the exact signed input.';
export function checkTextNegotiation(n:NegotiationExecution,buyer:string,merchantId:string,priceUSDC:string){
 requireThat(n.buyer.toLowerCase()===buyer.toLowerCase()&&n.sellerMerchantId===merchantId&&n.terms.capability===TEXT_CAPABILITY&&n.terms.paymentTerms==='direct_prepayment'&&n.terms.deliverable===TEXT_DELIVERABLE&&n.terms.contentType==='application/json'&&toAtomic(n.terms.priceUSDC)===toAtomic(priceUSDC)&&canonical(n.terms.acceptanceCriteria)===canonical([TEXT_ACCEPTANCE_CRITERION]),'unsupported_negotiated_task');
 requireThat(n.reference.termsHash===sha256(canonical({negotiationId:n.reference.negotiationId,buyerMerchantId:n.buyerMerchantId,sellerMerchantId:n.sellerMerchantId,terms:n.terms})),'negotiation_hash_mismatch');
}
