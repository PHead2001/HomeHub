# Automation engine: security design (HH-A01)

**Status: design only (phase 5 of audit 3's security remediation, 2026-12-05). Nothing described here is built.** The engine itself is build step 7a. Automatic execution stays off until the acceptance tests in section 10 pass on the built engine. This document fixes the security contract that build must meet, so the guardrails are designed in rather than added later.

Module READMEs describe current behaviour; this file describes planned behaviour. When the engine ships, its module README replaces the relevant parts of this file, and section 10's tests become that README's validation list.

## 1. Scope and binding rules

**What the engine is.**
- Modules record **events**: structured facts about something that happened or became true.
- Per-household **rules** (a trigger, conditions, actions and a mode) are evaluated by a server-side **runner**.
- The runner carries out a rule's **actions** only through the same authoritative operations a person's button uses.

**Binding rules this design must keep (owner decisions):**
- **AI never executes.** AI may draft a rule or explain a run; it never enables a rule and never performs an action. The deterministic layer authorizes, validates and runs everything (OD-5, trust level 4).
- **A rule can't do anything its owner couldn't.** Every action is authorized as the rule's owner when it runs, not when it was saved. Actions use the owner's current permissions in the same transaction as the write (HH-03, HH-04).
- **Information inherits the permissions of its source.** A run's history, a suggestion or a notice never reveals a record its viewer can't read (HH-05).
- **Device scope stays narrow.** In 3.0, device actions are lights, fans and approved scenes only: never locks, alarms, garage doors or cameras (OD-27). New device classes add their own capability policy.
- **HomeHub supplements, never replaces,** dedicated safety systems and Home Assistant's own safety automations. Pausing HomeHub never disables them.
- **Automatic execution needs its gates.** No rule runs in an automatic mode before phases 0 to 4 (done) and HH-A01's acceptance (section 10). Suggest mode has its own security requirements, which this design also covers.

**Build prerequisites (step 7a's gates):**
- EH-13: shared operations no longer depend on the wall-tablet module.
- EH-23: Pets, Shopping and Pantry mutations are server-authoritative, with parity tests.
- EH-25: every server notice writer goes through `createNoticeAs`.
- EH-11: per-operation permission tables (before the first rules).

The runner may only call an operation that already exists as one authoritative implementation.

## 2. Threats this design answers

| # | Threat | Answered by |
|---|---|---|
| T1 | A forged event (written by a client, or shaped by an attacker) triggers a rule | Section 3: server-only collection, producer allowlist, schema validation |
| T2 | The same event is delivered twice, or two runner instances process it | Section 5: run claim by deterministic id; effect ids |
| T3 | The rule's owner lost a permission, or left, before the run | Section 5: authority re-read inside each action's transaction; section 7 |
| T4 | Rules trigger each other in a loop, or one event fans out without bound | Section 6: causation chain, depth and repeat limits, execution budgets |
| T5 | A Home Assistant command timed out after it took effect; a retry repeats it | Section 4: external actions record "uncertain"; no automatic retry of uncertain outcomes |
| T6 | An old event (an offline tablet replaying) acts on a world that has changed | Section 6: maximum event age, current-state precondition |
| T7 | A scene was edited in Home Assistant to include something out of scope | Section 4: `confirmSceneSafeNow` at command time, fail closed |
| T8 | Emergency stop races an action in flight | Section 8: pause read inside each internal action's transaction; in-flight external commands reported |
| T9 | AI proposes an action outside the catalogue or beyond the owner's authority | Section 9: catalogue-only actions, schema validation, AI drafts can't enable |
| T10 | A future local runner and the cloud runner both act on one event | Section 11: one claim document coordinates every runner |
| T11 | An execution storm runs up cost or floods members | Section 6: durable per-rule and per-household budgets (`rateBudgets`) |
| T12 | A rule or event crosses households | Every path is under `households/{h}`; the runner never takes a household id from event content |

## 3. Event contract

Events live in `households/{h}/automationEvents/{eventId}`. Firestore rules deny every client read and write (`allow read, write: if false`), like `rateBudgets`; only the Admin SDK writes them.

| Field | Meaning |
|---|---|
| `type` | A name from a fixed list (`pantry.low`, `maintenance.dueSoon`, `chores.allDoneToday`, `ha.sensor.leak`, ...). Unknown types are refused. |
| `version` | The payload schema version for that type. The runner refuses a version it doesn't know. |
| `householdId` | Must equal the path's household. A mismatch is refused (T12). |
| `resource` | Stable ids of what the event is about (`{ kind: 'pantryItem', id }`). Never names or emails. |
| `occurredAt` | When it happened. For a queued offline operation, the queued time the operation already validates. |
| `recordedAt` | Server time when it was written (`serverNow()`, `src/lib/server/clock.ts`). |
| `producer` | The operation that wrote it (`pantry.consume`, `upkeep.maintenance`, `ha.poll`), from an allowlist per type. |
| `transitionKey` | For state-transition events: what armed it (for example "below threshold since restock X"), so a crossing fires once. |
| `causation` | `{ depth, ruleIds[] }`: `depth` is 0 for events from people or schedules. An event an automation's action produced carries its run's chain plus that rule. |
| `payload` | Typed, versioned fields for the type. No free text that the runner interprets. |

**Deterministic ids.** `eventId` is a hash of type, household, resource and `transitionKey` (or the producing operation's id), as notifications already use deterministic ids (`src/lib/automation/alerts.ts`).

**Transactional emission (the outbox).** Emission runs inside the operation's own transaction, in two parts, because Firestore needs every read before any write:
- `prepareEvent(tx, event)` reads the event's id during the read phase.
- `writeEvent(tx, prepared)` creates the event only if that id didn't exist; an existing id writes nothing.
- The duplicate check is an explicit read, as in `createNoticeAs` (`src/lib/server/notices.ts`). A bare `tx.create` on an existing id would fail the whole transaction and roll back the data change with it.
- The change and its event commit together or not at all. A data change can't succeed while its event is silently lost, and a repeated event never blocks the change.
- Scheduled detection (upkeep, Home Assistant polling) emits in the same transaction that records the detected state, so the state and its event can't disagree.

**What an event claims.** An event says what was recorded, not what is true in the house. `pet.mealMissed` means no feeding was recorded, never that the pet wasn't fed (owner rule). The runner re-checks current state before acting (section 6).

**Retention.** A TTL on `expiresAt` removes events after a bounded period (recommendation: 30 days), so unused events don't pile up before the engine ships.

## 4. Rules and the action catalogue

**Rule document** (`households/{h}/automationRules/{ruleId}`, written only by server actions):

| Field | Meaning |
|---|---|
| `revision` | Increases on every change. A run records the revision it used. |
| `ownerUid` | The person whose authority the rule runs with. Set by the server from the creator's verified token, never from client input. |
| `status` | `draft`, `awaiting_owner` (a revision the owner hasn't accepted), `enabled`, `disabled`, or `needs_review` (owner lost access, a target was deleted, a scene left the approved scope). |
| `mode` | `suggest`, `automatic` or `silent`. Limited per action (below). |
| `trigger`, `conditions` | An event type and typed conditions (who, room, time window in the household's time zone, quiet hours). No expressions or code. |
| `actions` | An ordered list of catalogue entries with typed parameters. |
| `maxEventAgeMs` | The oldest event this rule acts on. Each action type has a default. |
| `createdBy`, `aiDrafted` | Provenance. An AI-drafted rule starts as `draft`. |

Creating, enabling or changing a rule needs `automation.manage` through a personal account or a PIN-level tablet session (OD-5, trust level 3). Enabling is always a person's act.

**Action catalogue.** Every action is a fixed entry with its operation, permission, kind, allowed modes, effect key and retry policy.

| Action | Calls | Owner needs | Kind | Allowed modes | Retry policy |
|---|---|---|---|---|---|
| Add to a shopping list | Shopping add (EH-23 operation) | `shopping.edit` | internal | suggest, automatic, silent | Deterministic effect id; transaction retry only |
| Create a notice | `createNoticeAs` (`src/lib/server/notices.ts`) | the source module's view permission, per recipient (HH-05) | internal | automatic (urgent leak notices: never silent) | Deterministic notice id (`duplicate` outcome) |
| Suggest a chore redistribution | Chores redistribution suggestion | `chores.edit` | internal | suggest; automatic only with explicit approval | Deterministic effect id |
| Run a scene | `controlEntityAs`, channel `automated` | `automation.control` | external | suggest, automatic; silent only with explicit approval | Never retried automatically; outcome reconciled |
| Set a light or fan to an absolute state | `controlEntityAs`, channel `automated` | `automation.control` | external | suggest, automatic | Retry only after a state read-back shows it didn't take effect. Toggles are not in the catalogue. |
| Record medication | none | | | never automatic (owner rule) | |

The modes column follows the owner's recommended matrix, which can be adjusted with a written reason. "Never automatic" for medication and "urgent leak notices always notify" are owner rules.

**External actions are not exactly-once.**
- `controlEntityAs` (`src/lib/server/home-assistant-control.ts`) already limits commands to lights, fans and scenes. It charges the durable `automated` budget, which is separate from people's `interactive` budget (HH-09), and checks a scene with Home Assistant right before it runs (`confirmSceneSafeNow`, HH-02).
- The engine adds a run-ledger entry before the command (`pending`) and after it: `succeeded`, `failed` or `uncertain`, where a timeout or a lost answer is uncertain.
- A read-back of the entity's state turns "uncertain" into "succeeded" or "failed" where Home Assistant can say.
- An uncertain outcome is never retried automatically. It goes to "Needs attention".

## 5. The runner

One Cloud Function triggered by an event's creation, with retries enabled, because every step below is idempotent. For each enabled rule whose trigger matches:

1. **Validate the event.**
   - Known `type` and `version`, a producer allowed for the type, and `householdId` equal to the path.
   - A payload valid for its schema, and causation within limits.
   - Anything else is refused and logged as `invalid_event`. No rule runs. (T1, T12)
2. **Claim the run.**
   - Read `households/{h}/automationRuns/{eventId}__{ruleId}` in a transaction. If it doesn't exist, create it as `running` with the rule's revision and a lease (an expiry time).
   - **A finished claim** (`ran`, `skipped`, `failed`, `partial`) is a duplicate delivery: stop and acknowledge (T2).
   - **An unfinished claim whose lease is still live** means another instance may be working on it. This delivery must not acknowledge the event as done: it fails so the trigger's retry comes back later.
   - **Leases are fenced.** The claim holds a `leaseToken` that increases on every takeover, and each worker carries the token it claimed with. Every action transaction (step 5) also checks that the run's `leaseToken` still equals the worker's and that its lease hasn't expired. A worker that stalled and lost its lease therefore writes nothing.
   - **An unfinished claim whose lease has expired** is taken over with a new lease and a higher `leaseToken`. The run resumes from its per-action ledger, never restarted blind:
     - an action already `succeeded` or `uncertain` is not repeated;
     - an external action left `pending` is treated as possibly applied, since the worker may have crashed after Home Assistant acted but before the outcome was saved. It is reconciled by read-back (scenes, which have no readable result, are not re-run) and recorded `succeeded`, `failed` or `uncertain`. It is never re-sent blind.
   - **Durable recovery:** retries are bounded, so hourly upkeep also resumes runs left `running` past their lease. A crash can't strand a run once the trigger stops retrying.
3. **Check, in this order, and record the first reason that stops the run** (each reason is shown in the history):
   - household paused (`paused`);
   - rule not enabled, or its revision changed since the claim (`rule_changed`);
   - event older than `maxEventAgeMs` (`stale_event`);
   - causation limit reached (`loop_limit`);
   - execution budget spent (`budget_exhausted`);
   - conditions false (`conditions_not_met`);
   - the owner no longer authorized (`owner_not_authorized`, with the rule set to `needs_review`);
   - the current state no longer calls for the action (`no_longer_needed`, for example the item was restocked meanwhile). This early check saves work; the authoritative one is inside the action's transaction (step 5).
4. **Suggest mode** creates one suggestion notice (deterministic id) for authorized recipients and stops. Accepting it later runs the action as the accepting person, through the normal button path.
5. **Automatic modes** run each action in order, each with effect id `{runId}:{index}`:
   - **Internal action:** one transaction that first re-reads three things:
     - the pause state;
     - the rule, which must still be `enabled` at the revision the run claimed;
     - the owner's membership record, through an automation-owner `TxAuthorityCheck` like `authorizeMember(...).recheck` in `src/lib/server/auth.ts`.

     It then re-reads and validates the action's **source-state precondition** (for "add dog food", the pantry item's current stock and the list's open items). Each catalogue action declares its precondition as reads plus a check, like `createNoticeAs`'s `source`. The authoritative operation it calls (for example `addShoppingItemsAs`) reads only its own documents, so the engine adds these reads to the same transaction. Finally it checks the effect id, writes the effect and records the action's outcome on the run.

     A pause, an edit, a disable, a revocation or a source change (a restock) that commits first is always seen, including between the actions of one run. The action is then skipped with its reason.
   - **External action:** an atomic per-action **reservation** before the command. One transaction:
     - re-reads the same three (pause, rule, owner) and the lease token;
     - creates the action's ledger entry as `pending` only if no entry exists;
     - records the worker's token and a **send deadline** well inside the lease.

     The worker sends only if that reservation committed and its own clock is still before the send deadline. The request timeout is shorter than what is left of the lease, so a takeover (which waits for lease expiry) can never overlap a send that started in time. A stalled worker that wakes after its deadline abandons the action, and the takeover reconciles the `pending` entry instead. As with the scene check (HH-02), the remaining gap between the last check and the command is one bounded request, never an unbounded one. Then the ledger rule in section 4 applies.
   - A multi-action rule records each action's outcome. A retry repeats only actions whose outcome is `failed` and whose policy allows it.
6. **Record the run's outcome:** `ran`, `skipped` with a reason, `failed` with a reason, or `partial`, plus the per-action outcomes.

**Automation actor.** Operations take an `OperationContext` (`src/lib/server/operation-context.ts`). The engine adds an `automationOperationContext` beside the personal and device ones:
- the actor is the owner's uid and name, with `automation: { ruleId, revision, runId }` stored as attribution;
- `authorize` is the owner re-check above;
- `opId` is the effect id, so the operation's own idempotency covers the effect.

## 6. Guardrails

| Guardrail | Mechanism | Reuses | Enforced in |
|---|---|---|---|
| Transactional emission | `emitEventInTransaction` in the operation's transaction | EH-23 operations; upkeep's per-household transactions | each producer |
| Loop prevention | `causation.depth` at most 3; refuse when the rule is already in `causation.ruleIds`; record `loop_limit` with the chain | | runner step 1 and 3 |
| State transitions | `transitionKey` plus a per-resource armed or fired record. Fires once on crossing; re-arms only after the state goes back. On first enable, the current state is evaluated once with the same id. | deterministic ids as in `alerts.ts` | producers; event id |
| Execution-time authorization | Owner's membership re-read in each action's transaction; `resolveMemberAuthority` (`src/lib/member-authority.ts`) decides | HH-03 recheck pattern | runner step 5 |
| Retry and reconciliation | Run claim, effect ids, per-action ledger; external outcomes reconciled, uncertain not retried | notice ids (`createNoticeAs` `duplicate`), device op ledger pattern (`src/lib/server/device-gate.ts`) | runner step 2 and 5 |
| Dry run | The same pipeline with no claim and no writes, reporting what each action would do or why it would skip | | server action |
| Execution history | `automationRuns` documents with reasons and per-action outcomes, permission-scoped (HH-05), credentials redacted, TTL retention | | runner |
| Emergency disable | Section 8 | | runner step 3 and 5 |
| Stale-event protection | `maxEventAgeMs` and a current-state precondition per action | device `stale_intent` idea | runner step 3 |
| Deterministic event and effect ids (HH-A01) | Section 3 and step 5 | | producers, runner |
| Durable retry and execution budgets (HH-A01) | `takeRateBudgets` keys `automation:rule:{h}:{ruleId}` and `automation:household:{h}`, failing closed; Home Assistant commands also hit the `automated` control budget | `functions/src/shared/rate-budget.ts` | runner step 3 |
| Reconciling uncertain Home Assistant results (HH-A01) | Ledger `pending` → `succeeded` / `failed` / `uncertain`; read-back; "Needs attention" | `controlEntityAs` | runner step 5 |

## 7. Ownership, targets and scope changes

- **An owner who loses a permission, or leaves, is never silently replaced.** The run is skipped (`owner_not_authorized`) and the rule becomes `needs_review`.
- **A rule never borrows someone else's authority.** Whoever enables or edits a revision must hold every permission its actions need, as well as `automation.manage`.
  - **Making someone else the owner** (reassignment) creates a revision in `awaiting_owner`. It runs only after the new owner explicitly accepts that exact revision, and the new owner must hold every permission its actions need.
  - **When a manager other than the owner edits a rule,** the edit is a new revision that also waits in `awaiting_owner` until the owner accepts it. Otherwise one manager without `automation.control` could hand a scene rule to someone with it.
- **A deleted target** (a shopping list, an asset) also puts the rule in `needs_review` (`target_missing`).
- **A scene that leaves the approved scope** stops: `confirmSceneSafeNow` refuses it (`scene_out_of_scope`) and the rule goes to `needs_review`.

## 8. Emergency stop

State lives in `households/{h}/automationSettings/state`: `paused`, `pausedAt`, `pausedBy` (a person, or a device and its actor), `resumedAt` and `revision`.

**Eligibility is durable, not just the current switch.** An event is eligible only when it was recorded while the household was running: not paused at the time, and after the most recent `resumedAt`. So an event recorded during a pause, or before it, whose delivery is delayed until after resuming is skipped as `paused`. Producers don't read the settings; the runner compares the event's `recordedAt` with the stored state, and `resumedAt` only moves forward.

- **Who:** pausing is one tap for any member with `automation.view` on a personal device, and from registered tablets. Resuming needs `automation.manage` through a personal account or a PIN.
  - Recommended defaults, open for decision (section 12): face level for pausing on a tablet, PIN level for resuming.
- **What it stops:** new runs (step 3), and any internal action whose transaction commits after the pause (step 5).
  - An external command already sent can't be recalled: the run records it as `in_flight_at_pause` with its reconciled outcome.
- **What it doesn't do:**
  - It never disables Home Assistant's own automations.
  - Resuming never replays the backlog. Events recorded before the latest resume are `skipped: paused`, even when they are delivered later, and the first evaluation after resuming reads current state.

## 9. AI boundary

- AI may turn a request into a **draft** rule, with missing parameters flagged. A draft is shown to a person and enabled only by that person (`automation.manage`).
- The runner accepts only catalogue actions whose parameters pass the catalogue's schema. Unknown actions, toggles, out-of-scope devices, and anything carrying a Home Assistant service call or entity outside the catalogue are refused before any effect.
- Configured rules use no AI when they run.

## 10. Acceptance tests (HH-A01)

The owner's HH-A01 note lists ten hostile and concurrent cases, and adds one rule for cloud and local runners: eleven required tests (A1 to A11). The outside report's list maps onto them, and the concurrency, recovery and delegation cases (C1 to C9) are added. All must pass before any automatic mode can be enabled.

| # | Case | Expected | Suite |
|---|---|---|---|
| A1 | A forged event: a client write to `automationEvents`; an Admin-written event with an unknown type, an unknown version, a disallowed producer, a household mismatch or excess causation | The rules test denies the write; the runner refuses the rest (`invalid_event`) with no effect | rules, server |
| A2 | The same event delivered twice, including concurrently | One claim, one effect per action, `duplicate` on the other delivery | server (emulator) |
| A3 | The owner loses a needed permission before the run | `owner_not_authorized`, no effect, rule `needs_review` | server |
| A4 | The owner leaves the household | The run stops; the rule waits for authorized reassignment and is never transferred automatically | server |
| A5 | Rule A's action emits an event that triggers rule B, which triggers A | The chain stops at the repeat or the depth limit, with `loop_limit` and the chain recorded | server |
| A6 | A Home Assistant command times out after it took effect | Recorded `uncertain`, reconciled by read-back, never re-sent blind | server, with a fake Home Assistant |
| A7 | An old offline event arrives after someone restocked | `stale_event` or `no_longer_needed`; nothing added | server |
| A8 | A scene edited to include a lock after the rule was enabled | `scene_out_of_scope`, no command, rule `needs_review` | server, with a fake Home Assistant |
| A9 | Pause committed during a run; and an event recorded while paused whose delivery is delayed until after resume | No new internal effect after the pause; external in-flight reported as `in_flight_at_pause`; the delayed event is skipped as `paused`; resume replays nothing | server |
| A10 | An AI-drafted rule with an unauthorized or out-of-catalogue action | It can't be enabled, and the runner refuses such an action even if stored | server, AI |
| A11 | Two runners (cloud and a simulated local one) receive the same event | Exactly one claims it; the other acts on nothing | server |
| C1 | Membership revoked concurrently with an internal action's transaction | Whichever commits first wins; the action never commits after the revocation | server |
| C4 | A producer emits an event whose id already exists | The data change still commits; no second event; no transaction failure | server |
| C5 | A restock commits between the runner's early check and the shopping action's transaction | The action's transaction sees the restock and skips (`no_longer_needed`); nothing is added | server |
| C6 | A runner crashes after claiming; its retry arrives while the lease is live, then after it expires | The live-lease retry fails without acknowledging; after expiry the run resumes from its ledger with no repeated effect; upkeep resumes it if retries ran out | server |
| C7 | A manager without `automation.control` creates a scene rule and assigns it to the owner, or edits the owner's scene rule | The revision waits in `awaiting_owner` and runs nothing until the owner accepts it | server |
| C8 | A worker crashes after a Home Assistant command took effect but before its outcome is saved (ledger left `pending`) | Takeover reconciles by read-back, records the result or `uncertain`, and never re-sends the command | server, with a fake Home Assistant |
| C9 | A worker stalls (doesn't crash) past its lease; another worker takes over; the first wakes up, before or after reserving an external action | The stale worker's transactions fail the lease-token check; a reservation it already holds is past its send deadline, so it doesn't send; exactly one command at most | server, with a fake Home Assistant |
| C2 | Rule edited (new revision) or disabled while its run is claimed, including between two actions of one run | `rule_changed`; no effect from the old revision commits after the edit, and later actions don't run | server |
| C3 | Execution storm: 100 events for one rule | The durable budget caps runs; the excess is recorded `budget_exhausted` | server |

Mapping of the report's list:
- forged or replayed events: A1, A2, A7;
- revoke-before-execute: A3, C1;
- duplicate delivery: A2;
- retry after partial external success: A6, C8;
- loops: A5;
- stale scenes: A8;
- emergency-stop races: A9.

Like every server and rules suite since TI-2, these tests are discovered automatically.

## 11. One runner

The run claim (`automationRuns/{eventId}__{ruleId}`) is the single coordination point.
- A future local runner (OD-24) must claim the same id in Firestore before acting, or the household's cloud runner must be switched off for the rules it runs.
- Two runners never both act on one logical run (A11).
- Running rules locally is separately scoped future work.

## 12. Open decisions

These are recommendations; changing them needs a written reason, not a change to the binding rules above.

- **Pause and resume levels on a tablet:** recommended face to pause, PIN to resume.
- **Limits:** causation depth limit (3), default `maxEventAgeMs` per action type, and execution budgets (recommended: 20 runs per rule per hour, 200 per household per hour).
- **Retention:** events 30 days; runs and their history 90 days.
- **Whether Suggest-mode rules may ship before HH-A01's acceptance.** The plan allows it under Suggest's own security requirements; automatic modes may not.

## 13. Build sequence (step 7a, after its gates)

1. Event contract, emission from the first producers, and the rules test that denies clients.
2. Runner with claim, checks, history, dry run and emergency stop; the A1 to A11 and C1 to C9 tests.
3. The first three rules (dog food, filter, leak) in Suggest mode.
4. Automatic modes behind a per-household switch, enabled only after section 10 passes and the owner approves.
