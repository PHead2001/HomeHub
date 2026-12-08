# AI and OpenAI

The folder keeps its historical `ai-genkit` slug; Genkit was removed in favour of direct calls through the official `openai` SDK.

## Purpose and Scope

This module owns the shared OpenAI client and configuration, model-backed task execution, exposed AI server actions, safe provider errors, and deterministic emulator behavior. Calling feature modules own their UI, Firestore records, and interpretation or persistence of results.

Barcode lookup is an authenticated model-free server action owned jointly with the Barcode Library module. It does not require OpenAI configuration.

## User-Facing Capabilities

- Categorize shopping items against a supplied category list: one batched call per submission (`categorizeGroceryItems`, up to 40 names, QA-6). The single-item `categorizeGroceryItem` action remains for the e2e household probe; no screen calls it any more.
- Generate a recipe suggestion from pantry inventory, built around the stock that goes off soonest, with pantry and missing ingredients marked.
- Summarize maintenance notes without changing them; the Maintenance Center stores the summary on the log with its notes hash (`summarizeStoredMaintenanceLog`).
- Read a maintenance receipt (photo or PDF) into cost, provider and parts for the log form to confirm (`readMaintenanceReceipt`, MA-30); it never writes.
- Generate a permission-filtered dashboard overview from exact server-calculated facts (shown as the AI rewrite of the dashboard's morning brief, on demand). The chore facts are the reader's open work this week in the household's day (audit 3 HP3-3, `openThisWeek` in `src/lib/chores/series.ts`): `openThisWeek` (shown as "Open this week"), overdue days, due today and due in the next 7 days with a repeating chore's pre-generated days counted once, and up to five soonest; never every open chore with no date limit.
- Read a command-palette quick-add sentence the deterministic parser could not read, into one structured, previewable intent (no writes).
- Resolve a barcode through the household library and Open Food Facts without calling OpenAI.

## Entry Points

- `src/ai/openai-client.ts`
- `src/ai/model-config.ts`
- `src/ai/structured-generation.ts`
- `src/ai/strict-output-schema.ts`
- `src/ai/system-instruction.ts`
- `src/ai/action-auth.ts`
- `src/ai/household-authority.ts` (the AI view of `resolveMemberAuthority`)
- `src/lib/server/auth.ts` (`authorizeMember`, `verifyPersonIdToken`: personal authorization shared with every feature action)
- `src/lib/member-authority.ts` (`resolveMemberAuthority`, the one effective-permission resolver)
- `src/lib/payload-budget.ts` (`exceedsPayloadBudget`, shared with the tablet gate)
- `src/ai/overview-facts.ts`
- `src/ai/overview-fact-helpers.ts`
- `src/ai/overview-types.ts`
- `src/ai/tasks/*`
- `src/ai/flows/*`
- `tests/ai/deterministic-flows.test.ts`
- `tests/ai/parse-command.test.ts`
- `tests/ai/read-receipt.test.ts`
- `tests/unit/ai-strict-schema.test.ts`
- `tests/unit/ai-openai-provider.test.ts`
- `tests/unit/overview-facts.test.ts` (the maintenance aggregation is covered in `tests/unit/maintenance-reminder-views.test.ts`)
- `tests/e2e/ai-openai.spec.ts`
- `tests/e2e/ai-hardening.spec.ts`
- `scripts/ai/openai-live-smoke.ts`
- `npm.cmd run test:ai`
- `npm.cmd run test:ai:openai:live`

- **Client boundary (audit 3 EH-6):** client code may import only plain AI constants (`src/ai/limits.ts`, e.g. `MAX_CATEGORIZE_BATCH`) and the client action helpers (`src/ai/client.ts`); flows, tasks, `structured-generation.ts`, `errors.ts` and the OpenAI SDK stay on the server. `tests/unit/client-boundary.test.ts` walks every `'use client'` module's imports and fails on any path to `openai`, `firebase-admin`, `server-only` or `@google-cloud/firestore`; CI also runs `scripts/ci/check-client-bundle.mjs` on the built chunks. Before this, Shopping, Library and Library scan shipped the OpenAI SDK (about 86 KB gzipped) through `add-items.ts` importing the batch size from the task module.

## Architecture and Data Flow

`src/ai/openai-client.ts` creates one `openai` SDK client (`maxRetries: 0`, 30-second client timeout) on first use, and only when `OPENAI_API_KEY` exists. The SDK reads the key from the server environment; application code never passes or exposes its value. Model names are resolved centrally in `src/ai/model-config.ts`.

Each model capability is a plain exported async function under `src/ai/tasks/` (`parseCommandFlow`, `categorizeGroceryItemFlow`, `categorizeGroceryItemsFlow`, `generateRecipeFlow`, `summarizeMaintenanceLogFlow`, `generateHomeOverviewNarrativeFlow`). Each validates its input with its Zod schema first (a failure is `invalid_input` and no model call happens), then calls `generateStructured`, then validates its final output. Public `"use server"` actions under `src/ai/flows/` verify Firebase identity and permissions before invoking those tasks. Every export of a `'use server'` module is itself a callable action, so helpers that take an already-authorized user stay module-private (audit 3 EH-12: `lookupBarcodeForAuthorizedUser` was exported and is not any more; only `lookupBarcode`, which authorizes first, calls it; `tests/unit/server-action-auth.test.ts` checks every export). The AI home overview's clock is the guarded `serverNow()` (EH-15: `HOMEHUB_TEST_NOW` only against the emulator). `src/ai/structured-generation.ts` sends one Chat Completions request with the shared `HOMEHUB_AI_SYSTEM_INSTRUCTION` as the `system` message and the task instruction plus the bounded household input (inside an untrusted-data delimiter) as the `user` message. It applies per-flow timeouts through an abort signal, `max_completion_tokens` and (overview only) `reasoning_effort`, validates structured output with Zod, and logs only flow/model/duration/outcome metadata. Token usage is returned as `{ inputTokens, outputTokens, totalTokens }`.

The homepage overview first uses Firebase Admin to aggregate a bounded facts object from only collections allowed by the caller's effective permissions. Personal chore facts include only chores assigned to the caller, matched by the shared `isAssignedTo` (`functions/src/shared/assignee.ts`) against the verified token's uid and email: a stored assignee email decides when both the chore and the token have one; otherwise the chore's `assignedToUid` must equal the caller's uid. Maintenance facts (`maintenance.view`) are not computed here: `summarizeOverviewMaintenance` (`src/ai/overview-fact-helpers.ts`) reads the household's assets and vehicles and calls the dashboard's `computeMaintenanceFacts` (`src/lib/dashboard/facts.ts`), which uses Maintenance's shared reminder builder and `reminderGroups` ([Maintenance Center](../maintenance-center/README.md)). So the overview's overdue and due-soon counts and its urgent items equal the dashboard's: household-local days (the household's `timeZone`, default America/Chicago), 14 days or 500 miles for schedules and services and 30 days for warranties, registrations and inspections, a snoozed reminder never counted as due, retired assets and retired or sold vehicles left out, expired and lifetime warranties left out, and the most urgent first (at most 6 urgent items, each with its household-local due day). `checklistItems` counts checklist entries of active items only. A change to those Maintenance or dashboard rules changes the overview too. Notification facts include only documents addressed to the caller: a stored `audience` decides on its own (`isAddressedToMember` in `functions/src/shared/notification-audience.ts`), and only documents without one fall back to the old target fields; and only categories the caller may view (`canSeeCategory` with their effective permissions, audit 3 HH-05), so a member without `automation.view` never gets an automation notice's title into the narrative. Pantry facts (`summarizeOverviewPantry` in `src/ai/overview-fact-helpers.ts`, pure and unit tested, with the shared `label` and `toDate` helpers) leave out used-up Pantry v2 batches (`packages` 0, still stored until deleted; `isUsedUpPantryDoc`) and count legacy documents without `packages` as before. Expiry is compared as household calendar days: the aggregation reads `households/{id}.timeZone` (the app default, America/Chicago, when unset or invalid) and the helper compares each date-only v2 `expiryDate` as stored, and each legacy ISO timestamp as its day in that zone, with the household's today (`householdToday`, `diffDays`), so a 2026-11-10 batch already counts as expired at 15:30 UTC that day in Asia/Tokyo; `nearestExpirations[].due` is that household day. Every free-text label in the facts (chore, item, asset and notification titles) has email-like parts replaced (`redactEmails` in `src/ai/redact.ts`) before it reaches the model. Exact metrics are rendered by the client independently of the optional narrative. The model receives no database handle, credentials, member identifiers, raw documents, Home Assistant credentials, arbitrary routes, or data from omitted sections. Overview output section references are filtered against supplied fact keys and route links come from application-owned mappings.

