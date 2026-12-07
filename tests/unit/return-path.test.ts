import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { safeReturnPath } from '../../src/lib/auth/return-path';

describe('safeReturnPath (SL3-2)', () => {
  it('keeps a plain path with its query and hash', () => {
    assert.equal(safeReturnPath('/pets/maple'), '/pets/maple');
    assert.equal(safeReturnPath('/pets/maple?tab=feeding#log'), '/pets/maple?tab=feeding#log');
    assert.equal(safeReturnPath('/maintenance?asset=abc%20def'), '/maintenance?asset=abc%20def');
    assert.equal(safeReturnPath('/'), '/');
  });

  it('normalises dot segments without leaving the site', () => {
    assert.equal(safeReturnPath('/pets/../chores'), '/chores');
    assert.equal(safeReturnPath('/a/./b'), '/a/b');
  });

  it('refuses another host', () => {
    for (const value of ['//evil.example', '///evil.example', '//evil.example/pets', '/\\evil.example', '\\/evil.example', '\\\\evil.example']) {
      assert.equal(safeReturnPath(value), null, value);
    }
  });

  it('refuses schemes and absolute addresses', () => {
    for (const value of ['https://evil.example/', 'http:evil.example', 'javascript:alert(1)', 'data:text/html,hi', 'mailto:a@b.test', 'pets/maple', '']) {
      assert.equal(safeReturnPath(value), null, value);
    }
  });

  it('refuses encoded slashes, backslashes and controls', () => {
    for (const value of ['/%2F%2Fevil.example', '/%2fevil.example', '%2F%2Fevil.example', '/%5Cevil.example', '/%5cevil.example', '/%252F%252Fevil.example', '/%09/evil.example', '/%0A/evil.example', '/%E0%A4%A']) {
      assert.equal(safeReturnPath(value), null, value);
    }
  });

  it('refuses embedded tabs, newlines and surrounding whitespace', () => {
    for (const value of ['/\t/evil.example', '/\n/evil.example', ' /pets', '\t/pets', '/pets ', '/pe ts', '/\x00x']) {
      assert.equal(safeReturnPath(value), null, JSON.stringify(value));
    }
  });

  it('refuses non-strings and very long input', () => {
    assert.equal(safeReturnPath(undefined), null);
    assert.equal(safeReturnPath(42), null);
    assert.equal(safeReturnPath(`/${'a'.repeat(3000)}`), null);
  });
});
