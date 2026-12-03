import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trustedHaBase } from '../../scripts/ops/ha-token-migration.mjs';

// Audit 3 HH-01 (code scanning on #279): --check-connection sends the bearer token only to an https
// address whose origin the operator listed.
test('the token goes only to an allowlisted https origin', () => {
  const allow = ['https://abc.ui.nabu.casa'];
  assert.equal(trustedHaBase('https://abc.ui.nabu.casa', allow)?.origin, 'https://abc.ui.nabu.casa');
  assert.equal(trustedHaBase('https://abc.ui.nabu.casa/lovelace', allow)?.origin, 'https://abc.ui.nabu.casa');
  for (const url of ['http://abc.ui.nabu.casa', 'https://evil.example', 'https://abc.ui.nabu.casa.evil.example', 'https://user:pw@abc.ui.nabu.casa', 'not a url', null, 42]) {
    assert.equal(trustedHaBase(url, allow), null, String(url));
  }
  assert.equal(trustedHaBase('https://abc.ui.nabu.casa', []), null, 'nothing is trusted by default');
});
