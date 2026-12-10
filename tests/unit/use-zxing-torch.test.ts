import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { TORCH_IDLE, torchReducer, type TorchState } from '../../src/lib/barcode/use-zxing';

// Audit 3 EH-7 review: the scanner's light control follows the camera that is open now.

test('a lit torch is cleared when the stream is replaced (a camera switch), and the next camera starts unlit', () => {
  let state: TorchState = torchReducer(TORCH_IDLE, { type: 'started', available: true });
  state = torchReducer(state, { type: 'lit' });
  assert.deepEqual(state, { available: true, on: true });
  // Switch camera: the old stream is stopped.
  state = torchReducer(state, { type: 'stream-replaced' });
  assert.deepEqual(state, { available: null, on: false });
  // Back on the rear camera: the light is off and the control says "Turn the light on".
  state = torchReducer(state, { type: 'started', available: true });
  assert.deepEqual(state, { available: true, on: false });
});

test('a camera without a torch cannot be lit', () => {
  const state = torchReducer(TORCH_IDLE, { type: 'started', available: false });
  assert.equal(torchReducer(state, { type: 'lit' }), state);
  assert.equal(torchReducer(TORCH_IDLE, { type: 'lit' }), TORCH_IDLE);
});

test('a new stream never starts lit, even if the old one was', () => {
  const lit: TorchState = { available: true, on: true };
  assert.deepEqual(torchReducer(lit, { type: 'started', available: true }), { available: true, on: false });
});

test('replacing an idle stream keeps the same state (no extra render)', () => {
  assert.equal(torchReducer(TORCH_IDLE, { type: 'stream-replaced' }), TORCH_IDLE);
});

test('the hook clears the torch whenever the camera effect is torn down, and ignores a late light-on', () => {
  const source = readFileSync(new URL('../../src/lib/barcode/use-zxing.ts', import.meta.url), 'utf8');
  const cleanup = source.slice(source.indexOf('return () => {\n      cancelled = true;'));
  assert.match(cleanup.slice(0, 400), /dispatchTorch\(\{ type: 'stream-replaced' \}\)/);
  assert.match(source, /if \(trackRef\.current === track\) dispatchTorch\(\{ type: 'lit' \}\)/);
});
