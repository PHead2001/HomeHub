import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { parse } from 'yaml';
import { checkAction, checkRepository, checkWorkflow, checkWorkflowSet, workflowFiles } from '../../scripts/ci/check-workflow-policy.mjs';

// Audit 3 HH-08: actions pinned to reviewed commits, the deploy identity only on the production
// deploy job, and no pull-request code with production privileges. The policy itself is in
// scripts/ci/check-workflow-policy.mjs; this runs it on every pull request and proves each rule
// fails when broken.

const check = checkWorkflow as (path: string, text: string) => string[];
const SHA = 'd23441a48e516b6c34aea4fa41551a30e30af803';

const pr = (steps: string, extra = '') => `name: PR
on:
  pull_request:
    branches:
      - main
permissions:
  contents: read
${extra}jobs:
  build:
    runs-on: ubuntu-latest
    steps:
${steps}`;

const checkout = `      - uses: actions/checkout@${SHA} # v6.1.0
        with:
          persist-credentials: false
`;

const deploy = (on: string, job = '    environment: production\n    permissions:\n      contents: read\n      id-token: write\n', top = 'permissions:\n  contents: read\n') => `name: Deploy
${on}${top}jobs:
  deploy:
    runs-on: ubuntu-latest
${job}    steps:
${checkout}`;

const pushMain = 'on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n';

