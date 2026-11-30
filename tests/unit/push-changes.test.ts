import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { notifyPushRegistrationChange, onPushRegistrationChange } from '../../src/lib/push-changes';

describe('push registration changes', () => {
  it('tells every listener until it unsubscribes', () => {
    let a = 0;
    let b = 0;
    const stopA = onPushRegistrationChange(() => { a += 1; });
    const stopB = onPushRegistrationChange(() => { b += 1; });
    notifyPushRegistrationChange();
    assert.equal(a, 1);
    assert.equal(b, 1);
    stopA();
    notifyPushRegistrationChange();
    assert.equal(a, 1);
    assert.equal(b, 2);
    stopB();
  });

  it('keeps notifying after a listener throws', () => {
    const warn = mock.method(console, 'warn', () => {});
    let after = 0;
    const stopBad = onPushRegistrationChange(() => { throw new Error('boom'); });
    const stopAfter = onPushRegistrationChange(() => { after += 1; });
    notifyPushRegistrationChange();
    assert.equal(after, 1);
    assert.equal(warn.mock.callCount(), 1);
    stopBad();
    stopAfter();
    warn.mock.restore();
  });
});
