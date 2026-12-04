// Audit 3 HH-08: the GitHub Actions supply-chain policy. tests/unit/workflow-policy.test.ts runs
// it on every pull request; `node scripts/ci/check-workflow-policy.mjs` runs it by hand.
//
// - Every action is pinned to a full 40-character commit SHA from an approved repository (a tag
//   or branch can be moved to new code after review). Local ./ actions are allowed; docker://
//   images need an @sha256 digest. A `uses:` the scan can't classify fails.
// - No pull_request_target or workflow_run triggers: both run with the base repository's
//   privileges on behalf of a pull request.
// - Every workflow declares top-level permissions, and never write-all.
// - id-token: write (the OIDC token Google Cloud exchanges for the deploy identity) appears only
//   on a job with environment: production, in a workflow triggered only by push to main or by
//   manual dispatch.
// - A workflow a pull request triggers grants no write permission and reads no secrets.
// - actions/checkout sets persist-credentials: false, so no later step inherits the token.
// Local action definitions (.github/actions/*/action.yml) get the two step rules only.
// Permissions written in a form the scan can't read fail rather than pass.
// The scan is line based (no YAML dependency) and assumes GitHub's usual two-space layout.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Action repositories a workflow may use. Adding one is a reviewed change to this list. */
export const APPROVED_ACTIONS = [
  'actions/checkout',
  'actions/setup-node',
  'actions/setup-java',
  'actions/cache',
  'actions/upload-artifact',
  'google-github-actions/auth',
];

const FORBIDDEN_TRIGGERS = ['pull_request_target', 'workflow_run'];
const PRIVILEGED_TRIGGERS = ['push', 'workflow_dispatch'];
const SHA = /^[0-9a-f]{40}$/;

