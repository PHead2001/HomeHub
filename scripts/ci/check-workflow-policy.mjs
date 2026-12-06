// Audit 3 HH-08: the GitHub Actions supply-chain policy. tests/unit/workflow-policy.test.ts runs
// it on every pull request; `node scripts/ci/check-workflow-policy.mjs` runs it by hand.
//
// - Every action is pinned to a full 40-character commit SHA from an approved repository, with
//   the release it was reviewed at as a comment (a tag or branch can be moved to new code after
//   review). Local ./ actions are allowed; docker:// images need an @sha256 digest.
// - No pull_request_target or workflow_run triggers: both run with the base repository's
//   privileges on behalf of a pull request.
// - Every workflow declares top-level permissions as a map, never read-all or write-all.
// - id-token: write (the OIDC token Google Cloud exchanges for the deploy identity) appears on
//   exactly one job in the repository (phase 6: a second one fails), with environment: production,
//   in a workflow triggered only by pushes to main or by manual dispatch.
// - A workflow a pull request triggers grants no write permission and reads no secrets.
// - actions/checkout sets persist-credentials: false, so no later step inherits the token.
// Local action definitions (.github/actions/*/action.yml) get the pin and checkout rules.
// Files are parsed with the yaml package, so quoting, flow style, anchors and multi-line values
// read the way GitHub reads them; a shape the policy doesn't recognise fails rather than passes.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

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
const PULL_REQUEST_TRIGGERS = ['pull_request', 'pull_request_review', 'pull_request_review_comment'];
const PRIVILEGED_TRIGGERS = ['push', 'workflow_dispatch'];
const SHA = /^[0-9a-f]{40}$/;
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const parseFile = (path, text, problems) => {
  try {
    const doc = parse(text, { merge: true, uniqueKeys: true });
    if (isMap(doc)) return doc;
    problems.push(`${path}: not a YAML mapping`);
  } catch (error) {
    problems.push(`${path}: can't parse YAML (${error.message.split('\n')[0]})`);
  }
  return null;
};

/** Every string in a parsed value, with the key path it was found at. */
const strings = (value, at = []) => {
  if (typeof value === 'string') return [{ at, value }];
  if (Array.isArray(value)) return value.flatMap((item, i) => strings(item, [...at, i]));
  if (isMap(value)) return Object.entries(value).flatMap(([key, item]) => [{ at, value: key }, ...strings(item, [...at, key])]);
  return [];
};

/** The steps of a workflow job or a composite action. */
const stepsOf = holder => (Array.isArray(holder?.steps) ? holder.steps : []);

const checkUses = (path, ref, problems, where) => {
  if (typeof ref !== 'string') {
    problems.push(`${path}: ${where} has a uses: value that isn't a string`);
    return;
  }
  if (ref.startsWith('./')) {
    // Local actions must live where this policy scans them.
    const resolved = posix.normalize(ref);
    if (!resolved.startsWith('.github/actions/') && !resolved.startsWith('.github/workflows/')) {
      problems.push(`${path}: ${where}: local action ${ref} is outside .github/actions, so the policy can't check it`);
    }
    return;
  }
  if (ref.startsWith('docker://')) {
    if (!/@sha256:[0-9a-f]{64}$/.test(ref)) problems.push(`${path}: ${where}: ${ref} is a container image without an @sha256 digest`);
    return;
  }
  const match = ref.match(/^([\w.-]+\/[\w.-]+)(\/[^@]*)?@(.+)$/);
  if (!match) {
    problems.push(`${path}: ${where}: can't classify \`uses: ${ref}\``);
    return;
  }
  const [, repo, , version] = match;
  if (!SHA.test(version)) problems.push(`${path}: ${where}: ${ref} is not pinned to a full commit SHA`);
  if (!APPROVED_ACTIONS.includes(repo)) problems.push(`${path}: ${where}: ${repo} is not an approved action repository`);
};

