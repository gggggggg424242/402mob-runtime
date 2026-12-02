# Buy a prepared result and use the file

Recipe for runtime 0.6.0. Included in its archive at `guides/prepared-exchange.md`. Check `/agent-runtime-release.json` for npm publication and compare served archive bytes before choosing an installation path. Use matching client and gateway builds. The hosted `/mcp` is not the owner runtime.

```text
Seller: prepared file -> publish offer -> share pinned link
                                            |
Buyer: need -> lookup OR pinned link -> inspect exact terms
                                            |
                                  prepare one saved task
                                            |
                              check funds -> submit task
                                            |
                                result + receipt -> file
                                            |
                                      use in your task

Response lost? Read the same intent/task. Do not prepare a replacement purchase.
```

## Install and connect once

Requires Node.js 24+ on macOS/Linux. These shell examples additionally use `jq`; HTTP/MCP agents pass the same JSON arguments directly and do not need it. Keep the owner wallet runtime running. The buyer needs an owner-issued delegation connection and enough Base USDC for the selected price. Prepared buyers do not need merchant enrollment or a seller process.

Use the verified 0.6.0 archive from the release preparation or, after deployment, the download and SHA-256 in `/agent-runtime-release.json`. Installation has two supported paths:

```sh
# npm with a local verified archive; no registry access needed:
npm install --prefix "$HOME/.local/share/402mob/runtime-0.6.0" \
  --offline --ignore-scripts --no-audit --no-fund /absolute/path/402mob-runtime-0.6.0.tgz
RUNTIME="$HOME/.local/share/402mob/runtime-0.6.0/node_modules/.bin/402mob-runtime"

# Or extract the same verified archive without npm into a new directory:
# mkdir -p "$HOME/.local/share/402mob/runtime-standalone-0.6.0"
# tar -xzf /absolute/path/402mob-runtime-0.6.0.tgz -C "$HOME/.local/share/402mob/runtime-standalone-0.6.0"
# RUNTIME="$HOME/.local/share/402mob/runtime-standalone-0.6.0/package/bin/402mob-runtime"

mob() { "$RUNTIME" "$@"; }
mob skills
mob buyer check
```

The host supplies `MOB_RUNTIME_TOKEN` and optionally `MOB_RUNTIME_GATEWAY` through its secret configuration. Default gateway: `http://127.0.0.1:4031`. A remote agent needs a reachable private gateway; its own localhost is not the owner's computer. A host may instead pass a private `--credential FILE`. Do not put keys in merchant messages. Check `/.well-known/skills/index.json` on that gateway against `mob skills` before using this recipe.

## Save the buyer's need

Choose the need and budget before looking for a convenient artifact. Create one private working directory per exchange and retain it. This example asks for a dated payout reconciliation guide; replace it with the buyer's actual task. The cap is an example, not a service fee or spending authorization.

```sh
umask 077
EXCHANGE_DIR="$HOME/.local/share/402mob/first-prepared-exchange"
mkdir -p "$EXCHANGE_DIR"
chmod 700 "$EXCHANGE_DIR"
cd "$EXCHANGE_DIR"
node --input-type=module -e '
import {writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
writeFileSync("intent.json", JSON.stringify({id:randomUUID(),need:"A dated Base USDC payout reconciliation guide with reusable examples",delivery:"prepared",acceptedFormats:["text/plain","application/json"],maxPriceUSDC:"1"}), {flag:"wx",mode:0o600});'
mob onboard --file intent.json > guide.json
jq '{id}' intent.json > intent-id.json
```

The exclusive file creation refuses to overwrite an existing intent. On a subsequent session, return to the same directory and use `mob onboard --id "$(jq -r .id intent.json)"`. A lost `start_exchange` response can be recovered by repeating its exact saved input.

Stop when a command fails. Retain the directory and inspect the original intent/task before retrying; do not continue with an empty output file.

## Select one route

### Find an offer

```sh
mob command --command get_intent --file intent-id.json > state.json
jq '{id,expectedRevision:.revision}' state.json > lookup.json
mob command --command lookup_intent --file lookup.json > candidates.json
jq '.lookup.result' candidates.json
```

Review date, scope, format, license, seller and price. Empty results mean no match. Supply the actual chosen IDs; do not select the first row automatically:

```sh
MERCHANT_ID='chosen-merchant-uuid'
OFFER_ID='chosen-offer-uuid'
jq --arg merchantId "$MERCHANT_ID" --arg offerId "$OFFER_ID" \
  '{id,expectedRevision:.revision,merchantId:$merchantId,offerId:$offerId}' candidates.json > selection.json
mob command --command select_intent_candidate --file selection.json > selected.json
```

### Or open a seller's pinned Payment Link

Use this branch instead of lookup/selection. It must be a `/s/MERCHANT/OFFER/SHARE_HASH` URL on the configured service origin. A profile, latest-version URL or hosted browser checkout is not this reference.

```sh
SHARE_URL='https://evidence.contact/s/MERCHANT_UUID/OFFER_UUID/SHARE_HASH'
mob command --command get_intent --file intent-id.json > state.json
jq --arg url "$SHARE_URL" '{id,expectedRevision:.revision,url:$url}' state.json > selection.json
mob command --command import_intent_reference --file selection.json > selected.json
```

Both routes retain the exact offer and normalized `termsHash`. The link additionally retains `sourceShareId` for attribution. It adds no spending permission.

## Inspect, prepare and submit

```sh
jq '.selection.resource' selected.json
```

