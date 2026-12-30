#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createComfyClient } from '../src/comfy.ts';
import type { ComfyMediaRef } from '../src/comfy.ts';
import type { Catalog } from '../src/graph.ts';
import { compilePrompt, exportWorkflow, importWorkflow } from '../src/graph.ts';

const usage = 'node scripts/smoke-comfy.ts [--url http://127.0.0.1:8188] [--execute]';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function run() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: 'http://127.0.0.1:8188' },
      execute: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage + '\nUse --execute to add one model-free job and verify its temporary PNG.');
    return;
  }

  const client = createComfyClient({ baseUrl: values.url });
  const [statistics, rawCatalog, queue] = await Promise.all([client.stats(), client.objectInfo(), client.queue()]);
  assert.ok(statistics.system?.comfyui_version, 'The server did not report its ComfyUI version.');
  const catalog = rawCatalog as Catalog;
  assert.ok(catalog.EmptyImage && catalog.PreviewImage, 'The server is missing EmptyImage or PreviewImage.');
  assert.ok(Array.isArray(queue.queue_running) && Array.isArray(queue.queue_pending), 'Unexpected queue response.');
  console.log('ComfyUI %s: %d nodes, %d running, %d queued.',
    statistics.system.comfyui_version, Object.keys(catalog).length, queue.queue_running.length, queue.queue_pending.length);
  if (!values.execute) return;

  const draft = importWorkflow({
    1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 31735 } },
    2: { class_type: 'PreviewImage', inputs: { images: ['1', 0] } },
  }, catalog);
  const workflow = exportWorkflow(draft, catalog);
  const prompt = compilePrompt(importWorkflow(workflow, catalog), catalog);
  const { prompt_id: id } = await client.submit(prompt, { workflow });
  assert.ok(id, 'ComfyUI did not return a prompt ID.');

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const history = (await client.history(id))[id];
    const messages = history?.status?.messages;
    const failure = Array.isArray(messages)
      ? messages.find((entry) => Array.isArray(entry) && entry[0] === 'execution_error')
      : undefined;
    if (failure) throw new Error(failure[1]?.exception_message ?? 'ComfyUI reported an execution error.');
    const image = (history?.outputs?.['2'] as { images?: ComfyMediaRef[] } | undefined)?.images?.[0];
    if (image) {
      const { bytes } = await client.view(image);
      const png = Buffer.from(bytes);
      assert.deepEqual(png.subarray(0, 8), pngSignature, 'Output is not a PNG.');
      assert.equal(png.readUInt32BE(16), 64, 'Unexpected PNG width.');
      assert.equal(png.readUInt32BE(20), 64, 'Unexpected PNG height.');
      console.log('Workflow round-trip, execution, and 64 × 64 PNG download passed.');
      return;
    }
    if (history?.status?.completed) throw new Error('ComfyUI finished without the expected image.');
    await delay(400);
  }
  throw new Error('ComfyUI did not return a completed image within 30 seconds.');
}

run().catch((error) => {
  console.error('Smoke test failed:', error.message);
  process.exitCode = 1;
});
