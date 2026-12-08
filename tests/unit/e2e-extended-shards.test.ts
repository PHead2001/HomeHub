import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { extendedShard, parseShard, specSets } from '../../scripts/e2e/spec-sets.mjs';

// The extended E2E suite runs as Playwright --shard jobs ("Extended E2E (shard i/N)" in
// .github/workflows/e2e-smoke.yml), gated by one "Extended E2E (specs outside the smoke list)"
// check. Each shard runs whole spec files dealt round-robin (`extendedShard`). This proves the
// shards together hold every extended spec exactly once for the shard count in the workflow's
// matrix, and lists what each shard would run (`playwright test --list`, no emulators or browser
// needed) to prove they run every extended test exactly once.

type Job = { name?: string; needs?: string | string[]; if?: string; strategy?: { matrix?: { shard?: number[] } }; env?: Record<string, string>; steps?: Array<{ run?: string; with?: Record<string, string> }> };
const workflow = parse(readFileSync('.github/workflows/e2e-smoke.yml', 'utf8')) as { jobs: Record<string, Job> };

/** The fake emulator values Playwright's config insists on (the CI jobs load the same file). */
const emulatorEnv = Object.fromEntries(readFileSync('.env.e2e.example', 'utf8').split(/\r?\n/)
  .filter((line) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line))
  .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

/** One line per test a run would execute ("[project] › file:line:col › title"), the setup project left out. */
const listTests = (specs: readonly string[]): string[] => {
  const output = execFileSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--list', ...specs], {
    env: { ...process.env, ...emulatorEnv, CI: '' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180_000,
  });
  return output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('[') && !line.startsWith('[setup]'));
};

const groupOf = (line: string) => {
  const match = /^\[([^\]]+)\] › ([^:]+):\d+:\d+ › /.exec(line);
  assert.ok(match, `unexpected --list line: ${line}`);
  return `${match[1]} ${match[2]}`;
};

const counts = (lines: readonly string[]) => lines.reduce((map, line) => map.set(line, (map.get(line) ?? 0) + 1), new Map<string, number>());

describe('extended E2E shards (.github/workflows/e2e-smoke.yml)', () => {
  const shardJob = Object.entries(workflow.jobs).find(([, job]) => job.steps?.some((step) => step.run?.trim() === 'npm run test:e2e:extended:ci'));
  const shards = shardJob?.[1].strategy?.matrix?.shard ?? [];

  it('runs the extended suite as a matrix of shards, each with E2E_SHARD and its own failure artifact', () => {
    assert.ok(shardJob, 'a job runs npm run test:e2e:extended:ci');
    const [, job] = shardJob;
    assert.ok(shards.length >= 2, 'at least two shards');
    assert.deepEqual(shards, shards.map((_, index) => index + 1), 'shards numbered 1..N');
    assert.equal(job.env?.E2E_SHARD, '${{ matrix.shard }}/${{ strategy.job-total }}');
    const upload = job.steps?.find((step) => step.with?.name?.startsWith('e2e-extended-failure-'));
    assert.match(upload?.with?.name ?? '', /shard-\$\{\{ matrix\.shard \}\}/, 'one artifact name per shard');
  });

  it('keeps the "Extended E2E (specs outside the smoke list)" check, failing unless every shard passed', () => {
    const gate = Object.values(workflow.jobs).find((job) => job.name === 'Extended E2E (specs outside the smoke list)');
    assert.ok(gate, 'the stable check name still exists');
    assert.ok(shardJob);
    assert.deepEqual([gate.needs].flat(), [shardJob[0]]);
    assert.equal(gate.if, 'always()', 'a failed or cancelled shard gives a failing check, not a skipped one');
    const script = gate.steps?.map((step) => step.run ?? '').join('\n') ?? '';
    assert.match(script, new RegExp(`needs\\.${shardJob[0]}\\.result|EXTENDED_RESULT`));
    assert.match(script, /!= "success"/);
    assert.match(script, /exit 1/);
  });

  it('deals every extended spec file to exactly one shard, round-robin in name order', () => {
    const { extended } = specSets();
    const total = shards.length;
    const dealt = shards.map((current) => extendedShard(extended, { current, total }));
    assert.deepEqual(dealt.flat().sort(), [...extended].sort(), 'every spec once, none extra');
    assert.equal(new Set(dealt.flat()).size, extended.length);
    for (const [index, specs] of dealt.entries()) assert.ok(specs.length > 0, `shard ${index + 1} runs something`);
    // Neighbouring files go to different shards: the wall tablet's devices-* specs are spread out.
    const devices = extended.filter((path) => /\/devices-[^/]+\.spec\.ts$/.test(path));
    if (devices.length >= total) {
      for (const specs of dealt) assert.ok(specs.some((path) => devices.includes(path)), 'each shard takes some devices-* specs');
    }
    assert.deepEqual(extendedShard(['a', 'b', 'c', 'd', 'e'], { current: 1, total: 3 }), ['a', 'd']);
    assert.deepEqual(extendedShard(['a', 'b', 'c', 'd', 'e'], { current: 3, total: 3 }), ['c']);
    assert.deepEqual(extendedShard(['a'], { current: 2, total: 2 }), []);
  });

  it('parses E2E_SHARD for the runner (unset is no shard; malformed fails)', () => {
    assert.equal(parseShard(undefined), null);
    assert.equal(parseShard(' '), null);
    assert.deepEqual(parseShard('2/3'), { current: 2, total: 3 });
    for (const bad of ['0/3', '4/3', '3', 'a/b']) assert.throws(() => parseShard(bad), /E2E_SHARD must look like/, bad);
  });

  it('the shards together run every extended test exactly once (playwright --list)', { timeout: 600_000 }, () => {
    const { extended } = specSets();
    const all = listTests(extended);
    assert.ok(all.length > 0, 'the extended set has tests');
    const perShard = shards.map((current) => listTests(extendedShard(extended, { current, total: shards.length })));
    // The same multiset of tests: nothing dropped, nothing run twice.
    assert.deepEqual(counts(perShard.flat()), counts(all));
    // Each (project, spec file) pair runs in one shard.
    const owner = new Map<string, number>();
    perShard.forEach((lines, index) => {
      for (const group of new Set(lines.map(groupOf))) {
        assert.ok(!owner.has(group), `${group} is in shards ${owner.get(group)! + 1} and ${index + 1}`);
        owner.set(group, index);
      }
    });
  });
});
