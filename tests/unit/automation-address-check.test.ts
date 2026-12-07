import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADDRESS_MESSAGES, checkHomeAssistantAddress, isLocalHost } from '../../src/lib/automation/address-check';

// AU3-3: the connect form explains the address as it is typed. Advice only: the server keeps
// its own https-only, public-only checks (tests/server/home-assistant.test.ts).
const problem = (raw: string) => {
  const check = checkHomeAssistantAddress(raw);
  return check.ok ? 'ok' : check.problem;
};

describe('AU3-3: the Home Assistant address as it is typed', () => {
  it('names a local address, with or without http or a port, before anything is sent', () => {
    for (const raw of [
      'http://192.168.1.10:8123', 'https://192.168.1.10:8123', '192.168.1.10:8123', '192.168.1.10',
      'http://10.0.0.5', 'https://172.20.1.1', 'https://127.0.0.1:8123', 'https://169.254.1.1',
      'https://100.64.0.1', 'http://homeassistant.local:8123', 'homeassistant.local:8123', 'https://ha.lan',
      'https://ha.home.arpa', 'https://localhost:8123', 'localhost:8123', 'https://homeassistant:8123',
      'https://[::1]:8123', 'https://[fd00::1]', 'https://[fe80::1]', 'https://[::ffff:192.168.0.2]',
    ]) assert.equal(problem(raw), 'local', raw);
    const check = checkHomeAssistantAddress('http://192.168.1.10:8123');
    assert.ok(!check.ok && /local address/.test(check.message) && /Nabu Casa/.test(check.message));
  });

  it('asks for https on a public http address, and for a scheme when none is typed', () => {
    assert.equal(problem('http://ha.example.com'), 'http');
    assert.equal(problem('ha.example.com'), 'format');
    assert.equal(problem('abc.ui.nabu.casa'), 'format');
    assert.equal(ADDRESS_MESSAGES.format, 'Enter the full address, starting with https://');
  });

  it('refuses other protocols, credentials, nonsense and an empty field', () => {
    assert.equal(problem('ftp://ha.example.com'), 'protocol');
    assert.equal(problem('https://user:pass@ha.example.com'), 'credentials');
    assert.equal(problem('https://'), 'format');
    assert.equal(problem('   '), 'empty');
  });

  it('a half-typed scheme is never called local', () => {
    for (const raw of ['h', 'ht', 'http', 'https', 'https:', 'https:/']) assert.notEqual(problem(raw), 'local', raw);
  });

  it('accepts a public https address and keeps only its origin', () => {
    assert.deepEqual(checkHomeAssistantAddress(' https://abc.ui.nabu.casa/lovelace/0 '), { ok: true, origin: 'https://abc.ui.nabu.casa' });
    assert.deepEqual(checkHomeAssistantAddress('https://ha.example.com:8443'), { ok: true, origin: 'https://ha.example.com:8443' });
    assert.equal(problem('https://8.8.8.8'), 'ok');
    assert.equal(problem('https://172.32.0.1'), 'ok');
  });

  it('isLocalHost', () => {
    assert.equal(isLocalHost('192.168.0.1'), true);
    assert.equal(isLocalHost('ha.example.com'), false);
    assert.equal(isLocalHost('[2606:4700::1111]'), false);
    assert.equal(isLocalHost(''), false);
  });
});