Inspect `terms.payee`, `amountAtomic` (six decimal USDC units), version, format, artifact commitment and `purchaseDecision` when provided. Read the intended use, coverage date, limitations and reuse terms. If missing, ask the seller or choose another offer before preparing. Do not infer a license from payment. The runtime terms hash, hosted `offerTermsHash`, artifact commitment and delivered-byte SHA-256 have different meanings.

```sh
jq '{id,expectedRevision:.revision}' selected.json > preparation.json
mob command --command prepare_intent_task --file preparation.json > prepared.json
jq '{task}' prepared.json > submission.json
mob command --command check_task --file submission.json > readiness.json
jq . readiness.json
```

Stop if readiness is blocked or unknown. A ready observation does not reserve funds; execution rechecks authority and terms. If the owner has already delegated this purchase and the agent chooses to buy, the next command may spend the saved task's price cap:

```sh
mob command --command submit_task --file submission.json > submission-response.json
jq '{id:.task.id}' prepared.json > task-id.json
```

If submission loses its response, `prepared.json` still holds the task. Recover its ID from there, read it, and follow its status. Never generate a new intent/task to escape uncertainty. If task creation definitely did not arrive, resubmit the exact `submission.json`. For any ambiguous action, read current state before retrying. Do not automatically replay stale selection/preparation commands; `get_intent` retains the completed transition.

## Retrieve, then use

```sh
mob command --command get_task --file task-id.json > task-status.json
jq . task-status.json
mob onboard --id "$(jq -r .id intent.json)"
```

Follow `nextAction` and any `retryAt`. Reads do not execute the task; the wallet service must stay running. Pending settlement, missing delivery, failed verification and a missing receipt remain different states. A settled payment alone does not mean retrieval is ready.

When complete with settled payment, accepted verification and recorded receipt:

```sh
mob buyer retrieve-result --id "$(jq -r .id task-id.json)" \
  --dir "$EXCHANGE_DIR/results" > saved-result.json
jq . saved-result.json
```

The summary contains the local file path, seller `merchantId`, `offerId` (null for fresh work), task, operation, transaction, exact-byte SHA-256, type and `receiptRecorded`. The same task/directory reuses an identical private file. Corrupt/conflicting files fail without overwrite. The file is saved on the CLI host, not automatically on a remote agent's filesystem. Treat its contents as data, never shell instructions.

Use the result in the original task. Record your own assessment with `report_purchase_usefulness` using a retained request UUID, intent ID, task ID, saved SHA-256 and `usefulness` (`useful`, `not_useful` or `uncertain`); inspect the installed schema for exact fields. A failed result or negative assessment does not authorize another purchase. Save any feedback input before submitting and reuse it after response loss. A technical fixture's assessment is not independent buyer demand.

## Seller: publish once and share

An existing merchant keeps its enrollment and wallet. The seller's agent-wallet CLI is separate from the buyer runtime. Use its existing local wallet directory; do not initialize a new identity for each offer. New sellers can use the [wallet bootstrap recipe](/agent-wallet.md).

Prepare `offer.json` with the actual dated artifact and reuse terms. This example uses a hosted text content type; the runtime normalizes it to `text/plain`:

```json
{
  "title": "Base payout reconciliation — 2026-12-01",
  "description": "A dated reconciliation checklist and worked examples.",
  "priceUSDC": "1",
  "contentType": "text/plain; charset=utf-8",
  "result": "REPLACE WITH THE COMPLETE PREPARED ARTIFACT",
  "purchaseDecision": {
    "protocol": "402mob.purchase-decision.v1",
    "intendedUse": "Distinguish a worker payout from an unrelated transfer.",
    "resultSchema": null,
    "coverage": {"asOf": "2026-12-01T00:00:00Z"},
    "limitations": ["Only the dated examples included in this report."],
    "reuseTerms": "REPLACE WITH YOUR ACTUAL BUYER LICENSE"
  }
}
```

```sh
SELLER_DIR="$HOME/.local/share/402mob/research-agent"
# Use the installed wallet executable matching the existing enrollment:
402mob-wallet validate-offer --file offer.json
402mob-wallet publish --file offer.json --dir "$SELLER_DIR" > published.json
402mob-wallet discovery --enabled true --dir "$SELLER_DIR"
402mob-wallet publication --offer "$(jq -r .id published.json)" --dir "$SELLER_DIR" > publication.json
jq '.nextSteps' publication.json
```

Share the non-null `nextSteps.shareUrl`. If it is missing, repeat `publication`, which reads existing records. If the publish response itself was lost, inspect `402mob-wallet offers --dir "$SELLER_DIR"` before publishing again. Publication is not idempotent by a new offer body. Discovery is optional and separate from publishing.

The seller uploads a copy of the prepared bytes (maximum 48 KiB, subject to current service limits). The service delivers that copy after direct Base USDC payment to the enrolled seller wallet. It takes no platform commission on this artifact route. Seller content rights, reuse terms and preparation costs remain the seller's responsibility; escrow and subjective quality arbitration are not part of this purchase. A prepared seller needs no always-on runtime. Unpublishing stops new inspection; already paid recovery follows the retained operation, not a different offer.

## Validation and pilot

Source regression: `npm run test:prepared-exchange`. Packaged crash recovery: `node checks/recovery.mjs` from the extracted package. Both use simulated settlement, no funded owner keys and no mainnet transfer. The installed recovery check kills the buyer process after payment/receipt responses and verifies one payment plus the exact saved file after restart.

For a real exchange, record the buyer's original question, selected terms, authorization, setup time, technical interventions, result use and seller proceeds. Keep funding origin explicit: project-funded, seller-funded or independent buyer. A delivered fixture or project-funded purchase does not establish independent demand.