/** The action reference on a `uses:` line, without quotes. */
const actionRef = line => line.replace(/^\s*(-\s+)?uses:\s*/, '').trim().replace(/^['"]|['"]$/g, '');

const indentOf = line => line.length - line.trimStart().length;
const stripComment = line => line.replace(/(^|\s)#.*$/, '').trimEnd();

/** The block of lines under `key:` at `indent`, starting at `start`, ending at the next line at or above that indent. */
const blockAfter = (lines, index) => {
  const indent = indentOf(lines[index]);
  const body = [];
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (indentOf(line) <= indent) break;
    body.push(line);
  }
  return body;
};

const listValue = value => value.replace(/^\[|\]$/g, '').split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);

const parseTriggers = lines => {
  const index = lines.findIndex(l => /^(on|"on"|'on'):/.test(l));
  if (index < 0) return { triggers: [], pushBranches: null };
  const inline = lines[index].replace(/^[^:]+:\s*/, '').trim();
  if (inline.startsWith('{')) return { triggers: [], pushBranches: null, unreadable: true };
  if (inline) return { triggers: listValue(inline), pushBranches: null };
  const triggers = [];
  let pushBranches = null;
  let keyIndent = null;
  for (let absolute = index + 1; absolute < lines.length; absolute++) {
    const line = lines[absolute];
    if (!line.trim()) continue;
    if (indentOf(line) === 0) break;
    keyIndent ??= indentOf(line);
    if (indentOf(line) !== keyIndent) continue;
    const name = line.trim().replace(/:.*$/, '');
    triggers.push(name);
    if (name !== 'push') continue;
    const pushBody = blockAfter(lines, absolute);
    const branchLine = pushBody.findIndex(l => /^\s*branches:/.test(l));
    if (branchLine < 0) continue;
    const inlineBranches = pushBody[branchLine].replace(/^\s*branches:\s*/, '');
    pushBranches = inlineBranches
      ? listValue(inlineBranches)
      : blockAfter(pushBody, branchLine).map(l => l.trim().replace(/^-\s*/, '').replace(/^['"]|['"]$/g, ''));
  }
  return { triggers, pushBranches };
};

/** Permission lines (`name: level` or a scalar like write-all) for the `permissions:` key at line `index`. */
const unquote = value => value.trim().replace(/^['"]|['"]$/g, '');

/** `name: level` pairs from block lines or from an inline `{ name: level, ... }` map; null when a pair can't be read. */
const readGrants = pairs => {
  const grants = {};
  for (const pair of pairs) {
    const match = pair.trim().match(/^['"]?([\w-]+)['"]?\s*:\s*(\S+)$/);
    if (!match) return null;
    grants[match[1]] = unquote(match[2]);
  }
  return grants;
};

/** The `permissions:` key at line `index`: a scalar (read-all, write-all), an inline map or a block map. */
const permissionsAt = (lines, index) => {
  const inline = lines[index].replace(/^\s*permissions:\s*/, '').trim();
  if (inline.startsWith('{')) {
    const inner = inline.replace(/^\{|\}$/g, '').trim();
    const grants = readGrants(inner ? inner.split(',') : []);
    return grants ? { scalar: null, grants } : { scalar: inline, grants: {}, unreadable: true };
  }
  if (inline) return { scalar: unquote(inline), grants: {}, unreadable: !/^(read-all|write-all)$/.test(unquote(inline)) };
  const grants = readGrants(blockAfter(lines, index));
  return grants ? { scalar: null, grants } : { scalar: null, grants: {}, unreadable: true };
};

const parseJobs = lines => {
  const index = lines.findIndex(l => /^jobs:/.test(l));
  if (index < 0) return [];
  const jobs = [];
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (indentOf(line) === 0) break;
    if (indentOf(line) === 2 && /^\s*[\w-]+:\s*$/.test(line)) jobs.push({ name: line.trim().slice(0, -1), start: i, end: lines.length });
  }
  jobs.forEach((job, n) => {
    if (jobs[n + 1]) job.end = jobs[n + 1].start;
  });
  return jobs.map(job => {
    const own = lines.slice(job.start, job.end);
    const permIndex = own.findIndex(l => indentOf(l) === 4 && /^\s*permissions:/.test(l));
    const envIndex = own.findIndex(l => indentOf(l) === 4 && /^\s*environment:/.test(l));
    let environment = null;
    if (envIndex >= 0) {
      const inline = own[envIndex].replace(/^\s*environment:\s*/, '').trim();
      const nameLine = inline ? null : blockAfter(own, envIndex).find(l => /^\s*name:/.test(l));
      const inlineName = inline.startsWith('{') ? (inline.match(/name\s*:\s*([^,}]+)/) ?? [])[1] : null;
      environment = unquote(inline.startsWith('{') ? inlineName ?? '' : inline || (nameLine ?? '').replace(/^\s*name:\s*/, ''));
    }
    return { name: job.name, permissions: permIndex >= 0 ? permissionsAt(own, permIndex) : null, environment };
  });
};

const grantsWrite = perms => perms && (/write/.test(perms.scalar ?? '') || Object.values(perms.grants).includes('write'));

/** Pinned, approved actions and checkouts that don't persist credentials: the rules for any file with steps. */
const checkSteps = (path, raw, lines) => {
  const problems = [];
  raw.forEach((rawLine, i) => {
    const line = lines[i];
    const where = `${path}:${i + 1}`;
    if (!/^\s*(-\s+)?uses:/.test(line)) {
      // A flow-style step ({ uses: ... }) or a quoted key: not a form the scan reads, so it fails.
      if (/["'{\s]uses["']?\s*:/.test(line)) problems.push(`${where}: can't classify this uses: line; write it as - uses: owner/repo@<sha>`);
      return;
    }
    const ref = actionRef(line);
    if (ref.startsWith('./')) return;
    if (ref.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) problems.push(`${where}: ${ref} is a container image without an @sha256 digest`);
      return;
    }
    const match = ref.match(/^([\w.-]+\/[\w.-]+)(\/[^@]*)?@(.+)$/);
    if (!match) {
      problems.push(`${where}: can't classify \`uses: ${ref}\``);
      return;
    }
    const [, repo, , version] = match;
    if (!SHA.test(version)) problems.push(`${where}: ${ref} is not pinned to a full commit SHA`);
    if (!APPROVED_ACTIONS.includes(repo)) problems.push(`${where}: ${repo} is not an approved action repository`);
    if (SHA.test(version) && !/#\s*v?\d/.test(rawLine)) problems.push(`${where}: add the release the SHA was reviewed at as a comment (# vX.Y.Z)`);
  });

  // Checkout never leaves the token in .git/config.
  lines.forEach((line, i) => {
    if (!/^\s*(-\s+)?uses:/.test(line) || !actionRef(line).startsWith('actions/checkout@')) return;
    const stepIndent = indentOf(line.replace(/-\s+/, ' '));
    let persisted = true;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next.trim()) continue;
      if (/^\s*-\s/.test(next) || indentOf(next) < stepIndent) break;
      if (/^\s*persist-credentials:\s*false\s*$/.test(next)) persisted = false;
    }
    if (persisted) problems.push(`${path}:${i + 1}: actions/checkout needs with: persist-credentials: false`);
  });
  return problems;
};

const splitLines = text => {
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  return { raw, lines: raw.map(stripComment) };
};

/** Policy violations in a local action definition (.github/actions/<name>/action.yml): its steps only. */
export function checkAction(path, text) {
  const { raw, lines } = splitLines(text);
  return checkSteps(path, raw, lines);
}

/** Policy violations in one workflow file (`path` is only used in messages). */
export function checkWorkflow(path, text) {
  const { raw, lines } = splitLines(text);
  const problems = checkSteps(path, raw, lines);

  // Triggers.
  const { triggers, pushBranches, unreadable } = parseTriggers(lines);
  if (unreadable) problems.push(`${path}: can't read an inline on: map; list the triggers as a block`);
  else if (!triggers.length) problems.push(`${path}: no triggers found`);
  for (const trigger of triggers) {
    if (FORBIDDEN_TRIGGERS.includes(trigger)) problems.push(`${path}: the ${trigger} trigger runs with base-repository privileges for pull requests`);
  }
  const prTriggered = triggers.includes('pull_request');

  // Permissions.
  const topIndex = lines.findIndex(l => /^permissions:/.test(l));
  const top = topIndex >= 0 ? permissionsAt(lines, topIndex) : null;
  if (!top) problems.push(`${path}: declare top-level permissions (contents: read)`);
  const jobs = parseJobs(lines);
  const allPerms = [['the workflow', top], ...jobs.map(j => [`job ${j.name}`, j.permissions])];
  for (const [who, perms] of allPerms) {
    if (perms?.unreadable) problems.push(`${path}: can't read the permissions of ${who}; list each permission as name: level`);
    else if (perms?.scalar) problems.push(`${path}: ${who} uses permissions: ${perms.scalar}; list each permission`);
  }
  if (top?.grants['id-token']) problems.push(`${path}: id-token belongs on the deploy job, not the whole workflow`);
  for (const job of jobs) {
    if (job.permissions?.grants['id-token'] !== 'write') continue;
    if (job.environment !== 'production') problems.push(`${path}: job ${job.name} has id-token: write without environment: production`);
    const extra = triggers.filter(t => !PRIVILEGED_TRIGGERS.includes(t));
    if (extra.length) problems.push(`${path}: job ${job.name} has id-token: write in a workflow also triggered by ${extra.join(', ')}`);
    if (triggers.includes('push') && (!pushBranches || pushBranches.length !== 1 || pushBranches[0] !== 'main')) {
      problems.push(`${path}: job ${job.name} has id-token: write but push is not limited to main`);
    }
  }
  // Catch-all for layouts the job parser doesn't read (flow-style jobs, unusual indentation): every
  // id-token: write line must belong to a job the checks above have already passed or failed.
  const tokenLines = lines.filter(l => /\bid-token['"]?\s*:\s*['"]?write\b/.test(l)).length;
  const tokenGrants = allPerms.filter(([, perms]) => perms?.grants['id-token'] === 'write').length;
  if (tokenLines > tokenGrants) problems.push(`${path}: id-token: write appears where the scan can't tie it to a job; use the standard layout`);

  if (prTriggered) {
    for (const [who, perms] of allPerms) {
      if (grantsWrite(perms)) problems.push(`${path}: ${who} grants write permission in a pull-request workflow`);
    }
    lines.forEach((line, i) => {
      if (/^\s*['"]?[\w-]+['"]?\s*:\s*['"]?write(-all)?['"]?\s*$/.test(line) || /[{,]\s*[\w-]+\s*:\s*write\b/.test(line)) {
        problems.push(`${path}:${i + 1}: a write grant in a pull-request workflow`);
      }
    });
    lines.forEach((line, i) => {
      // secrets.X, secrets['X'], toJSON(secrets) inside an expression, and secrets: inherit for a called workflow.
      if (/\$\{\{[^}]*\bsecrets\b/.test(line) || /^\s*secrets:\s*inherit\b/.test(line)) {
        problems.push(`${path}:${i + 1}: a pull-request workflow reads a secret`);
      }
    });
  }

  return problems;
}

const yamlFiles = dir => {
  const files = [];
  const walk = current => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ya?ml$/.test(entry.name)) files.push(full.replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return files;
};

/** Every workflow under .github/workflows. */
export const workflowFiles = (root = '.') => yamlFiles(join(root, '.github', 'workflows'));

/** Every local action definition under .github/actions. */
export const actionFiles = (root = '.') => yamlFiles(join(root, '.github', 'actions'));

/** Every policy violation in the repository's .github directory. */
export function checkRepository(root = '.') {
  return [
    ...workflowFiles(root).flatMap(file => checkWorkflow(file, readFileSync(file, 'utf8'))),
    ...actionFiles(root).flatMap(file => checkAction(file, readFileSync(file, 'utf8'))),
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = checkRepository();
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log('Workflow policy: ok');
}
