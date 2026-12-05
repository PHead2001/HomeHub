# HomeHub wiki sources

The [GitHub wiki](https://github.com/PHead2001/HomeHub/wiki) is a publication target, never a source. Everything on it comes from this repository, goes through normal pull-request review, and is built by `scripts/wiki/wiki.mjs`. Nobody edits the wiki directly: once publishing is set up, a publish refuses to run if the wiki changed outside it.

Nothing is published yet. Publishing is a later change and needs its own approval (see **Publishing**).

## Sources

| What | Where | Maintained by |
|---|---|---|
| Written pages (welcome, user guides, how-it-works, vision) | `docs/wiki/pages/<Page-Name>.md` | Authors, through pull requests |
| Navigation and the publication allowlist | `docs/wiki/nav.yml` | Pull requests |
| Module reference pages | Generated from `docs/modules/<slug>/README.md` | The module documentation contract (`AGENTS.md`) |
| Module index | Generated from `docs/modules/README.md` | Same |
| Testing and development | Generated from `docs/testing/firebase-emulator-e2e.md` | Same |

`docs/modules/` stays the canonical technical documentation. The wiki only re-presents it.

## The allowlist (`nav.yml`)

Only what `nav.yml` names is published:

- **Sections** of the sidebar, each with a `kind`: `general`, `guide` (user guides), `reference` (generated) or `vision` (the long-term vision).
- **Pages**, each with exactly one source: `source` (a file in `docs/wiki/pages`), `module` (a registered module), `registry: true` (the module index) or `doc` (a file in `docs/testing`). A written page that doesn't exist yet is marked `pending: true`: it isn't built or linked.
- **`moduleSections`**: the module README sections a reference page keeps. Anything else is left out, including sections added to a README later, until someone adds them here in a reviewed change.
- Per page, `sections` (to override `moduleSections`), `omitSubsections` (by heading, after IDs are removed) and `omitParagraphs` (by the paragraph's first characters).

## What is never published

These are owner decisions from 2026-12-04:

1. **Security detail.** Generated pages leave out "Authentication, Roles, and Security", "Validation" and "When This Document Must Be Updated". Wall-tablet PIN storage, the device action gate and the sign-in switch are left out too. A written, public-safe *Security architecture* page covers the design instead.
2. **Internal tracker and audit IDs** are removed from published headings, and from prose where they're a bare reference (`(WT-6a; design 9)`, `(EH-15: ...)`, `, CA-16.`). They stay in the repository's own documentation. IDs woven into a sentence are kept and listed as warnings, so a reviewer can rewrite the source if needed.
3. **Identifiers and secrets fail the build.** Nothing is redacted automatically. The check fails if any page contains:
   - the Firebase project ID (read from `.firebaserc`), a Google Cloud project number, a Firebase web app ID or a service account address;
   - a private key or an API key or token (Google, GitHub, OpenAI, Slack, JWT);
   - an email address (other than `example.*`), an IP address (other than loopback);
   - any reference to `docs/audits`.

   Fix the source, or leave that paragraph out in `nav.yml`.
4. **The repository is public.** Leaving something out of the wiki doesn't make it private; it only keeps the wiki from amplifying it.
5. **The product, not a household.** Pages describe HomeHub as a product. They contain nothing about a particular household's configuration, devices, infrastructure, people or data.

## Capability status

Written pages mark each capability, not the whole page, with an HTML comment just before it:

```html
<!-- capability id="tablet-offline-queue" status="implemented"
     source="src/lib/devices/undo-journal.ts" test="tests/e2e/devices-shell.spec.ts"
     flag="HOMEHUB_DEVICES_ENABLED" flag-production="on" verified="2026-12-04" -->
```

The marker is published as a small label, for example **Implemented** · checked 2026-12-04. The available statuses, and what the check requires for each:

| Status | Required evidence |
|---|---|
| `implemented` | At least one `source` path and one `test` path that exist at the built commit, and a `verified` date that isn't in the future (a warning after 90 days) |
| `in-development` | A `source` path that exists |
| `planned`, `experimental` | None |
| `not-verified` | None. Use it whenever a claim can't be tied to evidence. |

Further rules:
- A `flag` must appear in `src/` or `apphosting.yaml` and needs `flag-production` (`on` or `off`). A capability whose flag is off in production can't be `implemented`.
- Vision pages make no `implemented` claims; they link to the user guide instead.
- Every user guide has at least one `implemented` capability.
- Paths are checked, so renaming or deleting the evidence fails CI until the page is updated.
- Runtime behaviour in production can't be observed by the check. `verified` records when a person last confirmed it.

## Commands

```bash
npm run wiki:build -- --out out/wiki --revision <full commit sha>   # writes the pages (out/ is git-ignored)
npm run wiki:check                                                 # every rule above; runs in pull-request CI
node scripts/wiki/wiki.mjs diff --built out/wiki                   # compares with the live wiki, read-only
```

The build is deterministic: the same sources and revision give byte-identical pages, which `tests/unit/wiki.test.ts` checks. The footer names the commit each build came from, so every published page can be traced to its source revision on `main`.

## Checks and preview

- **Pull-request CI:** the "Validate" job in `.github/workflows/e2e-smoke.yml` runs `npm run wiki:check`, and `npm run test:unit` runs `tests/unit/wiki.test.ts`.
- **Preview:** `.github/workflows/wiki-preview.yml` runs on pull requests that touch `docs/`, `scripts/wiki/` or `.firebaserc`, weekly, and on dispatch.
  - It builds and checks the wiki, writes a page-by-page comparison with the live wiki (a wiki that doesn't exist yet is reported as having no pages; GitHub asks an anonymous reader to sign in for it, which for this public repository means "not created"; any other read failure fails the job) (new, changed, unchanged, and pages it would never delete) to the job summary, and uploads the built pages as the `wiki-preview-*` artifact.
  - It has `contents: read`, reads no secrets and publishes nothing.

## Publishing (not set up yet)

Publishing is a separate change with its own approval. It will:
- run only from `main`, in its own job with only `contents: write`, and no `id-token` or production credentials;
- refuse to publish over changes made on the wiki outside the publisher (no force-push);
- never delete pages it didn't create;
- replace the placeholder Home page only once, on an explicitly approved first publish;
- record the source commit on the wiki.

Write access to the wiki repository is not yet proven. A dry-run push that fails, or proves nothing either way, doesn't count as evidence. A real test write needs separate approval.

## Every merge deploys production

Any merge to `main` rolls out the app, even a documentation-only change. Batch wiki content into a few coherent pull requests. Whether documentation-only merges could skip the app rollout is a separate question; this tooling doesn't change deployment behaviour.
