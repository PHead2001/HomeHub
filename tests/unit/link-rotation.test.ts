import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { linkRotationDue, parseDownloadUrl, pointAtCurrentTokens } from '../../functions/src/shared/link-rotation';

// Audit 3 HH-11: the pure parts of the download link rotation (functions/src/shared/link-rotation.ts).
const ORIGINS = ['https://firebasestorage.googleapis.com', 'http://127.0.0.1:9199'];
const url = (host: string, path: string, token: string) => `${host}/v0/b/b1/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
const PROD = 'https://firebasestorage.googleapis.com';

describe('link rotation helpers', () => {
  test('a run is due while more requests were made than the last run covered', () => {
    assert.equal(linkRotationDue(undefined), false);
    assert.equal(linkRotationDue({ requests: 1 }), true);
    assert.equal(linkRotationDue({ requests: 1, completedThrough: 1 }), false);
    assert.equal(linkRotationDue({ requests: 2, completedThrough: 1 }), true);
  });

  test('download URLs parse only on trusted origins (production, and the emulator when running against it)', () => {
    assert.deepEqual(parseDownloadUrl(url(PROD, 'households/h/pets/a b.jpg', 't1'), ORIGINS), { bucket: 'b1', path: 'households/h/pets/a b.jpg', token: 't1' });
    assert.deepEqual(parseDownloadUrl(url('http://127.0.0.1:9199', 'x/y.jpg', 't2'), ORIGINS), { bucket: 'b1', path: 'x/y.jpg', token: 't2' });
    assert.equal(parseDownloadUrl(url('http://127.0.0.1:9199', 'x/y.jpg', 't2'), [ORIGINS[0]]), null, 'emulator origin outside the emulator');
    assert.equal(parseDownloadUrl(url('https://attacker.example', 'households/h/pets/a.jpg', 't'), ORIGINS), null, 'a planted host');
    assert.equal(parseDownloadUrl('https://example.com/manual.pdf?token=abc', ORIGINS), null);
    assert.equal(parseDownloadUrl('not a url', ORIGINS), null);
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
    const { value, changed } = pointAtCurrentTokens(input, 'b1', current, ORIGINS) as { value: typeof input; changed: boolean };
    assert.equal(changed, true);
    assert.equal(value.photoUrl, url(PROD, 'households/h/pets/rex.jpg', 'new'));
    assert.equal(value.attachments[0].downloadUrl, url(PROD, 'households/h/pets/rex.jpg', 'new'));
    assert.equal(value.attachments[0].at, stamp);
    assert.equal(value.other, input.other, 'a file not rotated');
    assert.equal(value.elsewhere, input.elsewhere, 'another bucket');
    assert.equal(value.n, 3);
    // Already current: nothing to write.
    assert.equal(pointAtCurrentTokens(value, 'b1', current, ORIGINS).changed, false);
  });
});
