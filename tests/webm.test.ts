import assert from 'node:assert/strict';
import test from 'node:test';
import { muxVp8 } from '../src/webm.ts';

test('writes WebM duration and groups VP8 samples at independently seekable keyframes', async () => {
  const bytes = Uint8Array.of(0, 1, 2, 3);
  const file = muxVp8([
    { timestamp: 0, key: true, bytes },
    { timestamp: 42_000, key: false, bytes },
    { timestamp: 2_000_000, key: true, bytes },
  ], 640, 360, 2.125, 24);
  const data = Buffer.from(await file.arrayBuffer());
  assert.equal(file.type, 'video/webm');
  assert.equal(data.readUInt32BE(0), 0x1a45dfa3);
  assert.ok(data.includes('V_VP8'));
  const duration = data.indexOf(Buffer.from([0x44, 0x89, 0x88]));
  assert.equal(data.readDoubleBE(duration + 3), 2125);
  assert.ok(data.includes(Buffer.from([0xa3, 0x88, 0x81, 0, 42, 0, ...bytes])));
  assert.ok(data.includes(Buffer.from([0xe7, 0x82, 0x07, 0xd0])));
});

test('rejects video without a starting keyframe or with out-of-order timestamps', () => {
  const bytes = Uint8Array.of(0);
  assert.throws(() => muxVp8([{ timestamp: 0, key: false, bytes }], 640, 360, 1, 24), /keyframe/);
  assert.throws(() => muxVp8([
    { timestamp: 0, key: true, bytes }, { timestamp: 0, key: false, bytes },
  ], 640, 360, 1, 24), /order/);
});