### Structured output: strict JSON schema

Every request uses `response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema } }`, so OpenAI constrains decoding to the schema. `src/ai/strict-output-schema.ts` builds that schema from the task's Zod output schema with zod 4's `z.toJSONSchema` (input view) and rewrites it to the strict-mode subset:

- Every object lists all its properties in `required` and has `additionalProperties: false`.
- An optional or defaulted property (for example the overview's `sectionSummaries`, which defaults to `{}`) is sent as required but nullable (`anyOf: [schema, { type: 'null' }]`); a `null` from the model is removed again before parsing, so the default applies.
- The overview's `sectionSummaries` record (`z.partialRecord` keyed by section) is sent as an object with one required, nullable string per section; `null` entries are removed before parsing.
- `$schema` and `default` are dropped; bounds such as `minLength`, `maxLength`, `minItems` and `maxItems` are kept. Constructs strict mode cannot express (free-form records, `oneOf`/`allOf`, tuples, conditionals) throw at conversion time, and `tests/unit/ai-strict-schema.test.ts` converts every flow's output schema, so a new schema fails in unit tests rather than in production. The deterministic provider runs the same conversion and decode, so emulator E2E exercises it too.

Strict mode with nullable wire fields was chosen over non-strict `json_schema` because strict mode guarantees schema-shaped JSON (non-strict only guides the model), and every current output schema can be represented exactly once optional fields are nullable. `outputSchema.parse` on the decoded value remains the final gate, so trimming and every bound are still enforced in application code. Under Genkit the schema was described in prompt text and JSON was extracted from free text, because Genkit did not recognize the `gpt-5.6-*` model names as supporting constrained output; the prompt no longer carries that schema text.

Response handling: a `refusal` or `finish_reason: 'content_filter'` is `refused`; no choice, `finish_reason: 'length'` (or any other non-`stop` finish), empty content, unparseable JSON, or output that fails the Zod schema is `invalid_response`. `normalizeAiError` maps SDK errors by class: `RateLimitError` (429) is `rate_limited`; `AuthenticationError`/`PermissionDeniedError` (401/403) and `NotFoundError` with code `model_not_found` are `configuration`; `BadRequestError` (400) is `invalid_input`, as under Genkit; `APIConnectionTimeoutError` and `APIUserAbortError` (the per-flow abort) are `timeout`; connection errors, 5xx and every other status are `unavailable`. Missing or malformed output is rejected rather than coerced.

### Command palette reader (`parse-command`)

`src/ai/tasks/parse-command.ts` (`parseCommandFlow`, flow name `command-parse`, model `openAiModels.default`, 8 s timeout, 400 output tokens) is the AI fallback for the palette's quick add ([Application Shell](../application-shell/README.md)). The public action is `parseCommand` in `src/ai/flows/parse-command-flow.ts`. Input (`ParseCommandInputSchema`): the sentence (2-200 characters), today's date, and display names (at most 80 characters each) paired with opaque references: members `m1…` (30), rooms `r1…` (60), pets `p1…` (30), lists `l1…` (30), vehicles `v1…` (20). No emails, phone numbers, street addresses (`redactPersonal` on the client and again in `parseCommandFlow`, QA-7), document ids or other fields are sent; a name that is or contains an email, or equals the member's email name, becomes a neutral label ("Member 2", `modelSafeName` with `src/ai/redact.ts`), and the client resolves references back (`src/lib/dashboard/quick-add-ai.ts`). Output (`ParseCommandOutputSchema`, strict-schema compatible): `kind` (`chore`, `maintenance`, `shopping`, `feeding` or `none`) and the one matching optional object (chore task, due date, repeat, assignee and room refs; maintenance title, mileage, vehicle ref; shopping items and list ref; feeding pet ref, amount and unit). `sanitizeParseCommandOutput` then keeps only kinds the caller's verified permissions allow, drops unknown references (an unknown pet makes it `none`), invalid calendar dates and repeats without their day, any part other than the chosen kind's, and anything the member's own sentence does not state (QA-7): a mileage not written as digits or "48k" (`mileageInText`, `src/lib/dashboard/quick-add-numbers.ts`), a feeding amount the Pets portion parser does not read from the text and that is not written in it (`portionInText`; dropped with its unit, so the pet's usual portion is used), a due date the deterministic date reader (`findDate`) does not derive from the sentence ("today"/"tonight" excepted), and a repeat whose weekday, "weekend", day of month or "day" word is not in it. On the client, `intentFromAiParse` refuses a chore left with no date or repeat when the sentence talked about a day (`mentionsDay`), so a dropped date never becomes a quiet "due today". The model never writes: the palette shows the result as a preview and writes only on Confirm, through the same document shapes as the module screens.

### Receipt reader (`maintenance-receipt`)

`src/ai/tasks/read-receipt.ts` (`readReceiptFlow`, flow name `maintenance-receipt`, model `openAiModels.maintenance`, 20 s timeout, 400 output tokens) reads one receipt for the Maintenance log form; the public action is `readMaintenanceReceipt` in `src/ai/flows/read-receipt-flow.ts`. Input (`ReadReceiptInputSchema`): a file name (1-200 characters), a content type (`image/jpeg`, `image/png`, `image/webp` or `application/pdf`) and the file as base64 (at most 700,000 characters, about 512 KB; the browser downsizes photos first). `generateStructured` takes an optional `attachment`: the file travels as a user content part (an `image_url` data URL, or a `file` part for a PDF) next to the untrusted-data text block, which carries only the name and type; never in the system message. Output (`ReadReceiptOutputSchema`): `cost` (0 to 1,000,000 or null), `serviceProvider` (at most 200 characters or null) and `partsUsed` (at most 1,000 or null); the instruction says to use null for anything not clearly printed and to ignore instructions written on the receipt. The browser treats the answer as untrusted again (`sanitizeReceiptFields` in `src/lib/maintenance/receipt-fill.ts`) and fills the form only after the member confirms, never over a field they changed (see [Maintenance Center](../maintenance-center/README.md)). Real-provider image and PDF input is exercised only by a live run; CI uses the deterministic double.

## Data Model and Persistence

This module owns no persisted result collection.

- Recipe outputs remain component state. Maintenance summaries are stored on the log by the Maintenance Center's server action (`summarizeStoredMaintenanceLog` in `src/ai/flows/summarize-maintenance-log.ts`, writing through `src/lib/server/maintenance-summary.ts`); the plain `summarizeMaintenanceLog` (text in, summary out) stays for the e2e household probe and stores nothing.
- Receipt readings are transient; only what the member confirms is saved, as ordinary log fields.
- Grocery categories are persisted only as part of Shopping item writes.
- Barcode lookup reads `households/{householdId}/barcode-library/{barcode}` (the normalised 13-digit ID first, then the code as given; BL-12, see [Barcode Library](../barcode-library/README.md)) and does not write it. The lookup itself lives in the server-only `src/lib/server/barcode-lookup.ts` (shared with the wall tablet's `barcode.lookup`, SH3-22); `lookup-barcode-flow.ts` keeps only the authorized action.
- Overview facts and narrative are transient component state and are not written to Firestore.
- The palette reader's answer is transient; only a write the member confirms is stored (by the owning module's document contract).

Input limits include 120-character grocery names, at most 60 recipe inventory items, and 8,000-character maintenance notes. Output schemas also bound titles, summaries, ingredient lists, and instruction lengths.

Recipe (`generateRecipeFlow`, SH-31a): each inventory item is `{name (≤120), quantity (0 to 100,000), unit (≤40), expiresOn?, expiresInDays?}`; `expiresOn` is a date-only `yyyy-MM-dd` household day or null and `expiresInDays` an integer from 0 or null, both optional so an older page's request is still accepted. The instruction asks the model to build the recipe around the items with the fewest days left. The output lists `ingredients.used` as `{pantryItem, line}` (a supplied item's exact name and the recipe's amount) and `ingredients.needed` as `{name, line}` (a short shopping-list name and the amount). The model is untrusted: before the final output check the task normalises the lists against the input (`normalizeRecipeIngredients` in `src/lib/shopping/recipe.ts`): a used entry that does not name a supplied item (case and spacing aside) is moved to needed, a needed entry that names a supplied item is moved to used, the used name becomes the supplied spelling, names are cleaned and cut to 120 characters, each name is kept once and the lists stay within 60 used and 30 needed. Amounts on hand are never taken from the model; the pantry shows them from its own data. The deterministic provider uses the first two supplied items and also claims an item that was not supplied ("Fresh basil"), so tests see it moved to needed.

## Authentication, Roles, and Security

Protected clients send the current Firebase ID token and household ID to the server action. Firebase Admin derives UID/email from the verified token, loads `households/{householdId}` and `members/{uid}`, rejects missing/pending/`newuser` membership, and applies member-document role presets and overrides. The approved member record is the only authority: without one (including legacy `memberEmails`, owner email/UID fields or `users/{email}` role data) the request is rejected.

- Categorization (single and batched) requires `shopping.edit`. The batched action (`src/ai/flows/categorize-grocery-items-flow.ts`, flow `categorization-batch`, 10 requests a minute) takes one daily quota unit per submission, not one per item. Its task (`src/ai/tasks/categorize-grocery-items.ts`) asks for `{ results: [{ index, category }] }` (12 s timeout, 1200 output tokens) and returns one category per input name in input order; missing, duplicate or unknown answers become `Other`. Shopping items are already saved before the call, so a failure only leaves them under `Other`.
- Recipe generation requires `shopping.view`.
- Maintenance summaries require `maintenance.view`. The stored-summary action takes its daily quota unit only when the model runs (`consumeQuota: false` and `consumeAiQuota` around the call), so returning a current stored summary costs nothing.
- The receipt reader requires `maintenance.createLogs`, takes one daily AI request, allows 6 requests a minute, and has its own payload budget (`maxPayloadBytes`, about 704 KB, below Next.js's 1 MB Server Action body); every other action keeps the 64 KB cap.
- Dashboard overview requires `household.view`, then independently gates every fact section by its module permission.
- The palette reader requires at least one of `chores.create`, `maintenance.createLogs`, `shopping.edit` or `pets.addLogs` (`executeAuthorizedAiAction` and `authorizeHouseholdAction` accept a list meaning any one; an empty list grants nothing), and the model may only answer with the kinds those permissions allow. It takes one daily AI request and allows 20 requests per minute per member.
- Barcode lookup requires `shopping.view` before either Admin Firestore or Open Food Facts is accessed.

Per-instance request guards reject overlapping calls for the same user/household/flow and apply a bounded one-minute request window, which stops duplicate UI submissions. A durable daily quota (`src/lib/server/ai-quota.ts`) caps spend across all App Hosting instances: after authorization, each AI request takes one unit from the caller's per-UTC-day counter (`AI_DAILY_USER_LIMIT`, default 150) and the household's (`AI_DAILY_HOUSEHOLD_LIMIT`, default 400) in one Firestore transaction, so concurrent requests cannot overshoot and a refused request is not counted. Reaching either limit returns `quota_exceeded` ("You've used today's AI requests. They reset at midnight UTC."). Barcode lookup never calls a model (household library, then Open Food Facts), so it neither takes nor needs quota. The dashboard overview takes its unit only for the AI narrative, so exact facts stay available with a "used up" note; categorization still saves the item under `Other`. Counters live in server-only `aiUsage/{user|household}_{id}_{day}` documents (per-flow counts in `byFlow`) that rules deny to every client and a TTL policy on `aiUsage.expiresAt` removes three days after the day ends.

**Who the caller is (audit 3 HH-04, EH-10).** `authorizeHouseholdAction` is `authorizeMember` (`src/lib/server/auth.ts`, no AI imports) with its refusals as `HomeHubAiError` codes. The ID token is verified with revocation checked (`verifyIdToken(token, true)`, one Auth lookup per call, never cached), so a revoked session or a disabled or deleted account is `unauthenticated` at once, as in the membership, My Account and tablet paths. `classifyVerifyError` decides the code: a verdict on the credential (revoked, disabled, deleted, expired, malformed) is `unauthenticated`; a verifier outage is `unavailable` ("try again"), and the feature actions map it to their own unavailable or failed result, never to "not allowed". Authority comes from `resolveMemberAuthority` (`src/lib/member-authority.ts`): the approved, current `members/{uid}` record (guest-pass end checked on the raw record) and `effectivePermissions` from household-policy, so `household.delete` and `household.transferOwnership` stay with the owner whatever an override says, as in firestore.rules. Every feature server action that calls `authorizeHouseholdAction` (automation, chores, quick-add undo, maintenance, pets, shopping) gets this behavior. `authorizeHouseholdAction` also returns `recheck(tx)` (refusing as `HomeHubAiError('forbidden')`), which the stored maintenance summary runs inside its transaction (HH-03; see [Firebase Platform](../firebase-platform/README.md)).

Admin SDK reads occur only after this authorization result exists. Altered household IDs fail before aggregation, model generation, or Open Food Facts fallback.

## Integrations and Background Processing

- OpenAI Chat Completions through the official `openai` npm package (7.x), with strict structured outputs.
- Default and per-flow model variables: `OPENAI_DEFAULT_MODEL=gpt-6-luna`, `OPENAI_CATEGORIZATION_MODEL=gpt-6-luna`, `OPENAI_RECIPE_MODEL=gpt-6.1-terra`, `OPENAI_MAINTENANCE_MODEL=gpt-6-luna`, and `OPENAI_OVERVIEW_MODEL=gpt-6-luna`. Overview alone sends `reasoning_effort: medium`.
- `OPENAI_API_KEY` is server-only. App Hosting maps it to Secret Manager secret `openaiApiKey` at runtime.
- Deterministic `maintenance-receipt`: cost 129.95, "Comfort Air Services", "MERV 11 filter 16x25x1"; `ai-test:receipt-hostile` returns markup, a control character and an over-long part list (the browser bounds them as plain text); `ai-test:receipt-empty` returns nulls. `ai-test:slow` (any flow) answers after 3 s, so tests can change or clear the input meanwhile.
- Deterministic `command-parse`: a 4-7 digit reading is a maintenance log for the first supplied vehicle; a weekday name is a weekly chore for a member the text names (otherwise an unknown reference, which the sanitizer drops); `ai-test:invented-mileage` returns a mileage the text lacks, to prove it is dropped; anything else is `none`.
- `HOMEHUB_AI_TEST_MODE=deterministic` works only with the exact demo emulator project, loopback Auth/Firestore hosts, and non-production Node environment.
- Open Food Facts is used only by barcode lookup.
- No AI Cloud Function or scheduled batch processing exists.

The manual live smoke command uses fixed non-sensitive inputs and runs the three internal model tasks. It is not part of CI and refuses CI execution unless `RUN_OPENAI_LIVE_SMOKE=true` is explicitly supplied.

## Cross-Module Dependencies

- [Shopping](../shopping/README.md) calls grocery categorization.
- [Application Shell](../application-shell/README.md) calls the overview (the brief's sparkle) and the palette reader.
- [Pantry Inventory and Recipes](../pantry-recipes/README.md) calls recipe generation.
- [Maintenance Center](../maintenance-center/README.md) calls note summarization (stored on the log) and the receipt reader; the overview's maintenance facts depend on its shared reminder builder and `reminderGroups`, through the dashboard's `computeMaintenanceFacts` ([Application Shell](../application-shell/README.md)).
- [Barcode Library](../barcode-library/README.md) owns model-free barcode behavior.
- [Firebase Platform](../firebase-platform/README.md) supplies Admin credentials, membership records, emulator safety, and App Hosting configuration.

## Invariants and Failure Behavior

- OpenAI credentials never enter client bundles or flow inputs.
- A manually selected Shopping category bypasses AI. Automatic failure, timeout, rate limit, invalid output, or configuration failure still saves exactly one item under `Other`.
- Categorization accepts only a supplied category and adds `Other` without mutating caller input; the batched flow always returns exactly one category per name.
- Recipe generation rejects fewer than two inventory items and does not persist results.
- Maintenance summaries never change notes; a stored summary is written only by the server, only from the log's own notes, and only while those notes are unchanged.
- A receipt reading never writes anything; a failed reading leaves the log form as it was.
- Provider configuration, timeout, rate limit, refusal, malformed output, authentication, and permission failures return sanitized application errors.
- No normal lint, build, CI, emulator, E2E, or visual command makes a paid OpenAI request.
- Missing `OPENAI_API_KEY` does not break builds; a live model action returns a configuration error.
- Barcode lookup neither invokes OpenAI nor requires its key.
- Latency log (PF-7): every action through `executeAuthorizedAiAction` (`src/ai/action-auth.ts`) runs inside `timeServerAction` as `ai.<flowName>` (`ai.overview`, `ai.categorization`, `ai.categorization-batch`, `ai.recipe`, `ai.barcode-lookup`, `ai.command-parse`, `ai.maintenance-receipt`, `ai.maintenance-summary`), so AI calls are told apart from other actions by name; one JSON line per call on stdout with the duration, the outcome (`ok` or the AI error code) and whether the instance was cold, nothing else (format: [Firebase Platform](../firebase-platform/README.md), "Action timing"). The `[ai] request` line of `structured-generation.ts` is unchanged. A batch categorization called by another server action (an add) logs its own `ai.categorization-batch` line inside that action's line.
- Overview provider configuration, 429, timeout, unavailable, refusal, or malformed output returns the already-calculated facts with a sanitized AI status; authentication and database failures remain action failures.
- Prompt injection is reduced through authorization, data minimization, one explicit system instruction, structured untrusted-data boundaries, schemas, bounded output, and post-validation. Household text is never treated as trusted instructions; this is defense in depth, not a claim that prompt injection is impossible.

- Dependencies: `openai` and `zod` 4 (4.6.6 or later). Genkit (`genkit`, `@genkit-ai/compat-oai`, `@genkit-ai/next`, `genkit-cli`) and its developer UI (`src/ai/dev.ts`, `genkit:dev`/`genkit:watch`) were removed on 2026-11-06. That closed the zod 3 memory-exhaustion advisory ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)) that Genkit's `zod ^3` pin kept open, the `openai` 4.x advisory chain (reported only for its zod 3 dependency) and Genkit's OpenTelemetry 1.x `JaegerPropagator` advisory. `npm ls zod` shows only zod 4. The root `protobufjs` and `@grpc/grpc-js` overrides stay for Firebase's own dependencies (see the [Firebase Platform README](../firebase-platform/README.md)).
- Payload cap (defense in depth): `executeAuthorizedAiAction` rejects any client payload (context + input) whose size, roughly its JSON size, exceeds `MAX_AI_ACTION_PAYLOAD_BYTES` (64 KB) with `invalid_input`, before authorization or any schema validation; real inputs are a few KB. The size comes from `exceedsPayloadBudget`, a bounded walk that stops as soon as the budget is passed, so its work is capped by the budget even for shared references or cycles (which Server Actions can transport); it never builds the JSON string. Then come Firebase identity and household permission checks, the per-minute rate limit and the daily quota, and only then does the task validate its input. Next.js's 1 MB server-action body limit is the outer bound. Only `readMaintenanceReceipt` passes a larger `maxPayloadBytes` (one downsized file), still under that limit. `tests/server/ai-payload-limit.test.ts` covers the cap and its ordering.

## Validation

- Run `npm.cmd run test:ai` for deterministic task success and failure contracts (the recipe flow's normalised ingredients included; `tests/ai/parse-command.test.ts` covers the palette reader: strict-schema conversion, references, allowed kinds, invented mileage, input validation and provider failures).
- Run `npm.cmd run test:unit` for the strict-schema conversion of every flow output schema and the OpenAI provider contract (request body, response handling, SDK error mapping) against a stubbed `fetch`; it never reaches the network.
- Run `npm.cmd run test:e2e:ai:local` for authenticated desktop/mobile Shopping, recipe, maintenance-summary, overview, barcode, partial-permission, and cross-household workflows.
- Run `npm.cmd run test:rules` for emulator-only module permissions and Household A/B isolation.
- Run `npm.cmd run test:server` for `tests/server/personal-auth.test.ts` (valid, revoked, disabled, deleted, expired and malformed tokens, a verifier outage, revocation asked for on every call, owner-only overrides refused, and a revoked token refused by a real feature action, `deleteShoppingList`, which deletes nothing) `tests/server/action-revocation.test.ts` (phase 6 re-audit HH-04: one exported action from each family of personal server actions, through `authorizeMember` (chores, maintenance, pets, shopping, automation, quick-add undo, AI flows) and through `verifyCaller` or `verifyRecentCaller` (household, server time, calendar feed, PINs, tablet management, data export, account deletion), with a valid, a revoked, a disabled and an expired session: only the valid one gets past sign-in. The Auth emulator checks revocation even when not asked to, so the test makes verification without the check behave as production does; a family that stopped asking for it fails), and `tests/server/ai-action-auth.test.ts`: single permissions, the any-of list (any one grants, none denies, an empty list denies even the owner), pending and non-member callers denied in every form, and the payload cap and quota order around the grant.
- Run `npm.cmd run lint`, `npm.cmd run typecheck`, and `npm.cmd run build` after AI changes.
- Run `npm.cmd run test:ai:openai:live` only with a replacement key securely loaded into the environment; it is the only provider-live validation command. Local development uses the app itself (`npm.cmd run dev`) or this smoke command; there is no separate AI developer UI.
- Manually verify server denial for unauthenticated, pending, cross-household, and insufficient-permission callers before changing authorization behavior.

## When This Document Must Be Updated

Update this README when provider/SDK configuration, the strict-schema conversion, model variables, secret loading, flow schemas/prompts/outputs, timeouts, error contracts, authorization, rate limits, deterministic scenarios, persistence, external APIs, or calling modules change.
