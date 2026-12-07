import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { forgetStationList, stationDestinationGone, readStationList, readStationMode, rememberStationList, rememberStationMode, restockLine, stationChangeConfirmed, STATION_MEMORY_KEY, stationModeFrom, stationProduct, usedUpLine } from '../../src/lib/barcode/station';

describe('kitchen scan station (BL-20, BL-21)', () => {
  test('the mode comes from the address; Used up by default', () => {
    assert.equal(stationModeFrom(''), 'used');
    assert.equal(stationModeFrom('?mode=restock'), 'restock');
    assert.equal(stationModeFrom('?mode=list'), 'list');
    assert.equal(stationModeFrom('?mode=delete'), 'used');
  });

  test('a found product uses the library name and ID; Open Food Facts uses the normalised code', () => {
    assert.deepEqual(stationProduct({ source: 'household', productName: 'Beans', libraryItem: { id: '012345678905', name: 'My beans' } }, '012345678905'), {
      kind: 'product', product: { barcode: '012345678905', name: 'My beans', libraryId: '012345678905' },
    });
    assert.deepEqual(stationProduct({ source: 'open_food_facts', productName: 'Oat drink', libraryItem: null }, '012345678905'), {
      kind: 'product', product: { barcode: '0012345678905', name: 'Oat drink', libraryId: null },
    });
  });

  test('a miss or an outage is a miss, never a product', () => {
    assert.deepEqual(stationProduct({ source: 'none', productName: null, libraryItem: null }, '000000000404'), { kind: 'miss', miss: { kind: 'not-found' } });
    const outage = stationProduct({ source: 'unavailable', unavailableReason: 'timeout', productName: null, libraryItem: null }, '000000000408');
    assert.equal(outage.kind === 'miss' && outage.miss.kind, 'unavailable');
  });

  test('lines say what happened, and the last package says so', () => {
    assert.equal(usedUpLine({ kind: 'used', name: 'Beans', remaining: 2, askAddToList: false }, 'Beans'), 'Used one Beans. 2 left.');
    assert.equal(usedUpLine({ kind: 'used', name: 'Beans', remaining: 0, askAddToList: true }, 'Beans'), 'Used the last Beans.');
    assert.equal(usedUpLine({ kind: 'not-stocked' }, 'Beans'), 'Beans is not in the pantry.');
    assert.equal(usedUpLine({ kind: 'nothing-left', name: 'Beans' }, 'Beans'), 'There is nothing left of Beans to use.');
    assert.equal(restockLine('Beans', true), 'One more Beans in the pantry.');
    assert.equal(restockLine('Beans', false), 'Beans is in the pantry (1).');
  });
});

describe('what the scan station remembers (BL3-1)', () => {
  const memory = () => {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), data };
  };

  test('the address wins, then the action last chosen here, then Used up', () => {
    assert.equal(stationModeFrom('?mode=restock', 'list'), 'restock');
    assert.equal(stationModeFrom('', 'list'), 'list');
    assert.equal(stationModeFrom('', 'delete'), 'used');
    const storage = memory();
    assert.equal(readStationMode(storage), null);
    rememberStationMode(storage, 'list');
    assert.equal(readStationMode(storage), 'list');
  });

  test('the chosen list is kept per household', () => {
    const storage = memory();
    rememberStationList(storage, 'house-a', 'weekly');
    rememberStationList(storage, 'house-b', 'costco');
    assert.equal(readStationList(storage, 'house-a'), 'weekly');
    assert.equal(readStationList(storage, 'house-b'), 'costco');
    assert.equal(readStationList(storage, 'house-c'), null);
    assert.deepEqual(JSON.parse(storage.data.get(STATION_MEMORY_KEY)!), { 'house-a': { listId: 'weekly' }, 'house-b': { listId: 'costco' } });
  });

  test('a destination deleted elsewhere is resolved again and forgotten; a valid choice is kept', () => {
    // Only a server-confirmed list set is proof; the cache or no answer never is.
    assert.equal(stationDestinationGone('weekly', ['costco']), true);
    assert.equal(stationDestinationGone('weekly', ['weekly', 'costco']), false);
    assert.equal(stationDestinationGone('weekly', null), false);
    assert.equal(stationDestinationGone(null, []), false);
    const storage = memory();
    rememberStationList(storage, 'house-a', 'weekly');
    rememberStationList(storage, 'house-b', 'weekly');
    forgetStationList(storage, 'house-a', 'costco');
    assert.equal(readStationList(storage, 'house-a'), 'weekly', 'another list is not forgotten');
    forgetStationList(storage, 'house-a', 'weekly');
    assert.equal(readStationList(storage, 'house-a'), null);
    assert.equal(readStationList(storage, 'house-b'), 'weekly', 'other households keep theirs');
  });

  test('the station follows the live lists and never writes to a destination known to be gone', () => {
    const source = readFileSync('src/components/barcode/kitchen-scan-station.tsx', 'utf8').replace(/\r\n/g, '\n');
    assert.match(source, /useLiveShoppingLists\(/);
    assert.match(source, /stationDestinationGone\(destination\?\.list\?\.id, confirmedIds\)/);
    assert.match(source, /const destinationList = goneId \? null :/);
    assert.match(source, /forgetStationList\(browserStorage\(\), householdId, goneId\)/);
  });

  test('blocked or corrupt storage reads as nothing and never throws', () => {
    const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    assert.equal(readStationList(throwing, 'house-a'), null);
    assert.equal(readStationMode(throwing), null);
    assert.doesNotThrow(() => rememberStationList(throwing, 'house-a', 'weekly'));
    assert.doesNotThrow(() => rememberStationMode(throwing, 'used'));
    assert.doesNotThrow(() => forgetStationList(throwing, 'house-a', 'weekly'));
    const storage = memory();
    storage.data.set(STATION_MEMORY_KEY, '{not json');
    assert.equal(readStationList(storage, 'house-a'), null);
    assert.equal(readStationList(null, 'house-a'), null);
  });
});

describe('the station sounds only after a change succeeds (BL3-1)', () => {
  test('a personal write the server saved, or a tablet action the server applied', () => {
    assert.equal(stationChangeConfirmed('saved'), true);
    for (const state of ['queued', 'stored-locally', 'pending']) assert.equal(stationChangeConfirmed(state), false);
    assert.equal(stationChangeConfirmed({ ok: true }), true);
    assert.equal(stationChangeConfirmed({ ok: true, queued: true }), false);
    assert.equal(stationChangeConfirmed({ ok: false }), false);
  });

  test('both stations turn off the sound on read and play it after the confirmed change', () => {
    const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
    const scanner = read('src/components/barcode-scanner.tsx');
    assert.match(scanner, /if \(feedbackOnRead\) playFeedback\('add'\)/);
    for (const path of ['src/components/barcode/kitchen-scan-station.tsx', 'src/components/devices/tablet-shopping.tsx']) {
      const source = read(path);
      assert.match(source, /<BarcodeScanner [^>]*feedbackOnRead=\{false\}/, path);
      assert.match(source, /if \(stationChangeConfirmed\([^)]*\)\) playFeedback\('add'\)/, path);
      assert.doesNotMatch(source, /playFeedback\('add'\);?\s*\n\s*onScan/, path);
    }
  });
});
