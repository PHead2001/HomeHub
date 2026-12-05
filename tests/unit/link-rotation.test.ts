import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { currentTokenUrl, linkRotationDue, parseDownloadUrl } from '../../functions/src/shared/link-rotation';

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

  test('a stored URL gets the current token only for a rotated file in its own folder, on a trusted origin', () => {
    const current = new Map([['households/h/pets/rex.jpg', 'new']]);
    const pet = url(PROD, 'households/h/pets/rex.jpg', 'old');
    assert.equal(currentTokenUrl(pet, 'b1', current, 'households/h/pets/', ORIGINS), url(PROD, 'households/h/pets/rex.jpg', 'new'));
    assert.equal(currentTokenUrl(url(PROD, 'households/h/pets/rex.jpg', 'new'), 'b1', current, 'households/h/pets/', ORIGINS), null, 'already current');
    assert.equal(currentTokenUrl(pet, 'b1', current, 'households/h/barcode-library/', ORIGINS), null, 'a file outside the field\'s folder');
    assert.equal(currentTokenUrl(pet, 'b2', current, 'households/h/pets/', ORIGINS), null, 'another bucket');
    assert.equal(currentTokenUrl(url('https://attacker.example', 'households/h/pets/rex.jpg', 'old'), 'b1', current, 'households/h/pets/', ORIGINS), null, 'a planted host');
    assert.equal(currentTokenUrl(url(PROD, 'households/h/pets/other.jpg', 'old'), 'b1', current, 'households/h/pets/', ORIGINS), null, 'not rotated');
    assert.equal(currentTokenUrl(3, 'b1', current, 'households/h/pets/', ORIGINS), null);
  });
});
