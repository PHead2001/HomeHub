import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createBackStack } from '../../src/lib/shell/back-stack';
import { formOpAfter } from '../../src/lib/devices/device-action-answers';

// Codex review of #376 (SH3-24, OD-5): forgetting the person voids a brief rewrite still on its
// way, Back closes the recipe dialog, and a missing ingredient's add is guarded against a double
// tap with one opId kept across retries.

const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const brief = () => read('src/components/devices/tablet-brief-ai.tsx');
const recipe = () => read('src/components/devices/tablet-recipe.tsx');

describe('the brief rewrite when the person is forgotten', () => {
  it('forgetting the person always voids the rewrite, loading included, not only once something is shown', () => {
    const text = brief();
    assert.match(text, /if \(faceGone\) reset\(\);/);
    assert.doesNotMatch(text, /faceGone && \(shown \|\| note\)/);
    // reset moves the revision on, and an answer is used only while its revision is current.
    assert.match(text, /const reset = \(\) => \{\n    revision\.current \+= 1;/);
    const answerAt = text.indexOf('onNarrative(result.narrative.summary)');
    const checkAt = text.indexOf('if (mine !== revision.current) return;');
    assert.ok(checkAt > 0 && checkAt < answerAt, 'the revision is checked before the AI wording is shown');
  });
});

describe('Back and the recipe dialog', () => {
  it('the dialog holds a Back entry while it is open, also while it steps aside for a prompt', () => {
    const text = recipe();
    assert.match(text, /import \{ useBackCloses \} from '@\/hooks\/use-back-closes';/);
    assert.match(text, /useBackCloses\(open, \(\) => onOpenChange\(false\)\);/);
    assert.doesNotMatch(text, /useBackCloses\(open && !prompting/);
  });

  it('with "Who\'s here?" opened above the recipe, Back cancels the question first, then closes the recipe', () => {
    let depth: number | null = null;
    const stack = createBackStack({ push: (next) => { depth = next; }, go: () => undefined, currentDepth: () => depth });
    const closed: string[] = [];
    stack.open(() => { closed.push('recipe'); });
    stack.open(() => { closed.push('who-is-here'); });
    stack.pop();
    assert.deepEqual(closed, ['who-is-here']);
    stack.pop();
    assert.deepEqual(closed, ['who-is-here', 'recipe']);
    assert.equal(stack.size(), 0);
  });
});

describe('adding a missing ingredient', () => {
  it('one pending add per ingredient, the button disabled meanwhile, one opId kept until the add is applied or saved', () => {
    const text = recipe();
    assert.match(text, /if \(adding\.current\.has\(key\)\) return;/);
    assert.match(text, /const opId = addOps\.current\.get\(key\) \?\? crypto\.randomUUID\(\);/);
    assert.match(text, /runAction\(\{ capability: 'shopping\.add', label: `Add \$\{name\}`, opId, intent:/);
    assert.match(text, /if \(formOpAfter\(outcome\) === 'renew'\) addOps\.current\.delete\(key\);/);
    assert.match(text, /disabled=\{added\.has\(item\.name\) \|\| pendingAdds\.has\(/);
    // An add that is undone, or a queued add dropped at sync, gives the ingredient its Add button back.
    assert.match(text, /onReverted: \(\) => setAdded\(\(current\) => \{\n\s+const next = new Set\(current\);\n\s+next\.delete\(name\);\n\s+return next;/);
    // The opId is renewed only once the add landed: an unanswered (uncertain) or refused add keeps it.
    assert.equal(formOpAfter({ ok: true }), 'renew');
    assert.equal(formOpAfter({ ok: false, queued: true }), 'renew');
    assert.equal(formOpAfter({ ok: false, uncertain: true }), 'keep');
    assert.equal(formOpAfter({ ok: false }), 'keep');
  });
});
