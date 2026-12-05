// HomeHub wiki generator and checker (docs/wiki/README.md). The wiki is a publication target:
// its sources are docs/wiki/pages (written by hand, reviewed in pull requests) and the module
// documentation under docs/modules (one generated reference page per registered module).
// docs/wiki/nav.yml is the allowlist: a file or section it does not name is never published.
//
//   node scripts/wiki/wiki.mjs build [--out out/wiki] [--revision <sha>]
//   node scripts/wiki/wiki.mjs check [--release] [--revision <sha>] [--today YYYY-MM-DD]
//   node scripts/wiki/wiki.mjs diff --built out/wiki [--live <dir>] [--summary <file>]
//
// The build is deterministic: the same sources and revision give byte-identical pages.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

export const REPOSITORY = 'PHead2001/HomeHub';
export const BLOB = 'https://github.com/' + REPOSITORY + '/blob/main/';
export const COMMIT = 'https://github.com/' + REPOSITORY + '/commit/';
export const WIKI_REMOTE = 'https://github.com/' + REPOSITORY + '.wiki.git';
export const STATUSES = ['implemented', 'in-development', 'planned', 'experimental', 'not-verified'];
const STATUS_LABEL = {
  implemented: 'Implemented',
  'in-development': 'In development',
  planned: 'Planned',
  experimental: 'Experimental',
  'not-verified': 'Not verified',
};
const PAGE_NAME = /^[A-Z][A-Za-z0-9-]*$/;
const STALE_DAYS = 90;
const HOLD = '\x00';
const HELD = /\x00(\d+)\x00/g;

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (root, path) => readFileSync(join(root, path), 'utf8').replace(/\r\n?/g, '\n');

// ---------------------------------------------------------------------------------------------
// Navigation (the allowlist)

/** Reads docs/wiki/nav.yml. Returns { nav, problems }. */
export function loadNav(root = defaultRoot) {
  const problems = [];
  let nav;
  try {
    nav = parseYaml(read(root, 'docs/wiki/nav.yml'));
  } catch (error) {
    return { nav: null, problems: ['docs/wiki/nav.yml: ' + error.message.split('\n')[0]] };
  }
  if (!nav || !Array.isArray(nav.sections)) return { nav: null, problems: ['docs/wiki/nav.yml: needs a sections list'] };
  if (!Array.isArray(nav.moduleSections)) problems.push('docs/wiki/nav.yml: needs a moduleSections list');
  const seen = new Set();
  for (const section of nav.sections) {
    if (typeof section?.title !== 'string' || !Array.isArray(section.pages)) {
      problems.push('docs/wiki/nav.yml: every section needs a title and a pages list');
      continue;
    }
    if (section.kind !== undefined && !['guide', 'vision', 'reference', 'general'].includes(section.kind)) {
      problems.push('docs/wiki/nav.yml: section ' + section.title + ' has an unknown kind ' + section.kind);
    }
    for (const page of section.pages) {
      const name = page?.page;
      if (typeof name !== 'string' || !PAGE_NAME.test(name)) {
        problems.push('docs/wiki/nav.yml: page name ' + JSON.stringify(name) + ' must be letters, digits and hyphens, starting with a capital');
        continue;
      }
      if (seen.has(name)) problems.push('docs/wiki/nav.yml: page ' + name + ' is listed twice');
      seen.add(name);
      const kinds = ['source', 'module', 'registry', 'doc'].filter(key => page[key] !== undefined);
      if (kinds.length !== 1) problems.push('docs/wiki/nav.yml: page ' + name + ' needs exactly one of source, module, registry or doc');
      if (page.source !== undefined && !/^docs\/wiki\/pages\/[A-Za-z0-9-]+\.md$/.test(page.source)) problems.push('docs/wiki/nav.yml: page ' + name + ' source must be a file in docs/wiki/pages');
      if (page.doc !== undefined && !/^docs\/testing\/[A-Za-z0-9-]+\.md$/.test(page.doc)) problems.push('docs/wiki/nav.yml: page ' + name + ' doc must be a file in docs/testing');
    }
  }
  return { nav, problems };
}

/** Every page in nav order, with its section. */
export const navPages = nav => nav.sections.flatMap(section => section.pages.map(page => ({ ...page, section })));

/**
 * Reads docs/wiki/rewrites.yml: reviewed wording changes applied to generated pages, so a reader
 * isn't shown internal references while docs/modules keeps them. Returns { rewrites, keep, problems }.
 */
