# Performance harness and budgets

Performance is a permanent product requirement (HomeHub audit 3, section 19.7; owner decision OD-10).
This page covers the lab harness, the CI budgets, and how to report a change.

## CI budgets (every pull request)

| Check | Where | What fails it |
|---|---|---|
| First-load JavaScript per page (gzipped) | `node scripts/perf/bundle-budget.mjs` after `npm run build` in the Validate job | A page over its budget in `scripts/perf/bundle-budgets.json` |
| No server-only code in the browser | `tests/unit/client-boundary.test.ts`, `scripts/ci/check-client-bundle.mjs` | A client import path to `openai`, `firebase-admin`, `server-only` or `@google-cloud/firestore` |
| Dependency advisories | `npm audit --audit-level=moderate` (app and `functions/`) | Any moderate or higher advisory |

Budgets are the 2026-12-02 baseline plus 5%. Raising one needs a reason in the PR; lower a budget when a change makes its page smaller.

## The lab harness (`npm run perf`)

`npm run perf -- [--skip-build] [--headed] [--phases personal,taps,tablet,offline,sync,large] [--no-streak-days]`

`scripts/perf/run.mjs` builds for production, starts the Firebase emulators and `next start` on `127.0.0.1:9002`, seeds the e2e household plus `scripts/perf/seed-base.mjs`, runs the phases, and writes `perf-results/<stamp>/` (git-ignored) with a summary compared against `docs/perf/baseline-2026-12-02.json`.

| Phase | Script | Measures |
|---|---|---|
| personal | `phase-personal.mjs` | Signed-out landing (LCP, CLS); cold and warm signed-in launch (session restored, dashboard usable, long tasks, script bytes, Firestore listen targets, React commits); warm module navigation; a client-side return to Home (Shopping and back by the links, five times: ready, listen targets, commits; PF-5); dialog opens; idle cost. Desktop (no CPU throttle, 20 ms / 30 Mbps) and phone (Pixel 7, 4× CPU, 40 ms / 10 Mbps, the OD-8 reference). |
| taps | `phase-taps.mjs` | First visual change, interaction duration and commit time, measured apart: shopping ticks (direct writes) and chore completions (server action). A write that is not observed in Firestore within 5 s is recorded as an error and fails the phase (the sample is kept). |
| tablet | `phase-tablet.mjs` | A paired tablet (1263×818, touch, 2× CPU): relaunch, warm and uncached (the uncached samples clear the HTTP cache and the `/api/sw` service worker's Cache Storage and registration, keeping the pairing; a relaunch whose home view isn't ready within 20 s is kept as a timed-out sample and fails the phase), quick add, idle and ambient cost, ambient wake, heap and event listeners across ambient cycles. |
| offline | `phase-offline.mjs` | Relaunch while offline; an in-session offline tick and its replay on reconnect. |
| sync | `phase-sync.mjs` | An Admin write's time to appear on desktop, phone and a tablet. |
| large | `seed-large.mjs`, `streak-days-large.mjs`, `phase-personal.mjs`, `phase-tablet.mjs` | The personal phase (desktop and phone) and the tablet phase on a household with about 11,700 more documents (PF-5). `streak-days-large.mjs` first writes the `stats/streak-days` document upkeep maintains (through upkeep's `writeStreakDays`, nothing else of upkeep), as an hourly run would have; `--no-streak-days` skips it to measure the dashboard's fallback (every retained completion, a household's first load before upkeep ran). Each navigation sample records whether it reached its path, the page text and the time, so a timed-out navigation can be diagnosed. |

The harness builds with `NEXT_PUBLIC_FIRESTORE_PERSISTENT_CACHE=true`, so the client keeps the production persistent Firestore cache even against the emulators (emulator builds otherwise use the memory cache because the e2e suite pins the clock); the offline phase checks that the cache is active (`persistentCache` in its JSON) before reopening offline.

Read the numbers as lab numbers:
- Emulators on localhost hide network latency, App Hosting cold starts and App Check.
- Headless Chromium paints every 50–67 ms, so use `--headed` (or the Android emulator) for interaction duration (INP) and frame rates.
- Navigations without a visible link are direct URL loads (`mode: "hard"`) and are not navigation latency.
- On a shared laptop, a single run varies by about ±30% (the same tablet relaunch measured 1.2 s and 1.8 s in the baseline), so compare medians over repeated runs.

Physical-tablet checks (frames, heat, battery, 7-day memory, offline after a reboot) are in EH-2 and audit 3 section 19.7.5.

## Production action timing (PF-7)

App Hosting's request log names the route, not the server action. The Chores and Maintenance server actions, the personal scanner actions (`scanner.<name>` in `src/app/shopping/scanner-actions.ts`), the wall tablet's own actions (`devices.<name>`, and its chore and maintenance actions as `chores.<name>` and `maintenance.<name>`) and every AI action (`ai.<flow>`, e.g. `ai.overview`) log one line per call through `timeServerAction` (`src/lib/server/action-timing.ts`), written straight to stdout: `{"severity":"INFO","event":"server_action_timing","action":"chores.completeChores","ms":184,"outcome":"ok","cold":false}`, where `outcome` is `ok`, the action's failure code, or `threw`, and `cold` is true while the server process is under 60 s old. In Cloud Logging, filter on `jsonPayload.event="server_action_timing"` and group by `jsonPayload.action` (and `jsonPayload.cold` to separate cold starts) for per-action latency; for example `gcloud logging read 'resource.labels.service_name="studio" AND jsonPayload.event="server_action_timing"' --project=homehub-j91jb`. The line holds no caller, household or input.

## Reporting a change

A performance-affecting PR includes before and after numbers from `npm run perf` for the phases it touches (the same machine, the same build mode), and explains any budget change.
