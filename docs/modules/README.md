# HomeHub Module Documentation

This directory is the canonical navigation map for HomeHub's cohesive product and platform capabilities. It lets maintainers and Codex sessions begin with the relevant routes, source areas, data paths, security boundaries, integrations, invariants, and validation checks instead of scanning the whole repository.

An application module is a cohesive user-facing or platform capability with a recognizable ownership boundary, data flow, and maintenance surface. Modules are not individual components, routes, or utility folders.

Executable code, types, Firebase rules, configuration, and Cloud Functions remain the source of truth. These documents must be corrected when implementation and prose disagree.

## Module Registry

| Module | Important routes or interfaces | Primary source areas |
|---|---|---|
| [Application Shell and Dashboard](./application-shell/README.md) | `/`, global layout/header/overlays | `src/app/layout.tsx`, `src/app/page.tsx`, `src/components/header.tsx`, `src/components/household-manager.tsx` |
| [Identity and Profile](./identity-profile/README.md) | Google sign-in, `/profile`, Auth context | `src/contexts/auth-context.tsx`, `src/components/login-dialog.tsx`, `src/components/profile-client.tsx` |
| [Household Governance](./household-governance/README.md) | `/household`, `/join` invite links, create/join/approve/leave/transfer | `src/components/household-management-client.tsx`, `src/lib/permissions.ts`, `firestore.rules` |
| [Chores](./chores/README.md) | `/chores`, `/calendar`, recurrence/completion/reminders, leaderboard | `src/components/chore-chart-client.tsx`, `src/lib/types.ts` |
| [Shopping Lists](./shopping/README.md) | `/shopping` Shopping Lists tab | `src/components/shopping-center-client.tsx`, `src/components/shopping-list-client.tsx` |
| [Pantry Inventory and Recipes](./pantry-recipes/README.md) | `/shopping` Inventory tab | `src/components/pantry-inventory-client.tsx`, `src/ai/flows/generate-recipe-flow.ts` |
| [Barcode Scanning and Household Library](./barcode-library/README.md) | `/library`, embedded scanners | `src/components/barcode-library-client.tsx`, `src/components/barcode-scanner.tsx`, `src/ai/flows/lookup-barcode-flow.ts` |
| [Product Identity and Matching](./product-matching/README.md) | "Already on the list" suggestions and questions in quick add, Add Item and the command palette; the automatic same-product merge (`findMergeTarget`) | `src/lib/products/*`, `src/components/shopping/product-choice.tsx` |
| [Pets and Care Logs](./pets/README.md) | `/pets`, `/pets/[petId]` | `src/components/pets-client.tsx`, `src/app/pets/[petId]/page.tsx`, pet log clients |
| [Maintenance Center](./maintenance-center/README.md) | `/maintenance`, asset/vehicle deep links | `src/components/maintenance-log-client.tsx`, `src/ai/flows/summarize-maintenance-log.ts` |
| [Home Automation](./home-automation/README.md) | `/automation`, Home Assistant states, safe controls, settings, dashboard Home status and house marks, sensor notices | `src/components/automation-client.tsx`, `src/components/automation/*`, `src/app/automation/actions.ts`, `src/lib/automation/*`, `src/lib/server/home-assistant*.ts`, `src/components/dashboard/home-status-card.tsx`, `functions/src/home-assistant-alerts.ts`, `functions/src/shared/ha-*.ts` |
| [Notifications, Reminders, and Push Delivery](./notifications/README.md) | Bell, `/notifications`, `/api/sw`, FCM trigger | `src/components/notification-*.tsx`, `src/lib/notifications.ts`, `functions/src/index.ts` |
| [AI and OpenAI](./ai-genkit/README.md) | Authenticated OpenAI server actions, on-demand overview, deterministic provider, strict structured outputs | `src/ai/openai-client.ts`, `src/ai/structured-generation.ts`, `src/ai/tasks/*`, `src/ai/flows/*` |
| [Registered Wall Tablets (Devices)](./devices/README.md) | `/setup`, Household Devices tab, device codes and redemption, device principal (custom tokens), tablet read rules, actors and kid profiles, tablet PINs and sessions, the device action gate and op ledger, points-PIN setting, the tablet shell (resting view, "Who's here?", PIN pad, idle/ambient, night dimming, Tablet settings and protected exits), revocation clearing, offline queue and Undo journal, household quiet hours | `src/lib/devices/*`, `src/lib/server/device-*.ts`, `src/lib/server/pins.ts`, `src/lib/server/pin-hash.ts`, `src/lib/server/child-identities.ts`, `src/lib/server/operation-context.ts`, `src/app/household/device-actions.ts`, `src/app/household/pin-actions.ts`, `src/app/household/child-actions.ts`, `src/app/devices/actions.ts`, `src/components/devices/*`, `src/components/household/device*.tsx`, `src/components/household/child-identity-dialog.tsx`, `src/components/household/tablet-guest-pass-dialog.tsx`, `src/lib/server/guest-passes.ts`, `src/app/household/guest-actions.ts`, `src/components/household/member-tablet-controls.tsx`, `src/components/household/points-pin-setting.tsx`, `src/components/household/quiet-hours-setting.tsx`, `src/app/household/quiet-hours-actions.ts`, `src/lib/server/quiet-hours.ts`, `src/components/profile/tablet-pin-card.tsx` |
| [Firebase Platform, Persistence, and Security](./firebase-platform/README.md) | Firebase bootstrap, rules, hosting, Functions, emulator E2E/CI harness | `src/lib/firebase.ts`, `firestore.rules`, `storage.rules`, `firebase.json`, `functions/`, `scripts/e2e/`, `tests/e2e/`, `.github/workflows/` |

## Adding a Module

1. Confirm the capability is cohesive and is not already owned by a registered module.
2. Copy `docs/modules/_template/README.md` to `docs/modules/<module-slug>/README.md`.
3. Replace guidance with verified implementation facts and repository-relative paths.
4. Add one registry row with its important routes/interfaces and primary source areas.
5. Run `npm.cmd run docs:check` and review links and claims against code.

Do not create placeholder modules for planned features.

## Documentation Maintenance Policy

- Read the affected module README before changing application behavior.
- Update it in the same change when behavior, routes, workflows, persistence, roles, permissions, rules, integrations, AI, background processing, configuration, invariants, or failure behavior changes.
- Pure refactors require updates only when documented architecture, ownership, entry points, dependencies, or behavior changes.
- Review the final diff for every affected module before completion.
- Final task summaries must name module documentation created, updated, or reviewed.
- Use `AGENTS.md` as the durable repository contract and this registry as the canonical module list.
