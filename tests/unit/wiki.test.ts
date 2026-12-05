import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { BLOB, buildWiki, checkWiki, cloneLiveWiki, diffWiki, parseMarkers, stripTrackerIds, wikiIsAbsent } from '../../scripts/wiki/wiki.mjs';

// The wiki is generated from docs/wiki and docs/modules (docs/wiki/README.md). These tests run the
// real repository through the checker and prove each rule fails when broken, using small fixture
// repositories.

type Files = Record<string, string>;
type Result = { errors: string[]; warnings: string[]; build: { files: Map<string, string>; pending: string[] } };
const check = checkWiki as (options?: { root?: string; release?: boolean; revision?: string | null; today?: string | null }) => Result;
const build = buildWiki as (options?: { root?: string; revision?: string | null }) => { files: Map<string, string>; problems: string[]; pending: string[] };
const strip = stripTrackerIds as (line: string, options?: { heading?: boolean }) => string;
const clone = cloneLiveWiki as (remote?: string) => string | null;

const MODULE = [
  '# Widgets (WG-1)',
  '',
  '> **Status.** Internal notes (WG-2).',
  '',
  '## Purpose and Scope',
  '',
  'Widgets for the household (audit 3 HH-07). See [Gadgets](../gadgets/README.md#use) and [the code](../../../src/widget.ts).',
  '',
  '## Architecture and Data Flow',
  '',
  '### Storage (WT-6a; design 9)',
  '',
  'Kept in Firestore.',
  '',
  'Omitted paragraph that names things.',
  'Its second line.',
  '',
  'Visible paragraph.',
  '',
  '### Secrets (7)',
  '',
  'Hidden detail.',
  '',
  '## Authentication, Roles, and Security',
  '',
  'Rules detail that stays in the repository.',
  '',
].join('\n');

const NAV = [
  'moduleSections:',
  '  - Purpose and Scope',
  '  - Architecture and Data Flow',
  'sections:',
  '  - title: Welcome',
  '    pages:',
  '      - page: Home',
  '        source: docs/wiki/pages/Home.md',
  '  - title: Guides',
  '    kind: guide',
  '    pages:',
  '      - page: Guide-Widgets',
  '        source: docs/wiki/pages/Guide-Widgets.md',
  '  - title: Future',
  '    kind: vision',
  '    pages:',
  '      - page: Vision',
  '        source: docs/wiki/pages/Vision.md',
  '      - page: Later',
  '        source: docs/wiki/pages/Later.md',
  '        pending: true',
  '  - title: Reference',
  '    pages:',
  '      - page: Module-Reference',
  '        registry: true',
  '      - page: Reference-Widgets',
  '        module: widgets',
  '        omitSubsections:',
  '          - Secrets',
  '        omitParagraphs:',
  '          - "Omitted paragraph"',
  '      - page: Reference-Gadgets',
  '        module: gadgets',
  '',
].join('\n');

const marker = (attributes: string) => '<!-- capability ' + attributes + ' -->';
const IMPLEMENTED = marker('id="widgets" status="implemented" source="src/widget.ts" test="tests/widget.test.ts" verified="2026-12-01"');

const BASE: Files = {
  '.firebaserc': JSON.stringify({ projects: { default: 'acme-prod-123' } }),
  'docs/modules/README.md': '| Module | Routes | Source |\n|---|---|---|\n| [Widgets](./widgets/README.md) | /widgets | src |\n| [Gadgets](./gadgets/README.md) | /gadgets | src |\n',
  'docs/modules/widgets/README.md': MODULE,
  'docs/modules/gadgets/README.md': '# Gadgets\n\n## Purpose and Scope\n\nGadgets.\n\n## Architecture and Data Flow\n\nFlow.\n',
  'docs/wiki/nav.yml': NAV,
  'docs/wiki/pages/Home.md': '# Welcome\n\nSee the [widgets guide](Guide-Widgets.md) and the [reference](../../modules/widgets/README.md).\n',
  'docs/wiki/pages/Guide-Widgets.md': '# Widgets\n\n' + IMPLEMENTED + '\nAdd a widget.\n',
  'docs/wiki/pages/Vision.md': '# Vision\n\n' + marker('id="ambient" status="planned"') + '\nEvery room an interface.\n',
  'src/widget.ts': 'export const WIDGETS_FLAG = "HOMEHUB_WIDGETS_ENABLED";\n',
  'tests/widget.test.ts': '',
};