describe('workflow policy (HH-08)', () => {
  test('every workflow in the repository passes', () => {
    assert.ok(workflowFiles().length >= 2, 'expected the e2e and deploy workflows');
    assert.deepEqual(checkRepository(), []);
  });

  test('the deploy workflow keeps the token on one production job', () => {
    // A Windows checkout with core.autocrlf has CRLF line endings; GitHub and the policy read the
    // committed LF text, so compare that.
    const text = readFileSync('.github/workflows/deploy-firebase-config.yml', 'utf8').replace(/\r\n/g, '\n');
    assert.match(text, /^permissions:\n  contents: read\n\n/m);
    assert.equal(text.match(/id-token: write/g)?.length, 1);
    const deployJob = text.slice(text.indexOf('\n  deploy:'));
    assert.match(deployJob, /needs: test/);
    assert.match(deployJob, /environment: production/);
    assert.match(deployJob, /id-token: write/);
    assert.doesNotMatch(deployJob, /test:rules|setup-java|cache: npm/, 'tests and shared caches stay out of the job holding the deploy identity');
  });

  test('a pinned, approved action passes', () => {
    assert.deepEqual(check('ok.yml', pr(checkout)), []);
  });

  for (const [label, ref] of [
    ['a tag', 'actions/setup-node@v6'],
    ['a branch', 'actions/setup-node@main'],
    ['a short SHA', 'actions/setup-node@2499707'],
    ['a tag-pinned reusable workflow', 'actions/setup-node/.github/workflows/x.yml@v1'],
  ]) {
    test(`${label} fails`, () => {
      const problems = check('x.yml', pr(checkout + `      - uses: ${ref}\n`));
      assert.ok(problems.some(p => /not pinned to a full commit SHA/.test(p)), problems.join('\n'));
    });
  }

  test('an unapproved action repository fails even when pinned', () => {
    const problems = check('x.yml', pr(checkout + `      - uses: someone/thing@${SHA} # v1.0.0\n`));
    assert.ok(problems.some(p => /not an approved action repository/.test(p)), problems.join('\n'));
  });

  test('a pinned SHA needs its release as a comment', () => {
    const problems = check('x.yml', pr(checkout + `      - uses: actions/cache@${SHA}\n`));
    assert.ok(problems.some(p => /# vX\.Y\.Z/.test(p)), problems.join('\n'));
  });

  test('docker images need a digest; local actions are allowed', () => {
    assert.ok(check('x.yml', pr(checkout + '      - uses: docker://alpine:3\n')).some(p => /sha256/.test(p)));
    const digest = 'docker://alpine@sha256:' + 'a'.repeat(64);
    assert.deepEqual(check('x.yml', pr(checkout + `      - uses: ${digest}\n      - uses: ./.github/actions/local\n`)), []);
  });

  test('a uses line it cannot classify fails', () => {
    assert.ok(check('x.yml', pr(checkout + '      - uses: ${{ matrix.action }}\n')).some(p => /can't classify/.test(p)));
  });

  for (const trigger of ['pull_request_target', 'workflow_run']) {
    test(`the ${trigger} trigger fails`, () => {
      const text = pr(checkout).replace('  pull_request:\n', `  ${trigger}:\n`);
      assert.ok(check('x.yml', text).some(p => p.includes(trigger)));
    });
  }

  test('top-level permissions are required and write-all is refused', () => {
    assert.ok(check('x.yml', pr(checkout).replace('permissions:\n  contents: read\n', '')).some(p => /top-level permissions/.test(p)));
    assert.ok(check('x.yml', pr(checkout).replace('permissions:\n  contents: read\n', 'permissions: write-all\n')).some(p => /write-all/.test(p)));
  });

  test('a pull-request workflow grants no write permission and reads no secrets', () => {
    const write = pr(checkout).replace('  contents: read\n', '  contents: read\n  pull-requests: write\n');
    assert.ok(check('x.yml', write).some(p => /write permission in a pull-request workflow/.test(p)));
    const secret = pr(checkout + '      - run: echo "${{ secrets.DEPLOY_KEY }}"\n');
    assert.ok(check('x.yml', secret).some(p => /reads a secret/.test(p)));
  });

  test('the deploy shape passes', () => {
    assert.deepEqual(check('d.yml', deploy(pushMain)), []);
  });

  test('id-token at workflow level fails', () => {
    const problems = check('d.yml', deploy(pushMain, '    environment: production\n', 'permissions:\n  contents: read\n  id-token: write\n'));
    assert.ok(problems.some(p => /not the whole workflow/.test(p)), problems.join('\n'));
  });

  test('id-token without the production environment fails', () => {
    const problems = check('d.yml', deploy(pushMain, '    permissions:\n      contents: read\n      id-token: write\n'));
    assert.ok(problems.some(p => /without environment: production/.test(p)), problems.join('\n'));
  });

  test('id-token in a workflow a pull request triggers fails', () => {
    const problems = check('d.yml', deploy(pushMain + '  pull_request:\n'));
    assert.ok(problems.some(p => /also triggered by pull_request/.test(p)), problems.join('\n'));
  });

  test('id-token on a push to any branch but main fails', () => {
    const problems = check('d.yml', deploy('on:\n  push:\n    branches:\n      - "**"\n'));
    assert.ok(problems.some(p => /not limited to the main branch/.test(p)), problems.join('\n'));
    assert.ok(check('d.yml', deploy('on:\n  push:\n')).some(p => /not limited to the main branch/.test(p)));
  });

  test('inline permission maps are read, and an unreadable form fails', () => {
    const top = check('d.yml', deploy(pushMain, '    environment: production\n', 'permissions: { contents: read, id-token: write }\n'));
    assert.ok(top.some(p => /not the whole workflow/.test(p)), top.join('\n'));
    const job = check('d.yml', deploy('on:\n  push:\n    branches:\n      - untrusted\n', '    permissions: { id-token: write }\n'));
    assert.ok(job.some(p => /without environment: production/.test(p)), job.join('\n'));
    assert.ok(job.some(p => /not limited to the main branch/.test(p)), job.join('\n'));
    const pull = check('x.yml', pr(checkout).replace('permissions:\n  contents: read\n', 'permissions: { contents: write }\n'));
    assert.ok(pull.some(p => /write permission in a pull-request workflow/.test(p)), pull.join('\n'));
    const odd = check('x.yml', pr(checkout).replace('permissions:\n  contents: read\n', 'permissions: ${{ inputs.perms }}\n'));
    assert.ok(odd.some(p => /list each permission/.test(p)), odd.join('\n'));
  });

  test('an environment written as a map counts', () => {
    const named = deploy(pushMain, '    environment:\n      name: production\n    permissions:\n      contents: read\n      id-token: write\n');
    assert.deepEqual(check('d.yml', named), []);
    const inline = deploy(pushMain, '    environment: { name: staging }\n    permissions:\n      contents: read\n      id-token: write\n');
    assert.ok(check('d.yml', inline).some(p => /without environment: production/.test(p)));
  });

  test('a local action is checked for its steps, not as a workflow', () => {
    const action = (step: string) => `name: Local\nruns:\n  using: composite\n  steps:\n${step}`;
    assert.deepEqual(checkAction('a.yml', action('    - run: echo hi\n      shell: bash\n')), []);
    const unpinned = checkAction('a.yml', action('    - uses: actions/cache@v6\n'));
    assert.ok(unpinned.some(p => /not pinned to a full commit SHA/.test(p)), unpinned.join('\n'));
  });

  test('inline and quoted trigger names are read', () => {
    const inline = pr(checkout).replace('on:\n  pull_request:\n    branches:\n      - main\n', 'on: { pull_request_target: {} }\n');
    assert.ok(check('x.yml', inline).some(p => /pull_request_target trigger/.test(p)));
    const quoted = pr(checkout).replace('  pull_request:\n', '  "pull_request_target":\n');
    assert.ok(check('x.yml', quoted).some(p => /pull_request_target trigger/.test(p)));
    const quotedPr = pr(checkout + '      - run: echo "${{ secrets.KEY }}"\n').replace('  pull_request:\n', "  'pull_request':\n");
    assert.ok(check('x.yml', quotedPr).some(p => /reads a secret/.test(p)));
  });

  test('every way of reading a secret in a pull-request workflow fails', () => {
    for (const read of ["${{ secrets['DEPLOY_KEY'] }}", '${{ toJSON(secrets) }}', '${{ secrets.DEPLOY_KEY }}']) {
      const problems = check('x.yml', pr(checkout + `      - run: echo "${read}"\n`));
      assert.ok(problems.some(p => /reads a secret/.test(p)), read);
    }
    const inherit = pr('').replace('    runs-on: ubuntu-latest\n    steps:\n', `    uses: actions/checkout/.github/workflows/x.yml@${SHA} # v6.1.0\n    secrets: inherit\n`);
    assert.ok(check('x.yml', inherit).some(p => /passes secrets/.test(p)));
    const multiline = pr(checkout + '      - run: echo "$KEY"\n        env:\n          KEY: >-\n            ${{\n            secrets.KEY }}\n');
    assert.ok(check('x.yml', multiline).some(p => /reads a secret/.test(p)), 'an expression split across lines');
  });

  test('quoted and flow-style uses lines are still checked', () => {
    const quoted = check('x.yml', pr(`      - uses: "actions/checkout@${SHA}" # v6.1.0\n`));
    assert.ok(quoted.some(p => /persist-credentials: false/.test(p)), quoted.join('\n'));
    const flow = check('x.yml', pr(checkout + '      - { uses: actions/cache@v6 }\n'));
    assert.ok(flow.some(p => /not pinned to a full commit SHA/.test(p)), flow.join('\n'));
  });

  test('flow-style jobs and anchors are read like any other', () => {
    const flowJob = deploy(pushMain).replace(/  deploy:\n[\s\S]*$/, '  deploy: { runs-on: ubuntu-latest, permissions: { id-token: write }, steps: [] }\n');
    assert.ok(check('d.yml', flowJob).some(p => /without environment: production/.test(p)));
    const anchored = pr(checkout).replace('permissions:\n  contents: read\n', 'x-perms: &perms\n  contents: write\npermissions: *perms\n');
    assert.ok(check('x.yml', anchored).some(p => /write permission in a pull-request workflow/.test(p)));
  });

  test('push with tags alongside main is not limited to main', () => {
    const problems = check('d.yml', deploy('on:\n  push:\n    branches:\n      - main\n    tags:\n      - "*"\n'));
    assert.ok(problems.some(p => /not limited to the main branch/.test(p)), problems.join('\n'));
  });

  test('container and service images need a digest', () => {
    const digest = 'node@sha256:' + 'b'.repeat(64);
    const withImages = (container: string, service: string) =>
      pr(checkout).replace('    runs-on: ubuntu-latest\n', `    runs-on: ubuntu-latest\n    container: ${container}\n    services:\n      db:\n        image: ${service}\n`);
    assert.deepEqual(check('x.yml', withImages(digest, digest)), []);
    const problems = check('x.yml', withImages('node:24', 'postgres:17'));
    assert.equal(problems.filter(p => /needs an @sha256 digest/.test(p)).length, 2, problems.join('\n'));
    const dockerAction = checkAction('a.yml', 'name: D\nruns:\n  using: docker\n  image: Dockerfile\n');
    assert.ok(dockerAction.some(p => /needs an @sha256 digest/.test(p)));
  });

  test('local actions must live under .github/actions', () => {
    for (const local of ['./tools/my-action', './.github/actions/../../tools/my-action', './.github/actions/../x']) {
      const problems = check('x.yml', pr(checkout + `      - uses: ${local}\n`));
      assert.ok(problems.some(p => /outside \.github\/actions/.test(p)), local);
    }
    assert.deepEqual(check('x.yml', pr(checkout + '      - uses: ./.github/actions/setup\n')), []);
  });

  test('a file that is not valid YAML fails', () => {
    assert.ok(check('x.yml', 'on: [push\n').some(p => /can't parse YAML/.test(p)));
  });

  test('checkout must not persist the token', () => {
    const problems = check('x.yml', pr(`      - uses: actions/checkout@${SHA} # v6.1.0\n      - run: npm ci\n`));
    assert.ok(problems.some(p => /persist-credentials: false/.test(p)), problems.join('\n'));
  });

  test('phase 6: a second job with the deploy identity fails, in the same workflow or another', () => {
    const second = deploy(pushMain).replace('jobs:\n', `jobs:\n  release:\n    runs-on: ubuntu-latest\n    environment: production\n    permissions:\n      contents: read\n      id-token: write\n    steps:\n${checkout}`);
    const problems = check('d.yml', second);
    assert.ok(problems.some(p => /only the one deploy job/.test(p)), problems.join('\n'));
    // Each file alone passes; together they grant the identity twice.
    const one = { path: 'a.yml', text: deploy(pushMain) };
    const other = { path: 'b.yml', text: deploy(pushMain) };
    assert.deepEqual(check(one.path, one.text), []);
    assert.deepEqual(checkWorkflowSet([one]), []);
    const set = checkWorkflowSet([one, other]) as string[];
    assert.equal(set.length, 1);
    assert.match(set[0], /granted to 2 jobs \(a\.yml: deploy; b\.yml: deploy\)/);
  });
});

// Phase 6 TI-1 and TI-4: what the pull-request validation job must keep doing.
describe('pull-request validation job', () => {
  type Step = { name?: string; run?: string };
  const ci = parse(readFileSync('.github/workflows/e2e-smoke.yml', 'utf8')) as { jobs: Record<string, { steps?: Step[] }> };
  const job = Object.values(ci.jobs).find(j => j.steps?.some(s => s.run?.includes('npm run test:server')));
  const runs = (job?.steps ?? []).map(s => s.run ?? '');
  const firstRun = (pattern: RegExp) => runs.findIndex(run => run.split('\n').some(line => pattern.test(line.trim())));

  test('there is one job running the server suite', () => {
    assert.ok(job, 'a job runs npm run test:server');
  });

  test('TI-4: both lockfiles are audited at moderate or higher', () => {
    assert.ok(firstRun(/^npm audit --audit-level=moderate$/) >= 0, 'the app lockfile audit');
    assert.ok(firstRun(/^npm --prefix functions audit --audit-level=moderate$/) >= 0, 'the Cloud Functions lockfile audit');
  });

  test('TI-1: both installs run before any test suite', () => {
    const appInstall = firstRun(/^npm ci$/);
    const functionsInstall = firstRun(/^npm --prefix functions ci$/);
    assert.ok(appInstall >= 0 && functionsInstall >= 0);
    const firstTest = firstRun(/^npm run test:/);
    assert.ok(firstTest > Math.max(appInstall, functionsInstall), 'installs come before the first npm run test:');
    assert.ok(firstRun(/^npm run test:server$/) > functionsInstall);
  });
});
