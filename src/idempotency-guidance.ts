import { HttpError } from "./errors.js";
/** Static advice: never echo a supplied key, request body or payment authorization. */
export function idempotencyGuidance(endpoint: string) {
  return {
    header: 'Idempotency-Key', pattern: '^[A-Za-z0-9_-]{16,128}$',
    guide: '/guides/paid-tools.md#retry-keys',
    nextAction: 'For a new unpaid purchase, create and persist a unique key before requesting payment terms. If this purchase already has a key or signed payment, recover its original journal instead.',
    retryRule: 'Reuse the original key, exact request bytes and payment authorization. Never generate a new key to bypass an unresolved payment.',
    thisRequestSubmittedPayment: false,
    example: `curl -sS '${endpoint}' -H 'Content-Type: application/json' -H "Idempotency-Key: $(cat ./purchase/idempotency-key)" --data-binary @./purchase/request.json`,
  };
}

export class IdempotencyKeyError extends HttpError {
  readonly guidance;
  constructor(endpoint:string){
    super(400,'idempotency_key_required','Send an Idempotency-Key of 16–128 letters, digits, underscores or hyphens. See guidance for the saved-key request example.');
    this.guidance=idempotencyGuidance(endpoint);
  }
}
