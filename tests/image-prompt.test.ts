import assert from 'node:assert/strict';
import test from 'node:test';
import { buildImagePrompt, checkpointNames } from '../src/image-prompt.ts';
import type { Catalog } from '../src/graph.ts';

const catalog: Catalog = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sample.safetensors']] } } },
  CLIPTextEncode: {},
  EmptyLatentImage: {},
  KSampler: { input: { required: { sampler_name: [['euler', 'heun']], scheduler: [['normal']] } } },
  VAEDecode: {},
  PreviewImage: {},
};
const settings = { model: 'sample.safetensors', prompt: ' cloudy ridge ', negative: ' blur ', width: 768, height: 512, seed: 5 };

test('builds a local image workflow and routes conditioning through the engine nodes', () => {
  assert.deepEqual(checkpointNames(catalog), ['sample.safetensors']);
  const prompt = buildImagePrompt(catalog, settings);
  assert.deepEqual(prompt['5'].inputs.model, ['1', 0]);
  assert.deepEqual(prompt['5'].inputs.positive, ['2', 0]);
  assert.deepEqual(prompt['5'].inputs.negative, ['3', 0]);
  assert.equal(prompt['2'].inputs.text, 'cloudy ridge');
  assert.equal(prompt['4'].inputs.width, 768);
  assert.deepEqual(prompt['7'].inputs.images, ['6', 0]);
});

test('rejects missing core nodes, unavailable models and malformed prompt settings', () => {
  assert.deepEqual(checkpointNames({ CheckpointLoaderSimple: catalog.CheckpointLoaderSimple }), []);
  assert.throws(() => buildImagePrompt(catalog, { ...settings, model: 'unknown' }), /checkpoint/);
  assert.throws(() => buildImagePrompt(catalog, { ...settings, prompt: ' ' }), /Describe/);
  assert.throws(() => buildImagePrompt(catalog, { ...settings, width: 127 }), /multiples of eight/);
});
