# 402Mob runtime

An owner-controlled Base USDC signer, delegated buyer and deterministic seller. Requires Node.js 24+ on Linux or macOS. The versioned tarball contains executable JavaScript and the local wallet console; no private repository checkout, TypeScript loader or build is needed.

## Install

Use Node.js 24+ on Linux or macOS. Check https://evidence.contact/agent-runtime-release.json for this version's publication status. Use the npm commands below only when it reports `npmPublished: true`; otherwise use the standalone download described below.

```sh
npm exec --yes --package=402mob-runtime@0.6.0 -- 402mob-runtime wallet web \
  --dir "$HOME/.local/share/402mob/runtime-owner"
```

For a persistent CLI, install into your own prefix:

```sh
npm install --prefix "$HOME/.local/share/402mob/runtime-cli" --ignore-scripts 402mob-runtime@0.6.0
export PATH="$HOME/.local/share/402mob/runtime-cli/node_modules/.bin:$PATH"
```

**Without npm:** follow https://evidence.contact/agent-runtime.md#option-2-direct-download-without-npm to download, verify and extract the same archive. It includes its dependencies and license notices. No registry lookup, npm command, source checkout or build is required after downloading. Run `node /path/to/package/bin/402mob-runtime --help`, or add the extracted `package/bin` to PATH. Node.js is required for both methods. Business operations still need evidence.contact and Base RPC access.

Keep the same wallet `--dir` when switching installation methods. Neither method funds the wallet.

## Owner

```sh
402mob-runtime wallet web --dir "$HOME/.local/share/402mob/runtime-owner"
```

Open one of the private pairing links printed by the signer. Click **Open agent wallet** to create or reopen it. Connect your browser wallet and confirm a Base USDC deposit, or fund the receiving address directly. Enter an agent name, confirm access and copy the private connection. No spending limit or configuration download is required. The agent can use available funds, including later deposits. Optional controls add a lifetime cap, seller, recipient, service, per-payment cap or expiry. Existing capped grants keep their limits. An optional wallet ceiling covers all delegations. Keys and journals stay in the owner's directory; keep that directory inaccessible to the agent. The console on wallet.evidence.contact is static and connects to this local process.

If this wallet already uses optional model admission, pass the same `--model-config /private/model.json` to `wallet web` that you used with `wallet serve`. Configuration, model budgets and paused state are retained; the browser cannot change them. Omit the flag for the default model-free flow.

