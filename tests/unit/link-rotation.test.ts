import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { linkRotationDue, parseDownloadUrl, pointAtCurrentTokens } from '../../functions/src/shared/link-rotation';

// Audit 3 HH-11: the pure parts of the download link rotation (functions/src/shared/link-rotation.ts).
const at = (ms: number) => ({ toMillis: () => ms });
const url = (host: string, path: string, token: string) => `${host}/v0/b/b1/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
const PROD = 'https://firebasestorage.googleapis.com';

describe('link rotation helpers', () => {
  test('a run is due only when requested after the last completed one', () => {
    assert.equal(linkRotationDue(undefined), false);
    assert.equal(linkRotationDue({ requestedAt: at(5) }), true);
    assert.equal(linkRotationDue({ requestedAt: at(5), completedFor: at(5) }), false);
    assert.equal(linkRotationDue({ requestedAt: at(6), completedFor: at(5) }), true);
  });

  test('download URLs parse on production and emulator hosts; anything else is not one', () => {
    assert.deepEqual(parseDownloadUrl(url(PROD, 'households/h/pets/a b.jpg', 't1')), { bucket: 'b1', path: 'households/h/pets/a b.jpg', token: 't1' });
    assert.deepEqual(parseDownloadUrl(url('http://127.0.0.1:9199', 'x/y.jpg', 't2')), { bucket: 'b1', path: 'x/y.jpg', token: 't2' });
    assert.equal(parseDownloadUrl('https://example.com/manual.pdf?token=abc'), null);
    assert.equal(parseDownloadUrl('not a url'), null);
  });

  test('stored URLs at any depth point at the current token; other values are untouched', () => {
    const current = new Map([['households/h/pets/rex.jpg', 'new']]);
    const stamp = new Date(0);
    const input = {
      photoUrl: url(PROD, 'households/h/pets/rex.jpg', 'old'),
      attachments: [{ downloadUrl: url(PROD, 'households/h/pets/rex.jpg', 'old'), at: stamp }],
      other: url(PROD, 'households/h/pets/other.jpg', 'old'),
      elsewhere: url(PROD.replace('googleapis', 'example'), 'households/h/pets/rex.jpg', 'old').replace('/b/b1/', '/b/b2/'),
      n: 3,
    };
    const { value, changed } = pointAtCurrentTokens(input, 'b1', current) as { value: typeof input; changed: boolean };
    assert.equal(changed, true);
    assert.equal(value.photoUrl, url(PROD, 'households/h/pets/rex.jpg', 'new'));
    assert.equal(value.attachments[0].downloadUrl, url(PROD, 'households/h/pets/rex.jpg', 'new'));
    assert.equal(value.attachments[0].at, stamp);
    assert.equal(value.other, input.other, 'a file not rotated');
    assert.equal(value.elsewhere, input.elsewhere, 'another bucket');
    assert.equal(value.n, 3);
    // Already current: nothing to write.
    assert.equal(pointAtCurrentTokens(value, 'b1', current).changed, false);
  });
});
