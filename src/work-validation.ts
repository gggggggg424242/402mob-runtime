/** Historical validation scope, not a claim about the active deployment. */
export const directWorkLiveValidation={
 liveBaseTransactionTested:true,
 liveBaseValidationScope:'One linked fresh-work request, direct ticket, delivery, receipt and evidence export on an isolated local service with controlled wallets.',
 productionLiveBaseTransactionTested:false,
 validationRecord:'/transaction-evidence-validation.json',
} as const;

/** Standalone tickets were also exercised on production; this does not extend linked-request coverage. */
export const standaloneWorkTicketLiveValidation={
 liveBaseTransactionTested:true,
 liveBaseValidationScope:'One standalone text-statistics Work Ticket through evidence.contact with controlled wallets, a real 0.02 Base USDC payment, process restart, same-operation replay, delivery, receipt and evidence export.',
 productionLiveBaseTransactionTested:true,
 validationRecord:'/agent-runtime-live-validation.json',
} as const;