export function loadRewrites(root = defaultRoot) {
  const path = 'docs/wiki/rewrites.yml';
  if (!existsSync(join(root, path))) return { rewrites: {}, keep: [], problems: [] };
  let data;
  try {
    data = parseYaml(read(root, path)) ?? {};
  } catch (error) {
    return { rewrites: {}, keep: [], problems: [path + ': ' + error.message.split('\n')[0]] };
  }
  const problems = [];
  const keep = Array.isArray(data.keep) && data.keep.every(value => typeof value === 'string') ? data.keep : [];
  if (data.keep !== undefined && keep !== data.keep) problems.push(path + ': keep must be a list of strings');
  const rewrites = {};
  for (const [page, list] of Object.entries(data.pages ?? {})) {
    if (!Array.isArray(list)) {
      problems.push(path + ': ' + page + ' needs a list of rewrites');
      continue;
    }
    rewrites[page] = [];
    for (const entry of list) {
      const valid = typeof entry?.find === 'string' && entry.find !== '' && typeof entry.replace === 'string' && (entry.all === undefined || typeof entry.all === 'boolean');
      if (valid) rewrites[page].push(entry);
      else problems.push(path + ': every ' + page + ' entry needs a non-empty find, a replace string and, optionally, all: true');
    }
  }
  return { rewrites, keep, problems };
}

/** Applies rewrites to a page. Returns { text, stale }: stale lists each find that matched nothing, or several times without all. */
export function applyRewrites(text, list = []) {
  const stale = [];
  for (const { find, replace, all } of list) {
    const count = text.split(find).length - 1;
    if (count === 0 || (count > 1 && !all)) stale.push({ find, count });
    else text = text.split(find).join(replace);
  }
  return { text, stale };
}

// ---------------------------------------------------------------------------------------------
// Markdown helpers

