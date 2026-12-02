# Home Automation

## Purpose and Scope

This module owns the Home Assistant connection (address and token), the device list at `/automation`, the household's automation settings (favourites, devices placed in chore rooms, who sees people and cameras, alert rules), safe controls for lights, fans and scenes, the dashboard's Home status card and house marks, and the notices raised from sensor states. It never controls locks, alarms, garage doors, covers or cameras.

## User-Facing Capabilities

- **Connect (AU-7).** Owners and admins (`automation.manage`) connect a public https Home Assistant address and long-lived token at `/automation`. The form (`src/components/automation/connect-form.tsx`) has a four-step guide (named list "How to connect"), a "Why does it need https?" expander, and moves focus to the error after a failed test. The connection is tested before it is stored. The page subtitle says once what HomeHub does and never touches ("…switch lights, scenes and fans. HomeHub never touches locks, alarms, garage doors or cameras.").
- **Clear setup errors (AU-5).** Any path in the pasted address is dropped (a dashboard URL such as `…/lovelace/0` works); a 404 answers "That address isn't a Home Assistant server. Use the base address, like https://abc.ui.nabu.casa."
- **Live list (AU-1).** While the page is visible it asks again every 30 s (and at once when it becomes visible), and shows "Updated 12 s ago" (`src/lib/automation/refresh.ts`). A failed refresh keeps the last list with its age and an error. Refresh stays.
- **Useful list (AU-2, AU-3).** System domains (updates, sun, zones, automations, scripts, buttons, numbers, inputs and similar) and diagnostic sensors (signal strength, voltage, uptime…) are hidden until **Show all** (the button counts what is hidden); a low battery (20 % or less) always shows. Devices are grouped by device class (Lights, Doors and windows, Leaks, Smoke and safety, Motion, Climate, Fans, Scenes, Batteries…), as tiles in one column on phones, two at `md`, three at `xl`. States are plain words from the device class ("Open", "Wet", "Motion"), timestamp sensors are formatted in the household's zone, and each tile says how long the state has held ("for 3 min", from `last_changed`). The entity id, last change, and the managers' pin and room choices sit under **Details**. When Home Assistant reports more than 1,000 entities the page says how many it shows.
- **Favourites (AU-8).** Managers pin devices to a Favourites section at the top (household-wide).
- **Update token (AU-9).** Managers replace the token from the device list; the new token is tested against the stored address before it replaces the old one.
- **Safe controls (AU-14).** Members with `automation.control` (owners and admins by default) get a large Turn on / Turn off button on light and fan tiles and Activate on scenes made only of lights and fans (Home Assistant lists a scene's members in its `entity_id` attribute; a scene that also sets a lock, cover or anything else, or does not list its members, gets no button and is refused by the server). The button shows the new state at once, then a refresh confirms it.
- **Privacy (AU-11).** People (`person.*`), trackers (`device_tracker.*`), cameras and locks are shown to owners and admins only. Managers can let members see them ("Let members see people, locations, cameras and locks", off by default); children and guests never see them, whatever the setting. A note says when some were withheld.
- **Alerts (AU-17)** in the managers' "Privacy and alerts" card: "tell everyone when this door, window, light, switch or fan has been open or on for N minutes", optionally only between two times (household zone, may cross midnight).
- **Dashboard (AU-15, AU-13).** For a connected household and a member with `automation.view`, the dashboard shows a **Home status** card ("All doors closed · 2 lights on · 71 °F inside"; warnings for leaks, doors open 10 min or more and low batteries; links to `/automation`), refreshed every minute while visible. Devices that managers placed in chore rooms show on the house: a room with placed lights has its window lit only while one is on (the evening ambience no longer lights it), an open-door mark, a red drop for a leak; the house's screen-reader summary names them.
- **Navigation (AU-6).** Automation takes a header slot only when Home Assistant is connected (the household's `homeAssistant.connected`, written on connect and backfilled for older connections the first time anyone opens `/automation`) or for people with `automation.manage`; otherwise it is in the account menu. The phone More sheet and the palette list it for everyone with `automation.view`.
- Managers disconnect, which deletes the stored credentials (settings are kept). People without `automation.manage` see an `EmptyState` while nothing is connected. Signed-out visitors see the shared Sign in prompt.

## Entry Points

- `src/app/automation/page.tsx`, `src/components/automation-client.tsx`
- `src/components/automation/connect-form.tsx`, `entity-tile.tsx`, `automation-settings.tsx`, `entity-state.ts` (re-exports)
- `src/components/dashboard/home-status-card.tsx` (card and `useHomeStatus`), marks in `src/components/dashboard/living-house.tsx`
- `src/app/automation/actions.ts` (server actions)
- `src/lib/automation/*` (pure: `entities.ts` grouping, labels, noise and privacy; `controls.ts`; `config.ts`; `home-status.ts`; `alerts.ts`; `snapshot-cache.ts`; `refresh.ts`; `token-crypto.ts`)
- `src/lib/server/home-assistant.ts` (address safety, state fetch, service call), `home-assistant-store.ts` (persistence), `home-assistant-snapshot.ts` (cache, alerts, control rate limit)

## Architecture and Data Flow

Every action (`getHomeAssistantStatus`, `getHomeAssistantEntities`, `getHomeStatus`, `saveHomeAssistantConnection`, `replaceHomeAssistantToken`, `disconnectHomeAssistant`, `setAutomationFavorite`, `setAutomationRoom`, `setMembersSeeSensitive`, `addAutomationAlert`, `removeAutomationAlert`, `controlHomeAssistantEntity`) verifies the caller's Firebase ID token with the Admin SDK and authorizes against the caller's membership record before reading its input: `automation.view` to read, `automation.control` to switch, `automation.manage` to connect, replace, disconnect and change settings. A wall tablet's own token has no email and is refused by all of them.

**One read per household (AU-10).** Every state read goes through `householdSnapshot` (`home-assistant-snapshot.ts`): the credentials are read, then a per-instance `SnapshotCache` keyed by household and the credentials' `updatedAt` serves the last answer for 15 s and shares one in-flight request between concurrent callers; failures are cached for the window too. Polling pages, the dashboard card and every member's screen therefore cost Home Assistant at most one `GET /api/states` per household every 15 s on a server instance (Cloud Run instances do not share the cache). A control, a disconnect or a new token forgets the cached answer. Switch requests are limited to 20 per household every 10 s per instance (`takeControlSlot`).

**Privacy is applied on the server (AU-11).** The cache holds the full list; each caller then receives `visibleEntities(…)` for their role and the household's `showSensitiveToMembers`, and `configForViewer` strips the privacy choice and alert rules for non-managers and sensitive favourites for those who may not see them. Every settings action answers through `configForViewer` too, so a child or guest given `automation.manage` never receives sensitive favourites in the reply to a change. The home status, the house marks and alerts ignore sensitive domains entirely.

**Controls (AU-14).** `controlService` (`src/lib/automation/controls.ts`) accepts only `light.*`, `fan.*` and `scene.*` ids matching `^(light|fan|scene)\.[a-z0-9_]+$` and maps them to a fixed service: explicit `turn_on`/`turn_off` (never toggle, so a retried tap cannot undo itself), scenes on only. A scene runs only when the cached states list its members and every one is a light or a fan (`isSafeScene`). `callHomeAssistantService` re-checks domain, service and id, then `POST {origin}/api/services/{domain}/{service}` with `{"entity_id": …}` through the same pinned transport as the read.

**Alerts (AU-16, AU-17).** No background job can reach Home Assistant (Cloud Functions do not share this code), so whenever the cache makes a fresh read, `runAlerts` evaluates `evaluateAlerts` over it and writes notices. They fire only while some screen is reading states (the dashboard card on a signed-in wall tablet does all day). Built in: a wet leak sensor and smoke, CO or gas (`automation`, urgent); a low battery (20 % or less) and a filter that needs replacing (a `filter` entity that is on, at 10 % or less, or at 0 days) as `maintenance` notices at most once per device per month (household zone). Rules: an entity open or on for at least its minutes, inside its window. Each notice has a deterministic id (`ha-leak-<entity>-<last_changed>`, `ha-safety-…`, `ha-battery-<entity>-<yyyy-MM>`, `ha-filter-…`, `ha-rule-<ruleId>-<last_changed>`) written with `create`, so one event notifies once. During household quiet hours notices are written with `silent: true` (no push) except leaks and smoke. A failed alert write never fails the read.

## Data Model and Persistence

- `households/{h}/home-automation/credentials`: `url` (the origin only), `accessTokenEnc` (AES-256-GCM, `v1:<iv>:<tag>:<ciphertext>`, bound to the household id) when the server has `HOMEHUB_HA_TOKEN_KEY`, otherwise `accessToken` (plain, as before), `updatedAt`, `updatedByUid`. Legacy plain tokens are still read; an encrypted token without the key is reported as unreadable ("An owner or admin can replace the token").
- `households/{h}/home-automation/config`: `favorites` (≤ 40 entity ids), `rooms` (entity id → chore room id, ≤ 60, lights, binary sensors and covers only, never sensitive), `showSensitiveToMembers` (default false), `alerts` (≤ 20 rules `{ id, entityId, minutes 0–1440, from, to }`, watching binary sensors, covers, lights, switches and fans only), `updatedAt`, `updatedByUid`. Read tolerantly (`readAutomationConfig`). Changed one setting at a time: each action sends one change (`ConfigChange`: pin or unpin a favourite, place a device in a room or take it off the house, the privacy choice, add or remove one alert rule), and `changeConfig` applies it to the config it reads inside the same transaction and validates the result (`applyConfigChange`), so a page opened earlier never overwrites another manager's change (pinning a favourite cannot turn member access back on).
- `households/{h}.homeAssistant = { connected: true }`: written by the server on connect and replace, deleted on disconnect, and kept in step with the credentials by `syncConnectedFlag` from `getHomeAssistantStatus`, which reads the credentials and the flag in one transaction (a disconnect racing a status request can never leave the flag set). Never the token or the address (every member, guests included, can read the household document).
- Activity log (`auditLogs`, server-written): `automation.connected`, `automation.token_replaced` (details: host, whether encrypted), `automation.disconnected`, `automation.settings_changed` (when the privacy choice or the number of alerts changes).
- Notices: `households/{h}/notifications/ha-*` (see above), household-wide (`audience ['*']`), `sourceType` `ha-leak`, `ha-safety`, `ha-battery`, `ha-filter`, `ha-rule`.
- Entity states are cached in server memory for 15 s and never persisted.

## Authentication, Roles, and Security

Firestore rules deny every client read and write of `home-automation/*` (`allow read, write: if false`), owners and admins included, so the token, the settings and the alert rules never reach a browser except through the actions above. Covered by `tests/rules/firestore.rules.test.ts` ("Home Assistant credentials"). The household document's `homeAssistant` field is written only by the server (the household update rule lets clients change only `timeZone` and `updatedAt`). Saving re-checks inside a transaction that the household still exists, is not being deleted, and that the caller still has `automation.manage`; replacing also requires the same address to still be connected. Addresses must be https, without credentials, and must resolve only to public addresses (loopback, private, link-local and metadata, CGNAT, unique-local, multicast and embedded-IPv4 forms are refused); `.local`, `.lan`, `.internal` and `.home.arpa` names are refused; the URL is re-validated on every request and the socket's own lookup re-validates at connect time (`pinnedFetch`), so DNS rebinding is refused; redirects are never followed; bodies are capped at 5 MB; requests time out after 8 s. Controls and permissions are decided on the server; the page only mirrors them. Sensor notices are ordinary household-wide notifications: as for every category, the rules let any member with `notifications.view` read them and the app hides the `automation` category from members without `automation.view`; they never name people, trackers, cameras or locks. Registered wall tablets cannot reach any of this (see Cross-Module Dependencies).

## Integrations and Background Processing

- Home Assistant REST: `GET /api/states` and `POST /api/services/{light|fan|scene}/{turn_on|turn_off}`.
- Alerts run inside the state read (above); there is no scheduled job, Cloud Function or websocket for Home Assistant. Notices are pushed by the existing `sendPushOnNewNotification` trigger (`silent` skips the push); the `automation` category reaches members with `automation.view`, `maintenance` notices members with `maintenance.view`.
- `HOMEHUB_HA_TOKEN_KEY` (server runtime, 32 random bytes as base64): bound in `apphosting.yaml` to the Secret Manager secret `homehubHaTokenKeyK1` (audit 3 HH-01), so new and replaced tokens are stored encrypted; existing plain tokens stay readable and are encrypted on the next connect or token update. The same secret is also bound as `HOMEHUB_HA_TOKEN_KEY_K1` with `HOMEHUB_HA_TOKEN_KEY_CURRENT=K1`, the versioned keyring the HH-01 code change reads; keeping the first name bound means a rollback to code from before that change still encrypts instead of writing plain text. Never unbind either while a token is stored: the token becomes unreadable and has to be re-entered.

## Cross-Module Dependencies

- [Application Shell and Dashboard](../application-shell/README.md): the header slot (`automationInHeader`), the Home status card and the house marks.
- [Notifications](../notifications/README.md): `automation` and `maintenance` notices from sensors.
- [Maintenance Center](../maintenance-center/README.md): battery and filter notices link to `/maintenance` (no schedule is created).
- [Household Governance](../household-governance/README.md): roles and permissions; Activity labels for the automation entries.
- [Registered Wall Tablets](../devices/README.md): automation stays off tablets (`automation.connection` and `automation.control` are `not_on_tablets`; the section cannot be switched on; the dashboard asks for Home status only for personal accounts). A personal account on the wall tablet gets everything above.
- The AI overview does not use automation facts.

## Invariants and Failure Behavior

- The token never leaves the server: not in any response, notice, activity entry or the household document.
- Only lights, fans and scenes made of lights and fans are ever switched; locks, alarms, garage doors, covers, cameras, scripts and switches are refused before Home Assistant is contacted.
- Sensitive entities never reach a caller who may not see them, and never appear in the home status, the house or alerts.
- At most one Home Assistant read per household per 15 s per server instance; one notice per event.
- Missing credentials return "not connected"; an unreadable token says an owner or admin can replace it; non-2xx answers say what went wrong (redirect, rejected token, not Home Assistant, other status); network failures say the server could not reach Home Assistant.
- A failed refresh keeps the last list; a failed control shows a toast and leaves the state as it was.

## Validation

- `tests/unit/automation-list.test.ts` (noise, grouping, labels, the snapshot cache: one load per window, failures cached; refresh labels), `automation-privacy.test.ts` (privacy filter and viewer config, settings validation, token encryption, the header slot), `automation-dashboard.test.ts` (home status and house marks), `automation-controls.test.ts` (controls allowlist, safe scenes), `automation-alerts.test.ts` (alerts and windows). `tests/unit/household-governance.test.ts` covers the state labels.
- `tests/server/home-assistant.test.ts`: address safety, path stripping, 404 wording, snapshot trimming and truncation, service calls (POST shape, refusals before any request).
- `tests/server/home-assistant-store.test.ts` (emulator): transactional checks, the household flag, audit entries without the token, encryption with and without the key, legacy tokens, replace and disconnect, settings.
- `tests/server/home-assistant-actions.test.ts` (emulator): control permission and allowlist, the connected-flag backfill, settings permissions and validation, what members and children are sent, not-connected answers, disconnect permission, alerts (quiet hours, urgent, once per event, people never).
- `tests/server/device-identity.test.ts` checks every export of `src/app/automation/actions.ts` refuses a device token.
- `tests/e2e/household-ux.spec.ts` (connect form, guide), `tests/e2e/tablet-pages.spec.ts` (48 px hit areas at 1263 × 818).
- Manually test against a real Home Assistant: connect with a dashboard URL, refresh age, Show all, a light on and off, a scene, a member with and without control, the privacy toggle, an alert rule, a leak notice, Update token, disconnect.

## When This Document Must Be Updated

Update this README when credential storage, server authentication, Home Assistant endpoints, the control allowlist, the privacy rules, caching, alerts, permission enforcement, connection errors, the dashboard surfaces, or automation integrations change.

Session restore (release 2.1, SL-11): while the signed-in session is still being restored the page shows its own loading skeleton, never the sign-in prompt; a genuinely signed-out visitor still gets the prompt. The shared gate is described in [Application Shell](../application-shell/README.md).