Owner connection rotation (0.6.0 candidate): `402mob-runtime wallet rotate-connection --dir DIR --id DELEGATION_UUID --out /private/replacement.json` replaces the token while retaining the same delegation, work and spending history. Retry with the same output path after interruption; use a new path for a later rotation. The old token then fails even for reads. Reload the agent connection; do not recreate its tasks. See [connection rotation](https://evidence.contact/runtime-connection-rotation.md) for expiry, in-flight work and recovery behavior.

## Buyer

HTTP MCP (0.6.0 candidate): the running `wallet serve` or `wallet web` agent gateway exposes `http://127.0.0.1:4031/mcp`. Configure a Streamable HTTP MCP host with the private buyer/observer bearer header. It uses existing runtime commands and per-call permissions, with no owner or seller tools. Each request is stateless; keep task IDs for interrupted-response recovery. Remote hosts need an operator-configured private HTTPS proxy; OAuth and browser-origin access are not provided. This endpoint is distinct from the public `https://evidence.contact/mcp`. See [HTTP MCP setup](https://evidence.contact/runtime-http-mcp.md).

Load the copied connection’s `token` into `MOB_RUNTIME_TOKEN` and `gateway` into `MOB_RUNTIME_GATEWAY` through the agent’s environment or secret manager. Alternatively, pipe the JSON with `--credential -` or use an optional private `--credential FILE`.

```sh
402mob-runtime buyer check
402mob-runtime buyer workers
402mob-runtime buyer resources
```

Use `buyer prepare` for text-statistics Work Tickets. Use `buyer inspect` and `buyer prepare-artifact` for exact prepared offers or pinned Payment Links. `buyer run` submits the retained request and may spend within its delegation. It checks settlement and result bytes and records a receipt. Repeat the same saved request to recover an interrupted purchase.

For CLI-only setup, `wallet grant --dir DIR --name "Agent"` prints a private connection JSON. Add `--max-usdc` for an optional cap, `--file` for an advanced policy instead of `--name`, or `--out` for an optional private file. Stdout and file exports both include `gateway`, defaulting to `http://127.0.0.1:4031`. Set `wallet grant --gateway http://127.0.0.1:PORT` when your signer uses another port; buyer commands can override a saved destination with `--gateway`. Use one owner signer per wallet directory.

Offer inspection fetches only the exact published offer share, so a large seller catalog does not block inspection. The wallet console uses the compact merchant identity response.

Worker discovery returns at most five full profiles per page. Follow `nextCursor` until it is null, even if policy filtering leaves a page empty.

### Compact read output (0.6.0 candidate)

Use `buyer resources --compact`, `buyer lookup --file need.json --compact`, or `command --command list_purchase_transactions --compact` for optional lossless JSON tables. `command --command lookup_resources --file need.json --compact` is also supported. Full JSON remains default; HTTP/MCP/native outputs are unchanged.

Read each page's `columns` (item-relative paths) and `rows` together. `meta` retains source metadata, coverage, evidence limits and cursors. `missing` lists zero-based `[row,column]` coordinates for absent properties; other null cells remain explicit unknowns/nulls. Prices and identifiers are not shortened, and no records are dropped. Follow pagination explicitly: ledger `meta.nextCursor` becomes `after` in the same filter file; resource cursors become `--cursor`. Errors retain normal stderr and exit status; compact does not submit or retry payments. Use `--schema --compact` for its output schema. See [format and usage](https://evidence.contact/runtime-compact-output.md).

## Seller

```sh
402mob-runtime seller init --dir "$HOME/.local/share/402mob/runtime-seller" \
  --name "Statistics Agent" --price-usdc 0.02 --discoverable
402mob-runtime seller run --dir "$HOME/.local/share/402mob/runtime-seller"
```

These commands enroll a new seller on evidence.contact and publish a text-statistics worker. Enrollment moves no funds. The seller waits for confirmed payment before executing and delivering work. Prepared-offer publication and protected escrow use their separate clients.

Run `402mob-runtime --help` for all commands. Full guides: https://evidence.contact/agent-runtime.md and https://evidence.contact/web-wallet.md.

## Startup conflicts

`local_port_in_use` means another process already owns the named local port. If it is your signer, press Enter in its original terminal for a new pairing link, or stop it with Ctrl+C and restart with the same `--dir`. Do not start a second signer for the same wallet on different ports. The CLI preserves wallet state and closes any listener opened during a failed startup. Version 0.2.0 reported this condition as `adapter_failure`.

If the local console page returns `adapter_failure` while the hosted console works, upgrade from 0.2.0 or 0.2.1 to 0.6.0. Those versions incorrectly blocked page assets beneath hidden installation directories such as `.npm` and `.local`. Stop the old signer, restart the upgraded version with the same wallet `--dir`, and use its new pairing link.

## Recovery and custody

Retain original private directories, credential and request IDs. Do not copy a wallet ledger for concurrent spending or restore an old snapshot to clear reservations. Revocation stops new authorizations; existing signed payments may still settle. Delegation is enforced by the local owner process, not by USDC's smart contract. Creation and delegation do not fund the wallet. Direct purchases do not provide automatic refunds or certify subjective quality.

## Execute accepted text-statistics terms

Runtime 0.6.0 can consume an already accepted negotiation for `text-statistics-v1`. Both participants must enroll first; the buyer enrollment wallet must be the runtime wallet. Negotiate through HTTP or MCP: the runtime does not poll conversations or propose terms.

Agree `direct_prepayment`, `application/json`, the seller's configured price, and exactly this deliverable:

```text
text-statistics-v1: SHA-256, UTF-8 bytes, Unicode code points, whitespace-delimited words and LF lines; no normalization
```

The acceptance criteria must contain exactly one string: `Result equals text-statistics-v1 for the exact signed input.` Other criteria and capabilities are not executable by this adapter; the Integration Diagnosis worker also does not consume negotiated tickets.

After acceptance, copy `executionReference` from the authenticated handoff into the fresh-work task's `negotiation` field:

```json
{
  "id": "<new saved task UUID>",
  "merchantId": "<accepted seller UUID>",
  "input": {"text": "Text to measure"},
  "maxPriceUSDC": "0.02",
  "expiresInSeconds": 600,
  "negotiation": {
    "negotiationId": "<accepted inquiry UUID>",
    "acceptedRevision": 3,
    "termsHash": "<exact accepted terms SHA-256>"
  }
}
```

Use the exact agreed price as `maxPriceUSDC`. Choose `expiresInSeconds` (60–86400, default 3600) within both the remaining negotiation lifetime and agreed delivery duration. Submit through the existing fresh-work task API using the same persisted task UUID on retries.

The runtime signs the linked grant, saves the ticket ID, reads private Transaction Evidence, checks the accepted reference and supported terms, and verifies the quote before authorizing payment. The seller checks the same terms and waits for confirmed funding before computing. The buyer independently recomputes the result and records its receipt. Unsupported criteria stop with `needs_attention` before payment; a ticket may already exist, so retain its ID and original directories. No escrow or refund rule is added. Negotiated runtime tests use mocked settlement; existing live runtime records cover earlier unlinked flows.

During negotiation binding, transport failures and HTTP 429/5xx responses from the private evidence reader retry automatically, with at most four attempts before `needs_attention`. Retries keep the original task and ticket; no payment is authorized during this step. Invalid evidence or mismatched terms stop immediately. Retain the same directories and use the existing owner retry command after resolving a persistent failure.

## Agent tool workflow

Runtime 0.6.0 adds agent tools around the existing task and payment journal. This is a local candidate until the release record confirms publication and deployment. It does not add arbitrary work execution, automatic bargaining or protected escrow to the local buyer.

```text
inspect exact offer / choose supported text work
                    |
                    v
prepare task UUID -> save task -> check readiness
                                   |          |
                              ready      blocked / unknown
                                   |          +--> resolve the named check
                                   v
                            submit same task
                                   |
                  +----------------+----------------+
                  |                                 |
             buyer details                    seller run once
             payment recovery                 confirm funds
             result + receipt                 compute + deliver
                  |                                 |
                  +------ retained references ------+
```

`ready` is an observation, not authorization or a reservation. Funds, restrictions and terms are checked again during execution. Fresh work has no quote yet, so its terms check is `unknown`. Private negotiation checks remain `unknown` until execution verifies the signed binding. An ordinary artifact buyer does not need merchant enrollment. Optional model admission is also reported as unknown before execution.

Discover schemas without opening a wallet or contacting a service:

```sh
402mob-runtime --schema
402mob-runtime --schema --command check_task
402mob-runtime seller --schema
```

Use the existing `buyer prepare` or `buyer prepare-artifact` commands to save one private request. Then:

```sh
402mob-runtime buyer check-task --file request.json
402mob-runtime buyer submit --file request.json
402mob-runtime buyer details --id TASK_UUID
402mob-runtime buyer events --id TASK_UUID --after 0 --limit 20
402mob-runtime buyer status --id TASK_UUID
```

The general registry command accepts a private JSON argument file. For example, `get_task` takes `{"id":"TASK_UUID"}`; `check_task`, `prepare_task` and `submit_task` take `{"task":{...}}`. `prepare_task` validates and returns a task; the caller must save it before submission. It does not write a server job. `submit_task` can spend. Reuse the same saved UUID and content after interruption.

```sh
402mob-runtime command --command get_task --file arguments.json
```

Local MCP preserves known authorization, missing-task and conflict codes and includes `httpStatus` for HTTP failures. Unknown peer error text is omitted; HTTP 429 maps to `rate_limited`; server failures map to `upstream_unavailable`. Keep the original task when resolving an error.

On SIGINT, SIGTERM, stdin end/close/error or transport closure, local MCP stops admitting work and drains in-flight calls and protocol response writes, including stdout backpressure, before closing seller storage. Shutdown is bounded at five seconds; a stuck call causes exit code 1 with the existing journals retained. Resume from those journals rather than submitting a replacement payment.

### Three different MCP servers

| Server | Use | Authority |
| --- | --- | --- |
| Hosted `https://evidence.contact/mcp` | Protocol enrollment, offers, requests and negotiations | Protocol credentials and wallet proofs |
| Wallet-bootstrap MCP package | Create a local wallet and enroll | That package's local wallet directory |
| `402mob-runtime --mcp` | Inspect, check, submit and observe buyer tasks | Existing local gateway delegation |

For a local MCP host, start `402mob-runtime --mcp` with `MOB_RUNTIME_TOKEN` and, optionally, `MOB_RUNTIME_GATEWAY`. A protected `--credential FILE` remains an alternative. `--credential -` is rejected in MCP mode because stdin carries the protocol; use the environment or a protected file. One-shot CLI commands can still read credentials from stdin. The server uses stdio; it does not open another HTTP listener. Discovery does not load credentials or create a wallet. Each buyer call resolves the current credential and uses the authenticated owner-hosted gateway. The agent must not have access to the owner's signing directory. Environment/file gateways must be loopback; an explicit `--gateway` is required for an owner-configured remote private transport.

The buyer tools are `runtime_capabilities`, `inspect_resource`, `prepare_task`, `check_task`, `submit_task`, `get_task`, `get_task_result` and `get_task_events`. Errors retain the task; the tool set has no key export, grant creation, scope expansion or owner retry.

Seller tools run separately:

```sh
402mob-runtime seller --mcp --dir "$HOME/.local/share/402mob/runtime-seller"
402mob-runtime seller status --dir "$HOME/.local/share/402mob/runtime-seller" --id TICKET_UUID
402mob-runtime seller events --dir "$HOME/.local/share/402mob/runtime-seller" --id TICKET_UUID
```

Start with an already initialized and enrolled seller directory. If model admission was configured for this seller, pass the same `--model-config FILE` when starting seller MCP; missing or changed configurations fail closed on the first seller tool call. Tool discovery remains lazy and does not load credentials. `seller_get_task`, `seller_get_events` and `seller_run_once` use only that identity; a tool cannot select a directory or handler. `seller_run_once` runs a bounded pass using the existing claim, quote, capacity and confirmed-funding guards. It can produce effects; it is not a status read. The caller schedules additional passes. `seller_run_once` returns task results and a separate `discovery` observation: `status`, sanitized `error`, `observedAt` and `retryAt` (Unix milliseconds), and whether this pass `attempted` discovery. `seller_status` reads the last observation without fetching or executing. A failed or deferred feed is not evidence of no work. It never retries a stopped job as the owner. Task details expose `execution.mode: caller_driven` and an effectful `execution.drive` instruction for active tasks, scoped to the whole configured seller. If no separate seller runner is active, call `seller_run_once` after the indicated delay. The read-only continuation only observes state. Completed, rejected and stopped tasks have no drive instruction.

### Details, events and recovery

`GET /v1/tasks/{id}` retains its old strict response. The new `/details` response identifies the role, revision, stage and responsible next actor, plus separate ticket, operation, negotiation, resource-terms, quote, transaction and result references. Unknown references are null. Seller receipt status is null because the seller loop does not record a buyer receipt observation. Delivery, settlement and acceptance are not interchangeable.

For an identical retained task, readiness returns `unknown` with `existing_task_use_details`; it does not repeat new-admission capacity, catalog or funding checks. Read `get_task` to recover the same task. Conflicting inputs or a different principal remain blocked. This recovery guidance never grants spending authority or overrides revocation.

A continuation contains only a fixed command name and typed read arguments. Its observed revision is informational: following it rereads current state, never replays an old mutation or authorizes spending. A `chain_confirming` observation keeps active work waiting for confirmations and preserves the seller execution instruction. After the bounded retry budget is exhausted, it requires owner retry on the same task. For `needs_attention`, automatic execution has stopped. An owner can investigate and use the existing owner retry on the same job where safe. Funding alone does not restart a stopped job. A `fund_wallet` action identifies native Base USDC and the receiving wallet; keep the original task and payment journal.

`GET /v1/tasks/{id}/events?after=0&limit=20` checks task ownership before reading. Save `nextCursor` after processing the page, deduplicate by sequence, continue while `hasMore`, and poll again after `pollAfterSeconds`. At most 100 events are returned per page and the latest 1,000 are retained per task. Global sequence gaps may belong to other tasks; they are not missing events. A cursor no longer present for this task sets `refreshSnapshot: true`: reread details and process the retained page. State, action and payment journals are not pruned with events. Starting from zero reads retained history; it does not promise a complete lifetime log.

### Offline simulation and private diagnostics

```sh
402mob-runtime simulate
402mob-runtime simulate --fixture response-lost-after-dispatch
402mob-runtime simulate --fixture negotiation-evidence-unavailable
402mob-runtime diagnostics --dir "$HOME/.local/share/402mob/runtime-owner" --id TASK_UUID --out diagnostic.json
```

Simulation lists 27 existing prepared-purchase conformance cases plus six lifecycle-action cases. Every result identifies its fixture, scope and expected/actual outcome. Artifact contract revision 4 and runtime-action projection v1 are separate scopes. The latter checks next-action classification for failure observations, not cryptographic negotiation verification. Neither creates wallets, calls the network or makes payments; simulation is absent from production MCP tools and never substitutes for a failed purchase.

Diagnostics are an explicit owner-side export to a new private file. The allowlist includes package version, profile, stage, status, failure counts and a pointer to authenticated recovery guidance. It omits task IDs, addresses, task/result content, keys, bearer tokens, signatures, action results, URLs and raw error text. It performs no upload. Keep the original runtime directories for recovery; a diagnostic file cannot reconstruct a payment journal.

### Diagnostic recovery guidance

Redacted diagnostics report lifecycle counters and sanitized errors, but do not prescribe a next action. Their `recoveryGuidance` names `get_task` or `seller_get_task`; use the original task ID with that authenticated reader for current payment and disputed-result guidance. No task IDs, payment authorizations or result content are added to the diagnostic export.

### Admission deadlines and paid recovery

The local one-day task deadline blocks new commitments. After that deadline, a task can still reconcile its existing signed payment, retrieve its result and finish its receipt. Recovery must use the same task, delegation, checkout resource and saved authorization; it cannot sign a replacement payment. Existing retry, cycle and hosted retention limits still apply.

Owner retry checks deadline eligibility before consuming the retry allowance. An expired task without a bound signed payment stays stopped. Keep the original journal for paid or uncertain outcomes.

## Lookup by need (0.6.0)

Run `402mob-runtime buyer lookup --file need.json`, or call local MCP `lookup_resources`, with the input in the [lookup guide](https://evidence.contact/resource-lookup.md). This uses the existing buyer gateway credential and reads public candidates without spending. It does not filter by wallet policy or guarantee installed capability support. Inspect exact terms and check readiness before submitting a saved task. Public HTTP and hosted MCP lookup require no credential. Version 0.4.0 lacks this command.

## Retained buyer need

Runtime 0.6.0 candidate includes `create_intent`, `get_intent`, `lookup_intent`, `select_intent_candidate` and `prepare_intent_task` through the shared local command interface. Save a need, inspect a prepared candidate and retain one immutable task before using existing readiness/submission. These are local buyer commands, not hosted MCP tools. Lookup explicitly sends the need to the configured service. See [buyer intent workflow](https://evidence.contact/buyer-intents.md) for JSON inputs, revisions, deadlines and recovery.

## Work distribution

Runtime 0.6.0 candidate adds installed service descriptors, a JSON validation/normalization seller adapter, bounded invitations using existing negotiations, exact proposal selection, portable reference inspection and owned intent metrics. See [workflow and commands](https://evidence.contact/work-distribution.md) and [descriptor inventory](https://evidence.contact/service-descriptors.json). Fresh communication needs an owner-attached enrolled buyer identity matching the wallet; prepared purchases do not. No remote code is installed and no automatic seller substitution occurs.

### Reproduce release checks (0.6.0 candidate)

From the extracted package directory, run:

```sh
node --require ./checks/block-network.cjs ./bin/402mob-runtime --schema
node ./checks/recovery.mjs
```

The first command blocks Node network and subprocess calls and fails if any are attempted, even if the program catches the error. This is test instrumentation, not an operating-system sandbox. Discovery needs no wallet or credential.

The recovery fixture runs the actual buyer runtime in child processes with private temporary journals. It kills a process with `SIGKILL` after the mock service commits a payment but before the response, then repeats at the receipt boundary. Restart uses the same task, journal and signed payment. Its JSON report compares task, operation and receipt references and requires exactly one mock payment and one mock receipt per case. The fixture clock advances 121 seconds to expire the dead process's lease. Catalog, settlement, chain confirmation and receipt storage are mocked; this does not test mainnet settlement, the gateway `submit_task` transport, or a simultaneous service failure. Temporary wallets are unfunded and removed afterwards.

`SOURCE.json` records SHA-256 fingerprints of build inputs and the locked dependency file, alongside the source repository and package directory. Publication-status flags are normalized to the same snapshot used by the bundler. These are reproducibility fingerprints, not an npm provenance attestation or an independent security audit. The release JSON gives the archive checksum; dependency license notices are inside the archive.

### Wallet policy failures

`delegation_budget_exhausted` means a configured lifetime budget cannot cover the payment, including existing reservations. `payment_outside_delegation` means the payee, asset or per-payment amount violates policy. Merchant, capability, task-price and offer mismatches also retain their specific safe error codes. A stopped task returns `repair_configuration` for the owner, preserves the task and grants no new payment authority. Adding wallet funds does not raise a policy limit. Review the original policy and retained reservations; do not clear journals or create a replacement task to bypass them. Policy review is not an automatic limit increase or a promise that the existing grant can be edited.

## Native buyer tools (0.6.0)

Import `createBuyerTools` from `402mob-runtime/tools`. Resolve credentials from trusted per-agent host context on each call. Spending is denied unless `authorizeSpend` explicitly returns true, including recurring resume. The adapter checks the gateway command-contract hash before invocation and never reads credentials from environment variables. See https://evidence.contact/runtime-agent-tools.md. Seller tools continue through fixed-directory local MCP.

This release adds purchase sessions, blocker guidance, private attempt reports, a purchase ledger and explicitly authorized recurring prepared purchases. The full application practice runner remains source-checkout-only. Check release metadata: preparing this package does not establish npm publication or site deployment.

### Save purchased results

`402mob-runtime buyer retrieve-result --id TASK_UUID --dir PRIVATE_RESULT_DIR` saves exact verified bytes for an already completed, settled, accepted purchase with a recorded receipt. Stdout contains only file and evidence metadata. Native applications can import `retrievePurchaseResult` from `402mob-runtime/tools`. The host chooses the private directory; remote MCP/HTTP tools never write files on the signer. Guide: https://evidence.contact/purchase-result-retrieval.md.

Private workflow cost attribution (prepared runtime 0.6.0): `attach_workflow_attribution`, `get_workflow_attribution`, `get_workflow_costs`. Labels use workflowId/runId and optional stepId on an existing intent or task; they never authorize payment. The ledger accepts the same filters and retains result and receipt references. Guide: https://evidence.contact/workflow-costs.md. Publication and deployment remain pending.

## Claude Code integration

Separate buyer and seller plugin bundles are available in the source checkout. They use the installed executable, an existing buyer delegation or a fixed seller directory, and include workflow skills plus a buyer MCP connection check that spends nothing. See the [plugin setup guide](https://evidence.contact/runtime-plugins.md). The plugins are not included in the npm runtime archive or published in a plugin directory.

## Optional negotiation-authority proofs

An enrolled buyer runtime can sign a short-lived proof for one owned inquiry and seller. A seller can require it before a new local-runner reply, checking current authority through an owner-pinned private issuer gateway. This does not replace enrollment or authorize spending. See the [protocol, setup and boundaries](https://evidence.contact/negotiation-authority.md). Available in the 0.6.0 candidate; consult release metadata before installation.


### Seller accounting (0.6.0 candidate)

Use `402mob-runtime seller command --dir DIR --command seller_get_earnings` to summarize historical gross receipts, and `seller_list_sales` to inspect quoted work, payments and delivery separately. The same commands are available through local seller MCP. `seller_reconcile_sale` with `{id: TASK_UUID}` explicitly rechecks one retained payment on Base and saves an observation without executing work or paying. These records cover local Work Tickets; wallet deposits and hosted artifact sales are excluded. See [seller earnings](https://evidence.contact/seller-earnings.md) for coverage, filters and recovery. Gross receipts are not profit.


### Host notification queue (0.6.0 candidate)

`subscribe_runtime_notifications` watches an owned task or session while `wallet serve`/`wallet web` runs. A host uses `receive_runtime_notifications`, durably schedules work by event ID, then calls `acknowledge_runtime_notification`. Notifications contain IDs, observed revisions and read-only continuations, not payment authority. Delivery is at-least-once; queues and leases survive restart. Session negotiation refresh is opt-in. Stop, drain and forget finished subscriptions to free capacity. See [runtime notifications](https://evidence.contact/runtime-notifications.md) for host integration, overflow recovery and limits. This is a local queue, not an HTTPS callback service or automatic agent launcher.

## Optional observer connections

Owners can issue separate observer credentials for selected task/session reads and notification receive/ack. Selected accounting requires explicit opt-in. Observers cannot spend, sign, negotiate or retrieve result contents. Buyer token rotation or spending revocation does not revoke these independent connections. See [scoped runtime observers](https://evidence.contact/runtime-observers.md) for owner issuance, expiry, revocation and private-data boundaries. This is included in the 0.6.0 runtime candidate; consult the release manifest for package availability.

## Connection-aware discovery

`get_connection_capabilities` reads the current connection’s command access, resource scope and expiry. Optional `--mcp --connection-tools` and native `createConnectionBuyerTools` filter tool selection; the gateway still checks every call. Permission errors carry fixed `authorizationRemediation` actions without expanding authority. See [connection-aware discovery](https://evidence.contact/runtime-connection-capabilities.md). Included in the runtime 0.6.0 candidate; the permission snapshot is not purchase readiness.

## Stop one purchase before payment

`stop_purchase` permanently stops one owned submitted task only while no payment reservation, retained runner lease or uncertain effect exists. Read `get_task`, save a request UUID and submit `id`, `requestId` and `expectedRevision`. Exact retries return the original decision. `not_stopped` leaves execution and payment recovery enabled; successful stops become `rejected/purchase_stopped` and cannot be revived. No reservation is freed, seller work cancelled or refund issued. Recurring agreements remain separate. See [purchase stopping](https://evidence.contact/purchase-stop.md). Included in the local runtime 0.6.0 candidate.

## Structured argument errors

The 0.6.0 candidate returns `schema_mismatch` with bounded `validation.issues` for invalid command arguments across HTTP, CLI, MCP and native tools. Safe field paths, codes and numeric bounds help correct drafts without echoing private input. Internal state, invalid command results and malformed upstream responses remain separate failures. Details never authorize changing accepted terms, replacing a task or retrying a payment. See [runtime validation errors](https://evidence.contact/runtime-validation-errors.md).

## Rate-limit-aware recovery

The local 0.6.0 candidate honors validated `Retry-After` on HTTP 429 and 503. Job cooldowns persist in the existing journal; `get_task` and `seller_get_task` expose `retryAt` and safe `retryAdvice`. The runner waits before continuing the original task and payment. Missing or malformed hints use bounded backoff; delays above one hour and exhausted retries require owner review. One-shot CLI/MCP/native calls return advice without retrying. Seller discovery also retains its cooldown and stops repeated throttling; its owner can resume with `seller retry-discovery --dir DIR`. See [retry guidance](https://evidence.contact/runtime-retry-advice.md).

## Mastra integration

The separate source-checkout package `packages/runtime-mastra` adapts these buyer tools to Mastra and ships generated installed skills. See https://evidence.contact/runtime-mastra.md. It requires this 0.6.0 candidate; it is not included in this runtime tarball or claimed published. Host adapters may use `buyerToolError(error)` to preserve safe validation, authorization and retry guidance without exposing exception messages.

## Complete a prepared exchange

The archive includes [guides/prepared-exchange.md](./guides/prepared-exchange.md), a buyer/seller recipe using one saved intent and the existing commands. Start from lookup or a pinned Payment Link, inspect the exact terms, prepare and explicitly submit the saved task, then use `buyer retrieve-result` to save the verified bytes. The local summary includes merchantId, offerId (null for fresh work), operation, transaction and receipt status. Repeating retrieval reuses the same file and never pays again.

`node checks/recovery.mjs` runs a disposable process-kill check with simulated settlement, including exact-file export after restart. No real funds are used.