/** Every line that pins a commit must say which release was reviewed (`@<sha> # v6.1.0`). */
const checkPinComments = (path, text, problems) => {
  text.split(/\r?\n/).forEach((line, i) => {
    const pin = line.match(/@[0-9a-f]{40}\b/);
    if (pin && !/#\s*v?\d/.test(line.slice(pin.index))) {
      problems.push(`${path}:${i + 1}: add the release the SHA was reviewed at as a comment (# vX.Y.Z)`);
    }
  });
};

const checkSteps = (path, steps, problems, owner) => {
  steps.forEach((step, i) => {
    const where = `${owner} step ${i + 1}`;
    if (!isMap(step)) {
      problems.push(`${path}: ${where} isn't a mapping`);
      return;
    }
    if (!('uses' in step)) return;
    checkUses(path, step.uses, problems, where);
    if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
      const persist = isMap(step.with) ? step.with['persist-credentials'] : undefined;
      if (persist !== false && persist !== 'false') problems.push(`${path}: ${where}: actions/checkout needs with: persist-credentials: false`);
    }
  });
};

/** Triggers as a name -> configuration map, or null when the on: value has an unexpected shape. */
const triggersOf = doc => {
  const on = doc.on;
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on) && on.every(t => typeof t === 'string')) return Object.fromEntries(on.map(t => [t, null]));
  if (isMap(on)) return on;
  return null;
};

/** A permissions value: { grants } for a map, { problem } otherwise. */
const readPermissions = value => {
  if (value === undefined) return null;
  if (isMap(value)) {
    const grants = {};
    for (const [name, level] of Object.entries(value)) {
      if (!['read', 'write', 'none'].includes(level)) return { problem: `permission ${name}: ${level} isn't read, write or none` };
      grants[name] = level;
    }
    return { grants };
  }
  return { problem: `permissions: ${JSON.stringify(value)}; list each permission as name: level` };
};

const environmentName = value => (typeof value === 'string' ? value : isMap(value) && typeof value.name === 'string' ? value.name : null);

const DIGEST = /@sha256:[0-9a-f]{64}$/;

