import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { readPngWorkflow } from '../src/png-workflow.ts';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const empty = Buffer.alloc(0);

function chunk(type: string, contents: Uint8Array): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(contents.length, 0);
  header.write(type, 4, 'ascii');
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), contents])));
  return Buffer.concat([header, contents, checksum]);
}

function image(...metadata: Uint8Array[]): Buffer {
  const header = Buffer.from('00000001000000010806000000', 'hex');
  const pixels = deflateSync(Buffer.from([0, 30, 60, 80, 255]));
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', pixels), ...metadata, chunk('IEND', empty)]);
}

function text(keyword: string, value: string): Buffer {
  return chunk('tEXt', Buffer.from(`${keyword}\0${value}`, 'latin1'));
}

function compressedText(keyword: string, value: string): Buffer {
  return chunk('zTXt', Buffer.concat([
    Buffer.from(`${keyword}\0\0`), deflateSync(Buffer.from(value, 'latin1')),
  ]));
}

function internationalText(keyword: string, value: string, compressed = false): Buffer {
  const content = Buffer.from(value);
  const prefix = Buffer.from(`${keyword}\0${compressed ? '\x01' : '\0'}\0pt-BR\0Descrição local\0`);
  return chunk('iTXt', Buffer.concat([prefix, compressed ? deflateSync(content) : content]));
}

test('prefers tEXt workflow metadata even when an API prompt is earlier in the PNG', async () => {
  const prompt = JSON.stringify({ 1: { class_type: 'SaveImage', inputs: {} } });
  const workflow = ' {"title":"estudo de café","nodes":[],"links":[]} ';
  const bytes = image(text('prompt', prompt), text('workflow', workflow));
  assert.equal(await readPngWorkflow(bytes), workflow);
  assert.equal(await readPngWorkflow(Uint8Array.from(bytes).buffer), workflow);
});

test('extracts uncompressed UTF-8 and zlib-compressed text metadata', async () => {
  const workflow = JSON.stringify({ title: 'Visão 東京 🌙', nodes: [] });
  const prompt = JSON.stringify({ 1: { class_type: 'Note', inputs: { text: 'Café' } } });
  assert.equal(await readPngWorkflow(image(internationalText('workflow', workflow))), workflow);
  assert.equal(await readPngWorkflow(image(internationalText('workflow', workflow, true))), workflow);
  assert.equal(await readPngWorkflow(image(compressedText('prompt', prompt))), prompt);
});

test('falls back to an API prompt if workflow metadata is corrupt or is not a JSON object', async () => {
  const prompt = JSON.stringify({ 1: { class_type: 'SaveImage', inputs: {} } });
  const damaged = text('workflow', '{"nodes":[]}');
  damaged[damaged.length - 1] ^= 0xff;
  assert.equal(await readPngWorkflow(image(damaged, text('workflow', '[]'), text('prompt', prompt))), prompt);
  await assert.rejects(readPngWorkflow(image(damaged)), /checksum/i);
  await assert.rejects(readPngWorkflow(image(text('workflow', '[]'))), /must be an object/i);
  await assert.rejects(readPngWorkflow(image(text('workflow', '{invalid}'))), /valid JSON/i);
});

test('reports invalid, truncated and metadata-free PNG data', async () => {
  await assert.rejects(readPngWorkflow('data:image/png'), /select a PNG/i);
  await assert.rejects(readPngWorkflow(Buffer.from('not a PNG')), /PNG signature/i);
  await assert.rejects(readPngWorkflow(image().subarray(0, -10)), /truncated/i);
  await assert.rejects(readPngWorkflow(image(text('author', 'example'))), /no embedded ComfyUI/i);
});

test('rejects damaged compressed data and limits zlib expansion', async () => {
  const damaged = chunk('zTXt', Buffer.concat([Buffer.from('workflow\0\0'), Buffer.from('not zlib')]));
  await assert.rejects(readPngWorkflow(image(damaged)), /compressed PNG workflow metadata is damaged/i);

  const repeated = 'a'.repeat(8 * 1024 * 1024 + 1);
  const compressed = compressedText('workflow', `{"large":"${repeated}"}`);
  assert.ok(compressed.byteLength < 16 * 1024);
  await assert.rejects(readPngWorkflow(image(compressed)), /8 MiB limit/i);
});
