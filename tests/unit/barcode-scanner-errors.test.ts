import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { newScannerErrorSession, reportScannerError, scannerErrorCopy, scannerErrorKind, type ScannerErrorKind } from '../../src/lib/barcode/scanner-errors';

const named = (name: string) => Object.assign(new Error(name), { name });
const KINDS: ScannerErrorKind[] = ['permission', 'no-camera', 'camera-busy', 'not-supported', 'start-failed'];

describe('barcode scanner errors (BL3-2)', () => {
  test('kinds from the camera error names: unsupported, missing, denied, in use and a start-up failure are told apart', () => {
    assert.equal(scannerErrorKind(named('NotAllowedError')), 'permission');
    assert.equal(scannerErrorKind(named('SecurityError')), 'permission');
    assert.equal(scannerErrorKind(named('NotFoundError')), 'no-camera');
    assert.equal(scannerErrorKind(named('OverconstrainedError')), 'no-camera');
    assert.equal(scannerErrorKind(named('NotReadableError')), 'camera-busy');
    assert.equal(scannerErrorKind(named('NotSupportedError')), 'not-supported');
    assert.equal(scannerErrorKind(named('AbortError')), 'start-failed');
    assert.equal(scannerErrorKind(new Error('odd')), 'start-failed');
    assert.equal(scannerErrorKind('odd'), 'start-failed');
    assert.equal(scannerErrorKind(null), 'start-failed');
  });

  test('the same error repeated is logged only the first time', () => {
    let session = newScannerErrorSession();
    const firsts: boolean[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const report = reportScannerError(session, 'not-supported');
      firsts.push(report.first);
      session = report.session;
    }
    assert.deepEqual(firsts, [true, false, false, false, false]);
  });

  test('a different kind is logged once more, and repeats of either are not', () => {
    let session = newScannerErrorSession();
    const sequence: ScannerErrorKind[] = ['camera-busy', 'camera-busy', 'permission', 'camera-busy', 'permission'];
    const firsts = sequence.map((kind) => {
      const report = reportScannerError(session, kind);
      session = report.session;
      return report.first;
    });
    assert.deepEqual(firsts, [true, false, true, false, false]);
  });

  test('a new session (the scanner opened again) logs again; sessions are not shared', () => {
    const first = reportScannerError(newScannerErrorSession(), 'start-failed').session;
    assert.equal(reportScannerError(first, 'start-failed').first, false);
    assert.equal(reportScannerError(newScannerErrorSession(), 'start-failed').first, true);
    const empty = newScannerErrorSession();
    reportScannerError(empty, 'start-failed');
    assert.equal(empty.logged.size, 0);
  });

  test('every kind has a plain title and description that offers the number field', () => {
    for (const kind of KINDS) {
      for (const desktop of [false, true]) {
        const copy = scannerErrorCopy(kind, { desktop });
        assert.ok(copy.title && copy.description, kind);
        assert.match(copy.description, /type the barcode number instead/i, kind);
        assert.doesNotMatch(copy.title, /error/i, `${kind}: a missing camera is not an app error`);
      }
    }
  });

  test('Retry only where a second try can help; a desktop without a camera is pointed to a phone or the kitchen tablet', () => {
    assert.deepEqual(KINDS.filter((kind) => scannerErrorCopy(kind).retry), ['permission', 'camera-busy', 'start-failed']);
    assert.match(scannerErrorCopy('not-supported', { desktop: true }).description, /Use a phone or the kitchen tablet to scan/);
    assert.match(scannerErrorCopy('no-camera', { desktop: true }).description, /Use a phone or the kitchen tablet to scan/);
    assert.doesNotMatch(scannerErrorCopy('no-camera').description, /kitchen tablet/);
  });

  test('the scanner shows a camera problem once, inline: no toast and no console error', () => {
    const source = readFileSync(join(__dirname, '..', '..', 'src', 'components', 'barcode-scanner.tsx'), 'utf8');
    assert.doesNotMatch(source, /useToast|toast\(/);
    assert.doesNotMatch(source, /console\.error/);
    assert.match(source, /console\.warn/);
  });
});