function repo(overrides: Files = {}, remove: string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'wiki-test-'));
  for (const [path, content] of Object.entries({ ...BASE, ...overrides })) {
    if (remove.includes(path)) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const errorsOf = (root: string, options = {}) => check({ root, today: '2026-12-04', ...options }).errors;

describe('wiki (docs/wiki)', () => {
  test('the repository passes and builds deterministically', () => {
    const result = check({ today: '2026-12-04' });
    assert.deepEqual(result.errors, []);
    const a = build({ revision: 'a'.repeat(40) });
    const b = build({ revision: 'a'.repeat(40) });
    assert.deepEqual([...a.files.entries()], [...b.files.entries()]);
    assert.ok(a.files.has('_Sidebar.md') && a.files.has('_Footer.md') && a.files.has('Module-Reference.md'));
  });

  test('the fixture passes', () => {
    assert.deepEqual(errorsOf(repo()), []);
  });

  test('generated pages keep only allowlisted sections and drop tracker IDs', () => {
    const { files } = build({ root: repo() });
    const page = files.get('Reference-Widgets.md') ?? '';
    assert.match(page, /^# Widgets\n/);
    assert.match(page, /Generated from \[docs\/modules\/widgets\/README\.md\]/);
    assert.match(page, /^### Storage$/m);
    assert.doesNotMatch(page, /Status|Internal notes/, 'the preamble is not published');
    assert.doesNotMatch(page, /Rules detail|Authentication, Roles/, 'security sections stay in the repository');
    assert.doesNotMatch(page, /Hidden detail|Secrets/, 'omitted subsection');
    assert.doesNotMatch(page, /Omitted paragraph|Its second line/);
    assert.match(page, /Visible paragraph/);
    assert.doesNotMatch(page, /HH-07|WT-6a|WG-1/);
  });

  test('links point at wiki pages or at the source on main', () => {
    const { files } = build({ root: repo() });
    const page = files.get('Reference-Widgets.md') ?? '';
    assert.match(page, /\[Gadgets\]\(Reference-Gadgets#use\)/);
    assert.ok(page.includes('(' + BLOB + 'src/widget.ts)'));
    assert.match(files.get('Home.md') ?? '', /\(Guide-Widgets\)/);
    assert.match(files.get('Home.md') ?? '', /\(Reference-Widgets\)/);
  });

  test('tracker IDs are removed from headings and prose, never from code or links', () => {
    const h = { heading: true };
    assert.equal(strip('Device actions: pets (F4b-2; design 8.2, 10.4; PE-17a/c/e, D-P6, JC-14)', h), 'Device actions: pets');
    assert.equal(strip('Device actions: shopping (audit HP-33, HP-36; WT-6a; supersedes JC-24)', h), 'Device actions: shopping');
    assert.equal(strip('PINs (7)', h), 'PINs');
    assert.equal(strip('Actors and kid profiles (6.1, 6.2)', h), 'Actors and kid profiles');
    assert.equal(strip('Rate limited (429), refused (401/403) or invalid (400).'), 'Rate limited (429), refused (401/403) or invalid (400).');
    assert.equal(strip('Chips such as "Kitchen (1)".'), 'Chips such as "Kitchen (1)".');
    assert.equal(strip('The pad (design 14.6, 9) opens.'), 'The pad opens.');
    assert.equal(strip('One form (BL-12, ' + '\x60src/gtin.ts\x60' + ').'), 'One form (' + '\x60src/gtin.ts\x60' + ').');
    assert.equal(strip('a pending applicant, audit 3 HH-07; the roster'), 'a pending applicant; the roster');
    assert.equal(strip('the clock (EH-15: only in tests).'), 'the clock (only in tests).');
    assert.equal(strip('the week, CA-16.'), 'the week.');
    assert.equal(strip('Flags (how the feature is turned on)'), 'Flags (how the feature is turned on)');
    assert.equal(strip('\x60call(7)\x60 and [x](a(1).md)'), '\x60call(7)\x60 and [x](a(1).md)');
    assert.equal(strip('hashes with SHA-256 (SHA-256, 32 bytes)'), 'hashes with SHA-256 (SHA-256, 32 bytes)');
  });

  test('prohibited identifiers fail the check instead of being redacted', () => {
    const cases: [string, RegExp][] = [
      ['Deployed to acme-prod-123.', /Firebase project ID/],
      ['App 1:562837692805:web:a21c3805ca4921564d24ec.', /web app ID/],
      ['PATCH projects/562837692805/services.', /project number/],
      ['Runs as deploy@acme-prod-123.iam.gserviceaccount.com.', /service account/],
      ['Write to someone@gmail.com.', /email address/],
      ['The hub is at 192.168.1.20.', /IP address/],
      ['See docs/audits/report.md.', /private audit file/],
    ];
    for (const [line, label] of cases) {
      const errors = errorsOf(repo({ 'docs/modules/gadgets/README.md': '# Gadgets\n\n## Purpose and Scope\n\n' + line + '\n\n## Architecture and Data Flow\n\nFlow.\n' }));
      assert.ok(errors.some(error => label.test(error)), line + ' -> ' + errors.join(' | '));
    }
    const allowed = '# Gadgets\n\n## Purpose and Scope\n\nowner@example.com on 127.0.0.1; demo app 1:000000000000:web:e2e.\n\n## Architecture and Data Flow\n\nFlow.\n';
    assert.deepEqual(errorsOf(repo({ 'docs/modules/gadgets/README.md': allowed })), []);
  });

  test('the allowlist follows the sources', () => {
    const renamed = MODULE.replace('## Architecture and Data Flow', '## How it works');
    assert.ok(errorsOf(repo({ 'docs/modules/widgets/README.md': renamed })).some(e => /allows section "Architecture and Data Flow"/.test(e)));
    const noSecrets = MODULE.replace('### Secrets (7)', '### Keys');
    assert.ok(errorsOf(repo({ 'docs/modules/widgets/README.md': noSecrets })).some(e => /omits subsection "Secrets"/.test(e)));
    const noParagraph = MODULE.replace('Omitted paragraph', 'Renamed paragraph');
    assert.ok(errorsOf(repo({ 'docs/modules/widgets/README.md': noParagraph })).some(e => /omits a paragraph starting "Omitted paragraph"/.test(e)));
    const withNew = MODULE + '## Brand New Section\n\nNot reviewed yet.\n';
    const result = check({ root: repo({ 'docs/modules/widgets/README.md': withNew }), today: '2026-12-04' });
    assert.doesNotMatch(result.build.files.get('Reference-Widgets.md') ?? '', /Not reviewed yet/);
    assert.ok(result.warnings.some(w => /left out.*Brand New Section/.test(w)));
  });

  test('every registered module has a page and every page is listed', () => {
    const registry = BASE['docs/modules/README.md'] + '| [Sprockets](./sprockets/README.md) | /s | src |\n';
    assert.ok(errorsOf(repo({ 'docs/modules/README.md': registry, 'docs/modules/sprockets/README.md': '# S\n' })).some(e => /sprockets has no reference page/.test(e)));
    assert.ok(errorsOf(repo({ 'docs/wiki/pages/Stray.md': '# Stray\n' })).some(e => /Stray\.md: not listed/.test(e)));
    assert.ok(errorsOf(repo({}, ['docs/wiki/pages/Vision.md'])).some(e => /Vision.*does not exist/.test(e)));
  });

  test('navigation must be well formed', () => {
    const duplicate = NAV.replace('      - page: Vision\n', '      - page: Home\n');
    assert.ok(errorsOf(repo({ 'docs/wiki/nav.yml': duplicate })).some(e => /Home is listed twice/.test(e)));
    const outside = NAV.replace('source: docs/wiki/pages/Vision.md', 'source: AGENTS.md');
    assert.ok(errorsOf(repo({ 'docs/wiki/nav.yml': outside })).some(e => /must be a file in docs\/wiki\/pages/.test(e)));
    const badName = NAV.replace('page: Vision', 'page: my vision');
    assert.ok(errorsOf(repo({ 'docs/wiki/nav.yml': badName })).some(e => /must be letters, digits and hyphens/.test(e)));
    assert.ok(errorsOf(repo({ 'docs/wiki/nav.yml': 'sections: [' })).length > 0);
  });

  test('links must resolve', () => {
    const toPending = '# Welcome\n\n[Later](Later.md)\n';
    assert.ok(errorsOf(repo({ 'docs/wiki/pages/Home.md': toPending })).some(e => /links to .*Later/.test(e)));
    const toMissing = '# Welcome\n\n[code](../../../src/missing.ts)\n';
    assert.ok(errorsOf(repo({ 'docs/wiki/pages/Home.md': toMissing })).some(e => /src\/missing\.ts, which does not exist/.test(e)));
  });

  test('capability markers need evidence for what they claim', () => {
    const guide = (m: string) => repo({ 'docs/wiki/pages/Guide-Widgets.md': '# Widgets\n\n' + m + '\n' });
    const failing: [string, RegExp][] = [
      [marker('id="w" status="implemented" source="src/widget.ts" verified="2026-12-01"'), /implemented needs test=/],
      [marker('id="w" status="implemented" test="tests/widget.test.ts" verified="2026-12-01"'), /implemented needs source=/],
      [marker('id="w" status="implemented" source="src/widget.ts" test="tests/widget.test.ts"'), /verified="YYYY-MM-DD"/],
      [marker('id="w" status="implemented" source="src/gone.ts" test="tests/widget.test.ts" verified="2026-12-01"'), /src\/gone\.ts does not exist/],
      [marker('id="w" status="implemented" source="src/widget.ts" test="tests/widget.test.ts" verified="2027-01-01"'), /in the future/],
      [marker('id="w" status="done"'), /status must be one of/],
      [marker('status="planned"'), /needs an id/],
      [marker('id="w" status="in-development"'), /in-development needs source=/],
      [marker('id="w" status="planned"'), /a user guide needs at least one implemented/],
      [IMPLEMENTED.replace('verified', 'flag="HOMEHUB_WIDGETS_ENABLED" verified'), /needs flag-production/],
      [IMPLEMENTED.replace('verified', 'flag="HOMEHUB_NOPE" flag-production="on" verified'), /HOMEHUB_NOPE is not used/],
      [IMPLEMENTED.replace('verified', 'flag="HOMEHUB_WIDGETS_ENABLED" flag-production="off" verified'), /flag is off in production/],
    ];
    for (const [m, expected] of failing) {
      const errors = errorsOf(guide(m));
      assert.ok(errors.some(error => expected.test(error)), m + ' -> ' + errors.join(' | '));
    }
    const vision = repo({ 'docs/wiki/pages/Vision.md': '# Vision\n\n' + IMPLEMENTED + '\n' });
    assert.ok(errorsOf(vision).some(e => /vision pages make no implementation claims/.test(e)));
    const flagged = IMPLEMENTED.replace('verified', 'flag="HOMEHUB_WIDGETS_ENABLED" flag-production="on" verified');
    assert.deepEqual(errorsOf(guide(flagged)), []);
    const stale = check({ root: guide(IMPLEMENTED), today: '2027-06-01' });
    assert.ok(stale.warnings.some(w => /over 90 days ago/.test(w)));
    const rendered = build({ root: repo() }).files.get('Guide-Widgets.md') ?? '';
    assert.match(rendered, /<sub>\*\*Implemented\*\* · checked 2026-12-01<\/sub>/);
    assert.doesNotMatch(rendered, /<!--/);
    assert.equal(parseMarkers(BASE['docs/wiki/pages/Guide-Widgets.md']).length, 1);
  });

  test('reviewed rewrites reword generated pages; stale ones and leftover labels block a release', () => {
    const rewrites = (entries: string) => ({ 'docs/wiki/rewrites.yml': 'keep:\n  - F8\npages:\n  Reference-Widgets:\n' + entries });
    const kept = '    - find: "Kept in Firestore."\n      replace: "Stored in Firestore."\n';
    const page = build({ root: repo(rewrites(kept)) }).files.get('Reference-Widgets.md') ?? '';
    assert.match(page, /Stored in Firestore\./);
    assert.doesNotMatch(page, /Kept in Firestore/);
    assert.ok(page.includes('/blob/main/docs/modules/widgets/README.md'), 'the source file itself is untouched');

    const release = { release: true, revision: 'b'.repeat(40) };
    const stale = repo(rewrites(kept + '    - find: "Not in the page"\n      replace: "x"\n'));
    assert.deepEqual(errorsOf(stale), []);
    assert.ok(check({ root: stale, today: '2026-12-04' }).warnings.some(w => /"Not in the page" no longer matches/.test(w)));
    assert.ok(errorsOf(stale, release).some(e => /"Not in the page" no longer matches/.test(e)));

    const twice = repo(rewrites('    - find: "Widgets"\n      replace: "Gizmos"\n'));
    assert.ok(errorsOf(twice, release).some(e => /"Widgets" matches \d+ times \(add all: true/.test(e)));
    assert.match(build({ root: repo(rewrites('    - find: "Widgets"\n      replace: "Gizmos"\n      all: true\n')) }).files.get('Reference-Widgets.md') ?? '', /^# Gizmos$/m);

    const labelled = repo({ ...rewrites(kept), 'docs/modules/gadgets/README.md': BASE['docs/modules/gadgets/README.md'] + '\nShipped in member privacy release C, after review N1 and M8a. Press F8.\n' });
    assert.deepEqual(errorsOf(labelled), []);
    const labels = errorsOf(labelled, release).join('\n');
    assert.match(labels, /Reference-Gadgets\.md: internal references left.*M8a.*member privacy release C.*review N1/);
    assert.doesNotMatch(labels, /F8/, 'keep lists labels that mean something to readers');

    const written = repo({ 'docs/wiki/rewrites.yml': 'pages:\n  Home:\n    - find: "a"\n      replace: "b"\n' });
    assert.ok(errorsOf(written).some(e => /rewrites\.yml: Home is not a generated page/.test(e)));
    assert.ok(errorsOf(repo({ 'docs/wiki/rewrites.yml': 'pages:\n  Reference-Widgets:\n    - find: ""\n      replace: "b"\n' })).some(e => /needs a non-empty find/.test(e)));
  });

  test('a parenthesis left empty or leading with a separator by an inline audit reference is tidied', () => {
    assert.equal(strip('**Control budgets (audit 3 HH-09).** Every switch.'), '**Control budgets.** Every switch.');
    assert.equal(strip('Never stored in plain text (audit 3 HH-01, see "Token encryption").'), 'Never stored in plain text (see "Token encryption").');
    assert.equal(strip('Calls `foo()` and `bar(, x)`.'), 'Calls `foo()` and `bar(, x)`.');
  });

  test('a release build needs the full revision and a Home page', () => {
    assert.ok(errorsOf(repo(), { release: true }).some(e => /--revision must be the full commit SHA/.test(e)));
    assert.deepEqual(errorsOf(repo(), { release: true, revision: 'b'.repeat(40) }), []);
    const pendingHome = NAV.replace('source: docs/wiki/pages/Home.md', 'source: docs/wiki/pages/Home.md\n        pending: true');
    const root = repo({ 'docs/wiki/nav.yml': pendingHome, 'docs/wiki/pages/Home.md': '# Welcome\n' });
    assert.ok(errorsOf(root, { release: true, revision: 'b'.repeat(40) }).some(e => /Home page is not written yet/.test(e)));
    const footer = build({ root: repo(), revision: 'c'.repeat(40) }).files.get('_Footer.md') ?? '';
    assert.match(footer, /Built from \[cccccccccccc\]\(https:\/\/github\.com\/PHead2001\/HomeHub\/commit\/c{40}\) on main/);
  });

  test('reading the live wiki: absent and empty are "no pages", any other failure throws', () => {
    const git = (args: string[], cwd?: string) => assert.equal(spawnSync('git', args, { cwd, encoding: 'utf8' }).status, 0);
    const empty = mkdtempSync(join(tmpdir(), 'wiki-empty-'));
    git(['init', '--quiet', '--bare', empty]);
    assert.equal(clone(empty), null);
    const source = mkdtempSync(join(tmpdir(), 'wiki-src-'));
    git(['init', '--quiet', source]);
    writeFileSync(join(source, 'Home.md'), 'placeholder\n');
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', 'Home.md'], source);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'x'], source);
    const dir = clone(source);
    assert.ok(dir && readdirSync(dir).includes('Home.md'));
    assert.throws(() => clone(join(tmpdir(), 'no-such-wiki-' + Date.now())), /Could not read the live wiki/);
    const absent = wikiIsAbsent as (stderr: string) => boolean;
    assert.equal(absent("remote: Repository not found.\nfatal: repository 'https://github.com/o/r.wiki.git/' not found"), true);
    assert.equal(absent("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), true);
    assert.equal(absent('fatal: unable to access: Could not resolve host: github.com'), false);
    assert.equal(absent('fatal: unable to access: The requested URL returned error: 500'), false);
  });

  test('the preview compares with the live wiki and never plans deletions', () => {
    const live = mkdtempSync(join(tmpdir(), 'wiki-live-'));
    writeFileSync(join(live, 'Home.md'), 'old\n');
    writeFileSync(join(live, 'Same.md'), 'same\n');
    writeFileSync(join(live, 'Hand-Edited.md'), 'theirs\n');
    const files = new Map([['Home.md', 'new\n'], ['New.md', 'x\n'], ['Same.md', 'same\n']]);
    const diff = (diffWiki as (f: Map<string, string>, d: string | null) => Record<string, unknown>)(files, live);
    assert.deepEqual(diff, { added: ['New.md'], changed: ['Home.md'], unchanged: ['Same.md'], notBuilt: ['Hand-Edited.md'], liveExists: true });
    const empty = (diffWiki as (f: Map<string, string>, d: string | null) => Record<string, unknown>)(files, null);
    assert.equal(empty.liveExists, false);
  });
});