/** Splits markdown into blocks of { heading, level, lines } at ## and ### headings outside code fences. */
export function splitSections(text) {
  const blocks = [{ heading: null, level: 1, lines: [] }];
  let fence = null;
  for (const line of text.split('\n')) {
    const fenceMatch = /^\s*(\x60{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
    }
    const heading = !fence && /^(#{2,3}) (.+?)\s*$/.exec(line);
    if (heading) blocks.push({ heading: heading[2], level: heading[1].length, lines: [line] });
    else blocks.at(-1).lines.push(line);
  }
  return blocks;
}

// An internal tracker or audit reference: "WT-6a", "D-T10", "HH-07", "F4b-1", "M8a", "S4", "R1-R6",
// "design 14.6", "audit 3", "re-review R1", "supersedes JC-24", or a bare section number.
const ID_TOKEN = /\b(?:[A-Z]{1,4}-[A-Z]?\d+[a-z]*(?:[/-][A-Za-z0-9]+)*|[A-Z]\d+[a-z]?(?:[/-][A-Za-z0-9]+)*|\d+(?:\.\d+)*[a-z]?(?:[/-][\d.]+)*|audit|design|re-review|supersedes|infrastructure|part|and|see)\b/g;
const NOT_TRACKER_IDS = /^(?:UTF|SHA|EAN|GTIN|ISO|HMAC|AES|RFC|IPV|TLS|UPC|ES|MD|FNV|X|ECMA|RS|HS|PS|EC|P|K)-/;
const isIdOnly = part =>
  /[A-Za-z0-9]/.test(part) &&
  ![...part.matchAll(/\b[A-Z]{1,4}-[A-Z]?\d+/g)].some(match => NOT_TRACKER_IDS.test(match[0])) &&
  part.replace(ID_TOKEN, '').replace(/[\s,;/.\-]/g, '') === '';

/** Splits on ; and , outside backticks. */
function splitParts(inner) {
  const parts = [];
  let current = '';
  let code = false;
  for (const ch of inner) {
    if (ch === '\x60') code = !code;
    if (!code && (ch === ';' || ch === ',')) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

// A parenthetical counts as a tracker reference only if it names one; a bare number such as an
// HTTP status "(429)" or a count "Kitchen (1)" is product content unless a heading carries it.
const TRACKER_CONTEXT = /\b(?:[A-Z]{1,4}-[A-Z]?\d+[a-z]*|[A-Z]\d+[a-z]?|audit|design|re-review|supersedes)\b/;
const namesTracker = text => [...text.matchAll(new RegExp(TRACKER_CONTEXT.source, 'g'))].some(match => !NOT_TRACKER_IDS.test(match[0]));

/** Removes internal tracker and audit references from one line (owner decision 2). In a heading, bare section numbers go too. */
export function stripTrackerIds(line, { heading = false } = {}) {
  const saved = [];
  const keep = s => HOLD + (saved.push(s) - 1) + HOLD;
  const restore = s => s.replace(HELD, (_, i) => saved[Number(i)]);
  // Protect code spans and link targets.
  let text = line.replace(/\x60[^\x60]*\x60/g, keep).replace(/\]\([^)]*\)/g, keep);
  // "..., audit 3 HH-07;" written inline.
  text = text.replace(/,?\s*\baudit(?: \d+)? [A-Z]{1,4}-[A-Z]?\d+[a-z]*(?:(?:,| and) [A-Z]{1,4}-[A-Z]?\d+[a-z]*)*/g, '');
  // A parenthesis that held only that reference ("Control budgets (audit 3 HH-09).") goes with it.
  text = text.replace(/ ?\(\s*\)/g, '');
  // ...and one that began with it keeps the rest: "(audit 3 HH-03: rest)" reads "(rest)".
  text = text.replace(/\(\s*[,;:]\s*/g, '(');
  text = text.replace(/ ?\(([^()\n]*)\)/g, (whole, inner) => {
    if (!heading && !namesTracker(restore(inner))) return whole;
    const parts = splitParts(restore(inner));
    const kept = parts.filter(part => part.trim() && !isIdOnly(part.trim()));
    if (kept.length === parts.length) return whole;
    if (!kept.length) return '';
    return ' (' + kept.map(part => part.trim()).join(', ') + ')';
  });
  // A lead-in such as "(EH-15: ..." or "D-T5: a personal sign-in ..." and a trailing ", CA-16." lose the ID.
  const id = '[A-Z]{1,4}-[A-Z]?\\d+[a-z]*';
  const tracker = value => !NOT_TRACKER_IDS.test(value);
  text = text.replace(new RegExp('(^|\\(|;\\s|\\.\\s)((?:' + id + ')(?:(?:,| and)\\s*' + id + ')*):\\s+(\\S)', 'g'), (whole, before, ids, next) => {
    if (!ids.split(/,| and/).every(value => tracker(value.trim()))) return whole;
    return before + (before === '(' || before.startsWith(';') ? next : next.toUpperCase());
  });
  text = text.replace(new RegExp(',\\s*(' + id + ')(?=[.)]|$)', 'g'), (whole, value) => (tracker(value) ? '' : whole));
  return restore(text).replace(/ +([,;.:])/g, '$1');
}

const withoutCode = text => text.replace(/\x60{3}[\s\S]*?\x60{3}/g, '').replace(/\x60[^\x60\n]*\x60/g, '');

// Internal labels other than tracker IDs: project phases and reviews ("M8a", "F4b-1", "review N1"),
// release letters ("member privacy release C") and plan section numbers ("section 13").
const INTERNAL_LABEL = /(?<![\w./#-])(?:(?:member privacy )?release [A-Z]|(?:security )?review [A-Z]\d+|(?:section|policy|wave|part) \d+(?:\.\d+)*|guardrail G\d+|[A-Z]\d+[a-z]?(?:-\d+)?)(?![\w-])/g;

/**
 * Tracker IDs and internal labels still present after stripping and rewrites. They are warnings
 * in pull requests and errors for a release; `keep` (docs/wiki/rewrites.yml) lists labels that
 * mean something to readers, such as a key name.
 */
export function remainingIds(text, keep = []) {
  const found = new Set();
  const prose = withoutCode(text);
  for (const match of prose.matchAll(/\b[A-Z]{1,4}-[A-Z]?\d+[a-z]*\b/g)) {
    if (!NOT_TRACKER_IDS.test(match[0])) found.add(match[0]);
  }
  for (const match of prose.matchAll(INTERNAL_LABEL)) found.add(match[0]);
  return [...found].filter(value => !keep.includes(value)).sort();
}

// ---------------------------------------------------------------------------------------------
// Links

/** Rewrites one link target found in a source file into its published form. */
export function rewriteTarget(target, sourcePath, pageForSource) {
  if (/^(?:https?:|mailto:)/.test(target) || target.startsWith('#')) return target;
  const [pathPart, anchor] = target.split('#', 2);
  const resolved = posix.normalize(posix.join(posix.dirname(sourcePath), decodeURI(pathPart)));
  const page = pageForSource.get(resolved);
  if (page) return page + (anchor ? '#' + anchor : '');
  return BLOB + resolved.replace(/\/$/, '') + (anchor ? '#' + anchor : '');
}

const rewriteLinks = (text, sourcePath, pageForSource) =>
  text.replace(/\]\(<?([^)\s>]+)>?\)/g, (_, target) => '](' + rewriteTarget(target, sourcePath, pageForSource) + ')');

// ---------------------------------------------------------------------------------------------
// Capability markers

const MARKER = /<!--\s*capability\b([\s\S]*?)-->/g;

/** Parses every capability marker in an authored page. */
export function parseMarkers(text) {
  const markers = [];
  for (const match of text.matchAll(MARKER)) {
    const attributes = {};
    for (const attribute of match[1].matchAll(/([a-z-]+)="([^"]*)"/g)) attributes[attribute[1]] = attribute[2];
    markers.push({ attributes, line: text.slice(0, match.index).split('\n').length });
  }
  return markers;
}

const list = value => (value ? value.split(/\s+/).filter(Boolean) : []);

const renderMarkers = text =>
  text.replace(MARKER, raw => {
    const { attributes } = parseMarkers(raw)[0];
    const label = STATUS_LABEL[attributes.status] ?? 'Not verified';
    const checked = attributes.status === 'implemented' && attributes.verified ? ' · checked ' + attributes.verified : '';
    return '<sub>**' + label + '**' + checked + '</sub>';
  });

// ---------------------------------------------------------------------------------------------
// Build

function registryModules(root) {
  const registry = read(root, 'docs/modules/README.md');
  return [...registry.matchAll(/^\| \[([^\]]+)\]\(\.\/([^/)]+)\/README\.md\) \| ([^|]*) \|/gm)].map(match => ({
    title: match[1],
    slug: match[2],
    routes: match[3].trim(),
  }));
}

const cleanHeadingLine = line => line.replace(/^(#{2,3}) (.+)$/, (_, hashes, text) => hashes + ' ' + stripTrackerIds(text, { heading: true }).trim());

function generateModulePage(root, page, nav, pageForSource) {
  const sourcePath = 'docs/modules/' + page.module + '/README.md';
  const text = read(root, sourcePath);
  const sections = page.sections ?? nav.moduleSections;
  const omitSubsections = page.omitSubsections ?? [];
  const omitParagraphs = page.omitParagraphs ?? [];
  const title = /^# (.+)$/m.exec(text)?.[1] ?? page.page;
  const out = [
    '# ' + stripTrackerIds(title, { heading: true }),
    '',
    '> Generated from [' + sourcePath + '](' + BLOB + sourcePath + '). Edit that file through a pull request; this wiki is not edited directly.',
    '',
  ];
  const leftOut = [];
  let current = null;
  for (const block of splitSections(text)) {
    if (block.level === 1) continue; // the preamble (title and status notes) is not published
    if (block.level === 2) {
      current = sections.includes(block.heading) ? block.heading : null;
      if (!current) leftOut.push(block.heading);
    }
    if (!current) continue;
    if (block.level === 3 && omitSubsections.includes(stripTrackerIds(block.heading, { heading: true }).trim())) continue;
    let skipping = false;
    for (const line of block.lines) {
      if (line.trim() === '') skipping = false;
      if (omitParagraphs.some(prefix => line.startsWith(prefix))) skipping = true;
      if (!skipping) out.push(/^#{2,3} /.test(line) ? cleanHeadingLine(line) : stripTrackerIds(line));
    }
  }
  const body = rewriteLinks(out.join('\n'), sourcePath, pageForSource).replace(/\n{3,}/g, '\n\n').trim();
  return { body: body + '\n', leftOut };
}

function generateRegistryPage(root, page, nav) {
  const modulePages = new Map(navPages(nav).filter(p => p.module).map(p => [p.module, p.page]));
  const rows = registryModules(root).map(module => {
    const target = modulePages.get(module.slug);
    const name = target ? '[' + module.title + '](' + target + ')' : module.title;
    return '| ' + name + ' | ' + stripTrackerIds(module.routes) + ' |';
  });
  return [
    '# ' + (page.title ?? 'Module reference'),
    '',
    '> Generated from [docs/modules/README.md](' + BLOB + 'docs/modules/README.md), the canonical module registry.',
    '',
    "Each module page is generated from that module's documentation in the repository. Sections that only matter to maintainers (security detail, validation commands, update rules) are left out here and stay in the repository.",
    '',
    '| Module | Routes and interfaces |',
    '|---|---|',
    ...rows,
    '',
  ].join('\n');
}

function generateDocPage(root, page, pageForSource) {
  const sourcePath = page.doc;
  const text = read(root, sourcePath);
  const sections = page.sections ?? [];
  const title = /^# (.+)$/m.exec(text)?.[1] ?? page.page;
  const out = ['# ' + title, '', '> Generated from [' + sourcePath + '](' + BLOB + sourcePath + '). Edit that file through a pull request.', ''];
  const leftOut = [];
  let current = null;
  for (const block of splitSections(text)) {
    if (block.level === 1) continue;
    if (block.level === 2) {
      current = sections.includes(block.heading) ? block.heading : null;
      if (!current) leftOut.push(block.heading);
    }
    if (current) out.push(...block.lines.map(line => (/^#{2,3} /.test(line) ? cleanHeadingLine(line) : stripTrackerIds(line))));
  }
  return { body: rewriteLinks(out.join('\n'), sourcePath, pageForSource).replace(/\n{3,}/g, '\n\n').trim() + '\n', leftOut };
}

function authoredPage(root, page, pageForSource) {
  const text = read(root, page.source);
  return rewriteLinks(renderMarkers(text), page.source, pageForSource).replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** Builds every page. Returns { files: Map(name -> content), leftOut, pending, problems }. */
export function buildWiki({ root = defaultRoot, revision = null } = {}) {
  const { nav, problems } = loadNav(root);
  const files = new Map();
  const leftOut = {};
  const pending = [];
  const stale = {};
  if (!nav) return { files, leftOut, pending, stale, problems };
  const { rewrites, problems: rewriteProblems } = loadRewrites(root);
  problems.push(...rewriteProblems);
  const pages = navPages(nav);
  const live = pages.filter(page => !page.pending);
  pending.push(...pages.filter(page => page.pending).map(page => page.page));
  const pageForSource = new Map();
  for (const page of live) {
    if (page.source) pageForSource.set(page.source, page.page);
    if (page.module) pageForSource.set('docs/modules/' + page.module + '/README.md', page.page);
    if (page.registry) pageForSource.set('docs/modules/README.md', page.page);
    if (page.doc) pageForSource.set(page.doc, page.page);
  }
  for (const page of live) {
    const missing = [page.source, page.doc, page.module && 'docs/modules/' + page.module + '/README.md'].find(path => path && !existsSync(join(root, path)));
    if (missing) {
      problems.push('docs/wiki/nav.yml: page ' + page.page + ' names ' + missing + ', which does not exist');
      continue;
    }
    if (page.source) files.set(page.page + '.md', authoredPage(root, page, pageForSource));
    else if (page.registry) files.set(page.page + '.md', generateRegistryPage(root, page, nav));
    else {
      const generated = page.doc ? generateDocPage(root, page, pageForSource) : generateModulePage(root, page, nav, pageForSource);
      const rewritten = applyRewrites(generated.body, rewrites[page.page]);
      files.set(page.page + '.md', rewritten.text);
      if (rewritten.stale.length) stale[page.page] = rewritten.stale;
      leftOut[page.page] = generated.leftOut;
    }
  }
  const sidebar = files.has('Home.md') ? ['**[HomeHub](Home)**', ''] : ['**HomeHub**', ''];
  for (const section of nav.sections) {
    const shown = section.pages.filter(page => files.has(page.page + '.md'));
    if (!shown.length) continue;
    sidebar.push('**' + section.title + '**', '');
    for (const page of shown) sidebar.push('- [' + (page.title ?? page.page.replace(/-/g, ' ')) + '](' + page.page + ')');
    sidebar.push('');
  }
  files.set('_Sidebar.md', sidebar.join('\n').trim() + '\n');
  const built = revision ? 'Built from [' + revision.slice(0, 12) + '](' + COMMIT + revision + ') on main.' : 'Local build (no revision).';
  files.set('_Footer.md', built + ' Sources: [docs/wiki](' + BLOB + 'docs/wiki) and [docs/modules](' + BLOB + 'docs/modules). Changes go through pull requests; this wiki is not edited directly.\n');
  const sorted = new Map([...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const generatedPages = new Set(live.filter(page => page.module || page.doc).map(page => page.page));
  for (const page of Object.keys(rewrites)) {
    if (!generatedPages.has(page)) problems.push('docs/wiki/rewrites.yml: ' + page + ' is not a generated page in docs/wiki/nav.yml (edit a written page directly)');
  }
  return { files: sorted, leftOut, pending, stale, problems };
}

// ---------------------------------------------------------------------------------------------
// Checks

/** Patterns that must never be published. A match fails the check; nothing is redacted. */
export function denyPatterns(root = defaultRoot) {
  const patterns = [
    ['Google Cloud project number', /\bprojects\/\d{6,}\b/],
    ['Firebase web app ID', /\b1:[1-9]\d{5,}:web:[0-9a-f]{6,}\b/],
    ['service account address', /[\w.-]+@[\w-]+\.iam\.gserviceaccount\.com/],
    ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
    ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
    ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
    ['OpenAI key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
    ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
    ['JSON Web Token', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./],
    ['email address', /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net|test)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
    ['IP address', /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/],
    ['private audit file', /docs\/audits|\.local\.md\b|HomeHub-audit/i],
  ];
  if (existsSync(join(root, '.firebaserc'))) {
    const projects = Object.values(JSON.parse(read(root, '.firebaserc')).projects ?? {});
    for (const id of new Set(projects)) patterns.push(['Firebase project ID', new RegExp('\\b' + id.replace(/[^A-Za-z0-9]/g, c => '\\' + c) + '\\b')]);
  }
  return patterns;
}

function walk(root, dir, out = []) {
  if (!existsSync(join(root, dir))) return out;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir + '/' + entry.name;
    if (entry.isDirectory()) walk(root, path, out);
    else out.push(path);
  }
  return out.sort();
}

const daysBetween = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);

/** Runs every check. Returns { errors, warnings, build }. */
export function checkWiki({ root = defaultRoot, release = false, revision = null, today = null } = {}) {
  const errors = [];
  const warnings = [];
  const build = buildWiki({ root, revision });
  errors.push(...build.problems);
  const { keep } = loadRewrites(root);
  // Internal references and stale rewrites are for review in a pull request, and block a release.
  const review = release ? errors : warnings;
  const { nav } = loadNav(root);
  if (!nav) return { errors, warnings, build };
  const pages = navPages(nav);

  // Registry and allowlist drift.
  const registered = registryModules(root).map(module => module.slug);
  const listed = pages.filter(page => page.module).map(page => page.module);
  for (const slug of registered) if (!listed.includes(slug)) errors.push('docs/wiki/nav.yml: registered module ' + slug + ' has no reference page');
  for (const slug of listed) if (!registered.includes(slug)) errors.push('docs/wiki/nav.yml: module ' + slug + ' is not in docs/modules/README.md');
  for (const page of pages.filter(p => p.module || p.doc)) {
    const path = page.module ? 'docs/modules/' + page.module + '/README.md' : page.doc;
    if (!existsSync(join(root, path))) continue;
    const text = read(root, path);
    const blocks = splitSections(text);
    const headings = blocks.filter(block => block.level === 2).map(block => block.heading);
    const sub = blocks.filter(block => block.level === 3).map(block => stripTrackerIds(block.heading, { heading: true }).trim());
    for (const heading of page.sections ?? (page.module ? nav.moduleSections : [])) {
      if (!headings.includes(heading)) errors.push('docs/wiki/nav.yml: page ' + page.page + ' allows section "' + heading + '", which ' + path + ' no longer has');
    }
    for (const heading of page.omitSubsections ?? []) {
      if (!sub.includes(heading)) errors.push('docs/wiki/nav.yml: page ' + page.page + ' omits subsection "' + heading + '", which ' + path + ' no longer has (check nothing new is published in its place)');
    }
    for (const prefix of page.omitParagraphs ?? []) {
      if (!text.split('\n').some(line => line.startsWith(prefix))) errors.push('docs/wiki/nav.yml: page ' + page.page + ' omits a paragraph starting "' + prefix + '", which ' + path + ' no longer has (check nothing new is published in its place)');
    }
  }
  const authored = new Set(pages.filter(page => page.source).map(page => page.source));
  for (const path of walk(root, 'docs/wiki/pages')) {
    if (!authored.has(path)) errors.push(path + ': not listed in docs/wiki/nav.yml (unlisted pages are never published)');
  }

  // Published content.
  const names = new Set([...build.files.keys()].map(name => name.replace(/\.md$/, '')));
  const patterns = denyPatterns(root);
  for (const [name, content] of build.files) {
    content.split('\n').forEach((line, index) => {
      for (const [label, pattern] of patterns) {
        if (pattern.test(line)) errors.push('wiki/' + name + ':' + (index + 1) + ': contains a ' + label + ' (fix the source or its allowlist; nothing is redacted automatically)');
      }
    });
    for (const match of content.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (target.startsWith(BLOB)) {
        const path = decodeURI(target.slice(BLOB.length).split('#')[0]);
        if (!existsSync(join(root, path))) errors.push('wiki/' + name + ': links to ' + path + ', which does not exist');
      } else if (!/^(?:https?:|mailto:|#)/.test(target) && !names.has(target.split('#')[0])) {
        errors.push('wiki/' + name + ': links to page ' + target + ', which is not published');
      }
    }
    const ids = remainingIds(content, keep);
    if (ids.length && !name.startsWith('_')) review.push('wiki/' + name + ': internal references left (reword them in docs/wiki/rewrites.yml, or list a meaningful one under keep): ' + ids.join(', '));
  }
  for (const [page, entries] of Object.entries(build.stale ?? {})) {
    for (const { find, count } of entries) {
      review.push('docs/wiki/rewrites.yml: ' + page + ': ' + JSON.stringify(find) + (count ? ' matches ' + count + ' times (add all: true, or a longer find)' : ' no longer matches (the source changed; update or remove the entry)'));
    }
  }
  for (const [page, sections] of Object.entries(build.leftOut)) {
    if (sections.length) warnings.push('wiki/' + page + '.md: sections left out (not allowlisted): ' + sections.join('; '));
  }

  // Capability markers.
  for (const page of pages.filter(p => p.source && !p.pending && existsSync(join(root, p.source)))) {
    const text = read(root, page.source);
    const markers = parseMarkers(text);
    const kind = page.section.kind ?? 'general';
    for (const { attributes, line } of markers) {
      const where = page.source + ':' + line;
      const { status, id, verified, flag } = attributes;
      if (!id) errors.push(where + ': capability marker needs an id');
      if (!STATUSES.includes(status)) {
        errors.push(where + ': capability status must be one of ' + STATUSES.join(', '));
        continue;
      }
      if (kind === 'vision' && status === 'implemented') errors.push(where + ': vision pages make no implementation claims; link to the user guide instead');
      for (const path of [...list(attributes.source), ...list(attributes.test)]) {
        if (!existsSync(join(root, path))) errors.push(where + ': ' + path + ' does not exist');
      }
      if (status === 'implemented') {
        if (!list(attributes.source).length) errors.push(where + ': implemented needs source="<path>"');
        if (!list(attributes.test).length) errors.push(where + ': implemented needs test="<path>"');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(verified ?? '')) errors.push(where + ': implemented needs verified="YYYY-MM-DD"');
        else if (today && daysBetween(verified, today) < 0) errors.push(where + ': verified date is in the future');
        else if (today && daysBetween(verified, today) > STALE_DAYS) warnings.push(where + ': last verified ' + verified + ', over ' + STALE_DAYS + ' days ago');
      }
      if (status === 'in-development' && !list(attributes.source).length) errors.push(where + ': in-development needs source="<path>"');
      if (flag !== undefined) {
        if (!['on', 'off'].includes(attributes['flag-production'])) errors.push(where + ': flag ' + flag + ' needs flag-production="on" or "off"');
        const sourceFiles = [...walk(root, 'src'), 'apphosting.yaml'].filter(path => existsSync(join(root, path)));
        if (!sourceFiles.some(path => read(root, path).includes(flag))) errors.push(where + ': flag ' + flag + ' is not used in src/ or apphosting.yaml');
        if (status === 'implemented' && attributes['flag-production'] === 'off') errors.push(where + ': a capability whose flag is off in production is not implemented for readers; use in-development or experimental');
      }
    }
    if (kind === 'guide' && !markers.some(marker => marker.attributes.status === 'implemented')) {
      errors.push(page.source + ': a user guide needs at least one implemented capability marker');
    }
  }

  if (release) {
    if (!/^[0-9a-f]{40}$/.test(revision ?? '')) errors.push('release: --revision must be the full commit SHA being published');
    if (!build.files.has('Home.md')) errors.push('release: the Home page is not written yet (pending in docs/wiki/nav.yml)');
  }
  return { errors, warnings, build };
}

// ---------------------------------------------------------------------------------------------
// Compare with the live wiki (read-only)

/**
 * Whether a failed read means the wiki does not exist yet. Until its first page is saved, GitHub
 * answers "Repository not found" to a signed-in reader and asks an anonymous one to sign in. The
 * wiki of a public repository is readable without signing in once it exists, so for this public
 * repository a sign-in request means "not created yet". Anything else (DNS, network, server errors)
 * is a real failure.
 */
export const wikiIsAbsent = stderr =>
  /Repository not found|could not read Username|terminal prompts disabled|Authentication failed/i.test(stderr ?? '');

/**
 * Clones the wiki read-only into a temporary directory. Returns null only when the wiki has no pages
 * yet (absent, as above, or an empty repository). Any other failure throws, so a preview never
 * reports a wiki it could not read as empty.
 */
export function cloneLiveWiki(remote = WIKI_REMOTE) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const probe = spawnSync('git', ['ls-remote', remote], { encoding: 'utf8', env });
  if (probe.status !== 0) {
    if (wikiIsAbsent(probe.stderr)) return null;
    throw new Error('Could not read the live wiki: ' + ((probe.stderr || probe.error?.message || 'git ls-remote failed').trim().split('\n')[0]));
  }
  if (!probe.stdout.trim()) return null;
  const dir = mkdtempSync(join(tmpdir(), 'homehub-wiki-'));
  const result = spawnSync('git', ['clone', '--quiet', '--depth', '1', remote, dir], { encoding: 'utf8', env });
  if (result.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('Could not clone the live wiki: ' + ((result.stderr || 'git clone failed').trim().split('\n')[0]));
  }
  return dir;
}

/** Page-by-page comparison of a build with the live wiki. */
export function diffWiki(files, liveDir) {
  const live = new Map();
  if (liveDir) {
    for (const entry of readdirSync(liveDir).sort()) {
      if (entry.endsWith('.md') && statSync(join(liveDir, entry)).isFile()) live.set(entry, readFileSync(join(liveDir, entry), 'utf8').replace(/\r\n?/g, '\n'));
    }
  }
  const names = [...files.keys()];
  return {
    added: names.filter(name => !live.has(name)),
    changed: names.filter(name => live.has(name) && live.get(name) !== files.get(name)),
    unchanged: names.filter(name => live.get(name) === files.get(name)),
    notBuilt: [...live.keys()].filter(name => !files.has(name)),
    liveExists: Boolean(liveDir),
  };
}

// ---------------------------------------------------------------------------------------------
// CLI

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
}

function main(argv) {
  const [command, ...args] = argv;
  const revision = option(args, '--revision');
  if (command === 'build') {
    const out = resolve(option(args, '--out') ?? 'out/wiki');
    const { files, problems, pending } = buildWiki({ revision });
    if (problems.length) {
      problems.forEach(problem => console.error('- ' + problem));
      process.exitCode = 1;
      return;
    }
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    for (const [name, content] of files) writeFileSync(join(out, name), content);
    console.log('Built ' + files.size + ' wiki files in ' + out + (pending.length ? ' (pending, not built: ' + pending.join(', ') + ')' : ''));
  } else if (command === 'check') {
    const today = option(args, '--today') ?? new Date().toISOString().slice(0, 10);
    const { errors, warnings, build } = checkWiki({ release: args.includes('--release'), revision, today });
    warnings.forEach(warning => console.log('warning: ' + warning));
    if (errors.length) {
      console.error('Wiki check failed:');
      errors.forEach(error => console.error('- ' + error));
      process.exitCode = 1;
    } else {
      console.log('Wiki check passed: ' + build.files.size + ' files' + (build.pending.length ? ', ' + build.pending.length + ' pages pending' : '') + '.');
    }
  } else if (command === 'diff') {
    const built = resolve(option(args, '--built') ?? 'out/wiki');
    const files = new Map(readdirSync(built).sort().map(name => [name, readFileSync(join(built, name), 'utf8')]));
    const liveDir = option(args, '--live') ?? cloneLiveWiki();
    const result = diffWiki(files, liveDir);
    const lines = [
      '## Wiki preview (nothing was published)',
      '',
      result.liveExists ? 'Compared with the live wiki.' : 'The live wiki has no pages yet, so every page would be new.',
      '',
      '- New: ' + (result.added.join(', ') || 'none'),
      '- Changed: ' + (result.changed.join(', ') || 'none'),
      '- Unchanged: ' + result.unchanged.length,
      '- On the wiki but not built (the publisher never deletes these): ' + (result.notBuilt.join(', ') || 'none'),
      '',
    ];
    const summary = option(args, '--summary');
    if (summary) appendFileSync(summary, lines.join('\n') + '\n');
    console.log(lines.join('\n'));
  } else {
    console.error('usage: node scripts/wiki/wiki.mjs build|check|diff [options]');
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