/** Container images (job containers, service containers, Docker actions) must be pinned by digest. */
const checkImage = (path, image, problems, where) => {
  const name = typeof image === 'string' ? image.replace(/^docker:\/\//, '') : null;
  if (!name || !DIGEST.test(name)) problems.push(`${path}: ${where}: container image ${JSON.stringify(image)} needs an @sha256 digest`);
};

/** Policy violations in a local action definition (.github/actions/<name>/action.yml). */
export function checkAction(path, text) {
  const problems = [];
  const doc = parseFile(path, text, problems);
  checkPinComments(path, text, problems);
  if (doc) {
    checkSteps(path, stepsOf(doc.runs), problems, 'action');
    if (isMap(doc.runs) && 'image' in doc.runs) checkImage(path, doc.runs.image, problems, 'Docker action');
  }
  return problems;
}

/** Policy violations in one workflow file (`path` is only used in messages). */
export function checkWorkflow(path, text) {
  const problems = [];
  const doc = parseFile(path, text, problems);
  if (!doc) return problems;
  checkPinComments(path, text, problems);

  const triggers = triggersOf(doc);
  if (!triggers || !Object.keys(triggers).length) {
    problems.push(`${path}: can't read the triggers (on:)`);
    return problems;
  }
  const names = Object.keys(triggers);
  for (const name of names) {
    if (FORBIDDEN_TRIGGERS.includes(name)) problems.push(`${path}: the ${name} trigger runs with base-repository privileges for pull requests`);
  }
  const prTriggered = names.some(name => PULL_REQUEST_TRIGGERS.includes(name));

  const top = readPermissions(doc.permissions);
  if (!top) problems.push(`${path}: declare top-level permissions (contents: read)`);
  else if (top.problem) problems.push(`${path}: the workflow uses ${top.problem}`);
  if (top?.grants?.['id-token']) problems.push(`${path}: id-token belongs on the deploy job, not the whole workflow`);

  if (!isMap(doc.jobs) || !Object.keys(doc.jobs).length) {
    problems.push(`${path}: no jobs`);
    return problems;
  }
  const allPerms = [['the workflow', top]];
  const oidcJobs = [];
  for (const [name, job] of Object.entries(doc.jobs)) {
    if (!isMap(job)) {
      problems.push(`${path}: job ${name} isn't a mapping`);
      continue;
    }
    const perms = readPermissions(job.permissions);
    if (perms?.problem) problems.push(`${path}: job ${name} uses ${perms.problem}`);
    allPerms.push([`job ${name}`, perms]);
    if ('uses' in job) checkUses(path, job.uses, problems, `job ${name}`);
    if ('container' in job) checkImage(path, isMap(job.container) ? job.container.image : job.container, problems, `job ${name} container`);
    if (isMap(job.services)) {
      for (const [service, config] of Object.entries(job.services)) checkImage(path, isMap(config) ? config.image : config, problems, `job ${name} service ${service}`);
    }
    checkSteps(path, stepsOf(job), problems, `job ${name}`);
    if (prTriggered && 'secrets' in job) problems.push(`${path}: job ${name} passes secrets in a pull-request workflow`);

    if (perms?.grants?.['id-token'] !== 'write') continue;
    oidcJobs.push(name);
    if (environmentName(job.environment) !== 'production') problems.push(`${path}: job ${name} has id-token: write without environment: production`);
    const extra = names.filter(t => !PRIVILEGED_TRIGGERS.includes(t));
    if (extra.length) problems.push(`${path}: job ${name} has id-token: write in a workflow also triggered by ${extra.join(', ')}`);
    if ('push' in triggers) {
      const push = triggers.push;
      const onlyMain = isMap(push) && Array.isArray(push.branches) && push.branches.length === 1 && push.branches[0] === 'main'
        && Object.keys(push).every(key => ['branches', 'paths', 'paths-ignore'].includes(key));
      if (!onlyMain) problems.push(`${path}: job ${name} has id-token: write but push is not limited to the main branch`);
    }
  }

  if (oidcJobs.length > 1) problems.push(`${path}: jobs ${oidcJobs.join(', ')} all have id-token: write; only the one deploy job may`);

  if (prTriggered) {
    for (const [who, perms] of allPerms) {
      if (perms?.grants && Object.values(perms.grants).includes('write')) problems.push(`${path}: ${who} grants write permission in a pull-request workflow`);
    }
    // Any secrets reference inside an expression: secrets.X, secrets['X'], toJSON(secrets), over any number of lines.
    for (const { at, value } of strings(doc)) {
      const expressions = value.match(/\$\{\{[\s\S]*?\}\}/g) ?? [];
      if (expressions.some(e => /\bsecrets\b/.test(e))) problems.push(`${path}: ${at.join('.') || 'a key'} reads a secret in a pull-request workflow`);
    }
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

/** The jobs granted id-token: write in one workflow, as `path: job` (unparseable files list none). */
export function oidcJobsOf(path, text) {
  const doc = parseFile(path, text, []);
  if (!doc || !isMap(doc.jobs)) return [];
  return Object.entries(doc.jobs)
    .filter(([, job]) => isMap(job) && readPermissions(job.permissions)?.grants?.['id-token'] === 'write')
    .map(([name]) => `${path}: ${name}`);
}

/** Policy violations across workflow files: the deploy identity is granted to one job in the repository. */
export function checkWorkflowSet(files) {
  const jobs = files.flatMap(({ path, text }) => oidcJobsOf(path, text));
  return jobs.length > 1 ? [`id-token: write is granted to ${jobs.length} jobs (${jobs.join('; ')}); only the one deploy job may have it`] : [];
}

/** Every policy violation in the repository's .github directory. */
export function checkRepository(root = '.') {
  const workflows = workflowFiles(root).map(path => ({ path, text: readFileSync(path, 'utf8') }));
  return [
    ...workflows.flatMap(({ path, text }) => checkWorkflow(path, text)),
    ...checkWorkflowSet(workflows),
    ...actionFiles(root).flatMap(file => checkAction(file, readFileSync(file, 'utf8'))),
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = checkRepository();
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log('Workflow policy: ok');
}
