# HomeHub phase 6: independent re-audit brief

**For:** a reviewer who did not write the fixes.
**Repository:** `PHead2001/HomeHub`, branch `main` (fixes merged 2026-12-02 to 2026-12-06, PRs #278 to #313).
**Expected effort:** about one working day.

## Purpose

Audit 3 found 12 security issues (HH-01 to HH-12) and 4 test-infrastructure issues (TI-1 to TI-4). All are now fixed and merged. Each fix was reviewed on its own, in its own pull request.

Your job is to check that the fixes hold **together, on today's code**:

1. **Does each fix still work?** About 25 pull requests merged after the earliest fixes, and any of them could have weakened one.
2. **Can you get around a fix through a neighbouring feature?** For example, a notification, an AI summary, a tablet, an export or a copied link reaching data the fix was meant to protect.
3. **Would a test catch it if the fix were removed?**

This is not a new broad audit. Report anything serious you happen to find, but don't go looking for new features to review.

## Ground rules

- Work on a local checkout against the Firebase emulators. **No production access.** Don't use real accounts, real Home Assistant devices or production data.
- Don't change code. Report what you find, and the owner decides what gets fixed.
- Don't include tokens, keys or personal data in your report.

## Setup

- **Requirements:** Node 24, plus Java 21 (Temurin) for the emulators. Run `npm ci` at the root and in `functions/`.
- **Test suites:**
  - `npm run test:unit` runs without emulators.
  - `npm run test:rules` and `npm run test:server` start the Firestore, Storage and Auth emulators themselves.
  - `npm run test:ai` covers the AI actions.
  - CI's "Validate" job runs all of these, plus lint, type checks and the Functions build: `.github/workflows/e2e-smoke.yml`.
- **Where to start reading:** the module docs under `docs/modules/`, starting with the registry (`docs/modules/README.md`). Each README describes the verified current behaviour of its module.
- **To show a fix is needed,** remove it locally, re-run the suite, and check that a test fails.

## The fixes to try to break

Each entry covers the original problem, where the fix lives, what tests it, and what to try.

### HH-01: Home Assistant token encrypted at rest (#279, #280)
- **Problem:** the Home Assistant access token was stored in plain text whenever no encryption key was set.
- **Fix:** `src/lib/automation/token-crypto.ts` and `src/lib/server/home-assistant-store.ts`. A token can't be saved without the key (`HOMEHUB_HA_TOKEN_KEY`, from `apphosting.yaml`). The production token was migrated.
- **Tests:** `tests/server/home-assistant-store.test.ts`.
- **Try:**
  - Any path that still writes or reads a plain `accessToken`.
  - Ciphertext from one household decrypting under another household's identity.
  - Error messages, logs or the "Download my data" export revealing the token.

### HH-02: scenes checked when they run (#291)
- **Problem:** scenes were approved against a cached snapshot, so a scene edited in Home Assistant to include a lock could still run as if it were lights-only.
- **Fix:** `confirmSceneSafeNow` (`src/lib/server/home-assistant-snapshot.ts`, called from `home-assistant-control.ts`) reads the scene immediately before running it and refuses if it can't confirm the scene is safe.
- **Tests:** `tests/server/home-assistant.test.ts` and `home-assistant-actions.test.ts`.
- **Try:**
  - Any route that runs a scene without that check: the AI tools, tablets, automation actions or retries.
  - What happens when Home Assistant times out or returns a partial scene.

### HH-03: authority re-checked inside the write (#290)
- **Problem:** permission was checked before a task's transaction, so a member removed mid-request could still have their write committed.
- **Fix:** `recheck(tx, alsoRequire)` runs first in every personal write transaction (`src/lib/server/operation-context.ts`, `src/ai/action-auth.ts`). This includes the delete barriers in `functions/src/shared/pet-delete.ts` and `maintenance-delete.ts`.
- **Tests:** the server suite's revoke-versus-write cases.
- **Try:**
  - Find a `'use server'` write that commits without `recheck`, especially one added after 2026-12-03.
  - Multi-step actions where only the first transaction re-checks.
  - Writes from Cloud Functions acting for a user.

### HH-04: revoked sessions refused everywhere (#289)
- **Problem:** feature server actions didn't check whether a session had been revoked.
- **Fix:** `authorizeMember` (`src/lib/server/auth.ts`) verifies the ID token with revocation checking, and `resolveMemberAuthority` decides authority. A unit test requires every `'use server'` export to go through an approved sign-in check (phase 3e, #301).
- **Try:**
  - An exported server action or route handler that skips it.
  - Any path that accepts a cached or tablet-issued identity in place of a personal one.
  - What happens when the token verification service is down: it should refuse, not allow.

### HH-05: notices follow module view permissions (#297)
- **Problem:** a member could read a notice from a module they aren't allowed to view.
- **Fix:** Firestore rules `notificationCategoryVisible` (`firestore.rules`). The AI overview and "Download my data" filter notices the same way.
- **Tests:** `tests/rules/notifications-section7.rules.test.ts` and the `notifications-audience*` unit tests.
- **Try (the principle: information inherits the permissions of its source):**
  - Push payloads and previews, the dashboard tile, tablet ambient alerts, AI summaries and calendar entries carrying content from a module the reader can't view.
  - Queries that rely on the rules to filter results. Rules don't filter query results; they refuse the query.

### HH-06 and HH-09: durable budgets (#292, #293, #295)
- **Problem:** client-created notifications had no durable budget, and the Home Assistant rate limit lived in one server process's memory.
- **Fix:**
  - Notices are created only on the server (`createNoticeAs`, `src/lib/server/notices.ts`), with per-sender, per-recipient and per-household hourly limits. Clients can no longer create them.
  - Home Assistant control goes through `controlEntityAs`, which uses shared rolling-window budgets (`functions/src/shared/rate-budget.ts`, `rateBudgets/{key}`), with a separate `automated` channel. It refuses when the budget can't be read.
- **Tests:** `tests/server/notification-dedup.test.ts` and the rate-budget server tests.
- **Try:**
  - Any notice or device command that bypasses those functions.
  - Parallel requests racing the budget transaction.
  - Marking a notice "urgent" to skip limits.
  - Using the `automated` channel from an interactive caller.

### HH-07: applicants hidden from member lists (#298, #302, #303)
- **Problem:** every approved member could list the names of pending applicants.
- **Fix:** member list rules and client queries return approved roles only. Applicant notices go only to holders of `household.manageMembers`.
- **Tests:** `tests/rules/firestore.rules.test.ts` and `tests/server/household-membership.test.ts`.
- **Try:** places applicants might still appear: search, the command palette, AI context, Activity, notification text, chore assignee pickers and the tablet roster.

### HH-08: deployment supply chain (#304, #305)
- **Problem:** GitHub Actions weren't pinned, and the Google Cloud deploy identity could be obtained by more workflows than necessary.
- **Fix:**
  - Every action is pinned to a commit SHA.
  - `id-token: write` appears only on the `deploy` job, with `environment: production`.
  - `tests/unit/workflow-policy.test.ts` enforces both.
  - Outside the repository: GitHub requires SHA pinning, and the Workload Identity condition allows only `deploy-firebase-config.yml` on `main` in the `production` environment.
- **Try:**
  - Workflow shapes the policy checker misreads.
  - Any step that runs pull-request code with secrets or production credentials.
  - Note: the settings outside the repository can't be seen from a checkout. Ask the owner for the recorded evidence if you need it.

### HH-10: face selection is attribution, not sign-in (#300)
- **Problem:** someone at a tablet can tap another person's face and act as them. Accepted policy: that's fine for low-risk actions (feeding a pet, ticking off groceries), but sensitive actions need a PIN.
- **Tests:** `tests/unit/devices-policy.test.ts` and `tests/server/device-gate.test.ts`.
- **Try:**
  - An action reachable by face selection that should need a PIN.
  - Selecting an admin's face giving admin authority.
  - The tablet's offline queue replaying an action under a different person.

### HH-11: removal ends file access (#299, #312, #313)
- **Problem:** a removed member could still read photos they had uploaded, and download links kept working after they left.
- **Fix:**
  - **Proof photos:** no client reads them. Reviewers see them only through `viewChoreProofAs`, and validation removes their download token.
  - **Other files:** every departure triggers `requestLinkRotation` → `rotateLinksOnRequest` (`functions/src/shared/link-rotation.ts`). This renews the download tokens on pet, product, kid-profile and maintenance files, and on the profile photos of the people still in the household. It points an allowlist of stored fields (`URL_FIELDS`) and profile-photo copies at the new token, then removes the old tokens.
  - **Profile photo files:** Storage rules let only the owner read them.
- **Tests:** `tests/server/link-rotation.test.ts`, `tests/server/chore-proof.test.ts`, `tests/rules/storage.rules.test.ts` and `tests/rules/chores-proof.rules.test.ts`.
- **Try:**
  - A stored link outside `URL_FIELDS` that therefore breaks, or keeps an old token alive.
  - Getting a token for a file you can't read by writing its path into a field you control.
  - Any Storage read rule that would let a departed person mint a new link with `getDownloadURL`.
  - Departure paths that don't request a rotation.
- **Accepted limits:** see "Not in scope" below.

### HH-12: proof uploads ticketed and validated (#294, #296)
- **Problem:** proof photos could be uploaded under made-up chore IDs, with no upload budget, and fake image files were accepted.
- **Fix:** `beginChoreProofUploadAs` (`src/lib/server/chore-proof.ts`) issues a ticket per upload, with eligibility checks, per-kid and per-household hourly limits, and a 10-minute lifetime. The Storage rule ties each upload to its ticket's size, type and file name. The server decodes the image with `sharp` before anyone can see it, and expired uploads are swept.
- **Try:**
  - Reusing a ticket, or uploading after it expires.
  - A content type that doesn't match the file.
  - An image that decodes but is huge.
  - Uploading for a chore that isn't yours or isn't eligible.

### TI-1 to TI-4: test infrastructure (#278, #281, #288)
- **What was fixed:**
  - Test runners discover test files automatically.
  - The server suite uses the Functions package's own Admin SDK.
  - Java discovery honours `JAVA_HOME`.
  - `npm audit` runs in CI for both lockfiles.
- **Try:**
  - A `*.test.ts` file that no runner picks up.
  - A suite that skips silently instead of failing when the emulators are missing.

## Checks across all findings

- **Server actions:** every `'use server'` export authenticates, re-checks authority inside its write, and goes through the shared notice and control paths. Pay most attention to code merged after each fix landed.
- **Role tables:** the permission tables in `firestore.rules`, `storage.rules`, the app and the push audience still agree. A parity test exists; check that it covers every role.
- **Tablets:** each tablet capability is checked separately from the person selected on it.
- **Copies:** anything a feature copies (names, photos, links, notice text) still follows the permissions of the record it came from.

## Not in scope (already decided by the owner)

- **Face selection:** used without a PIN for low-risk tablet actions (HH-10 policy).
- **Links already held:** a removed tablet, and a person who stays a member but loses a permission, keep download links they already have. Copies already downloaded can't be recalled.
- **The automation engine (HH-A01):** design only (`docs/design/automation-engine-security.md`). Its implementation and acceptance come at a later step. Review the design only if you have time left.
- **Production checks:** the HH-11 link rotation, the HH-08 settings and the HH-01 migration were verified on production by the owner's team. Ask if you need that evidence.

## What to send back

1. **Each of the 16 findings:** **Holds**, **Holds with caveat**, or **Broken**, with one or two sentences of evidence. Evidence can be the test that would catch a regression, or the bypass you found.
2. **For anything broken or caveated:** the steps to reproduce on the emulators, the files and lines involved, and a severity (High, Medium or Low).
3. **New issues found along the way:** same format, marked "new".
4. **Missing tests:** any fix that no test would catch if it were reverted.

Keep it short. A list is fine.
