import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComfyError, createComfyClient, type ComfyClient, type ComfyClientOptions, type ComfyEventOptions } from '../src/comfy.ts';
import activate, { createComfyHandler, type ComfyRequest } from '../src/worker.ts';

const BASE_URL = 'http://127.0.0.1:8188';
const A = { panel: { id: 'panel-a' } };
const B = { panel: { id: 'panel-b' } };

function mockClient(overrides: Partial<ComfyClient>): ComfyClient {
  const client = createComfyClient({
    fetchImpl: () => { throw new Error('Unexpected request in the test fixture.'); },
  });
  return { ...client, ...overrides };
}

test('registers the RPC on the Orca worker', () => {
  const handles = new Map();
  activate({ panels: { handle: (key, callback) => handles.set(key, callback) } });
  assert.equal(typeof handles.get('comfy'), 'function');
  assert.equal(typeof handles.get('editing-assistant'), 'function');
});

test('transfers a catalog larger than Orca’s JSON reply limit', async () => {
  const catalog = { Node: { display_name: '🎬'.repeat(280_000) } };
  const handler = createComfyHandler({
    createClient: ({ baseUrl }) => {
      assert.equal(baseUrl, BASE_URL);
      return mockClient({ stats: async () => ({ devices: [{ type: 'mps' }] }), objectInfo: async () => catalog });
    },
  });
  const result = await handler({ action: 'connect', baseUrl: BASE_URL }, A);
  assert.equal(result.stats.devices?.[0]?.type, 'mps');
  const { transferId, total, contentType } = result.catalog;
  assert.equal(contentType, 'application/json');
  assert.ok(total > 1024 * 1024);
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < total;) {
    const reply = await handler({ action: 'read', transferId, offset }, A);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 300 * 1024);
    chunks.push(Buffer.from(reply.data, 'base64'));
    offset = reply.nextOffset;
  }
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), catalog);
  await handler({ action: 'cancelTransfer', transferId }, A);
  await assert.rejects(handler({ action: 'read', transferId, offset: 0 }, A), /expired/);
});

test('binds a transfer to its panel and server, and expires it when abandoned', async () => {
  let time = 0;
  const handler = createComfyHandler({
    createClient: () => mockClient({ view: async () => ({ bytes: new Uint8Array([1, 2]), contentType: 'image/png' }) }),
    now: () => time,
  });
  const { transferId } = await handler({ action: 'media', file: { filename: 'a.png' } }, A);
  await assert.rejects(handler({ action: 'read', transferId, offset: 0 }, B), /unavailable/);
  await assert.rejects(handler({ action: 'read', transferId, offset: 0, baseUrl: 'http://127.0.0.1:8000' }, A), /unavailable/);
  assert.deepEqual(await handler({ action: 'read', transferId, offset: 0 }, A),
    { offset: 0, nextOffset: 2, done: true, data: 'AQI=' });
  time += 120_000;
  await assert.rejects(handler({ action: 'read', transferId, offset: 0 }, A), /expired/);
});

test('enforces the declared upload size and transfers bytes once', async () => {
  let uploads = 0;
  const handler = createComfyHandler({
    createClient: () => mockClient({
      uploadImage: async (data, { filename } = {}) => {
        uploads += 1;
        const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
        assert.deepEqual(bytes, new Uint8Array([1, 2, 3]));
        assert.ok(filename);
        return { name: filename, subfolder: '', type: 'input' };
      },
    }),
  });
  await assert.rejects(handler({ action: 'uploadStart', filename: '../bad.png', total: 3 }, A), /filename/);
  await assert.rejects(handler({ action: 'uploadStart', filename: 'input.png', total: 40 * 1024 * 1024 }, A), /32 MiB/);

  const { transferId } = await handler({ action: 'uploadStart', filename: 'input.png', total: 3 }, A);
  await assert.rejects(handler({ action: 'uploadChunk', transferId, offset: 1, data: 'AQI=' }, A), /out of order/);
  assert.deepEqual(await handler({ action: 'uploadChunk', transferId, offset: 0, data: 'AQI=' }, A), { nextOffset: 2 });
  await assert.rejects(handler({ action: 'uploadFinish', transferId }, A), /not finished/);
  assert.deepEqual(await handler({ action: 'uploadChunk', transferId, offset: 2, data: 'Aw==' }, A), { nextOffset: 3 });
  assert.deepEqual(await handler({ action: 'uploadFinish', transferId }, A), { name: 'input.png', subfolder: '', type: 'input' });
  await assert.rejects(handler({ action: 'uploadFinish', transferId }, A), /unavailable/);
  assert.equal(uploads, 1);
});

test('summarizes queue and history without passing prompts or raw errors to the panel', async () => {
  const files = [{ filename: 'output.png', subfolder: 'run', type: 'temp' }];
  const client = mockClient({
    queue: async () => ({ queue_running: [[1, 'p1', { private: true }]], queue_pending: [[2, 'p2']] }),
    history: async () => ({
      p3: {
        prompt: [3, 'p3', { private: true }],
        outputs: { 1: { images: files }, 2: { videos: files } },
        status: { status_str: 'error', messages: [['execution_error', { exception_message: 'missing model' }]] },
      },
    }),
  });
  const handler = createComfyHandler({ createClient: () => client });
  assert.deepEqual(await handler({ action: 'queue' }, A), {
    running: [{ number: 1, id: 'p1' }],
    pending: [{ number: 2, id: 'p2' }],
    history: [{ number: 3, id: 'p3', status: 'error', message: 'missing model', media: files }],
  });
});

test('routes mutations to their explicit server and propagates cancellation', async () => {
  const signal = new AbortController().signal;
  const calls: unknown[][] = [];
  const createClient = ({ baseUrl }: ComfyClientOptions) => {
    assert.equal(baseUrl, 'http://127.0.0.1:8000');
    return mockClient({
      submit: async (prompt, options) => {
        calls.push(['submit', prompt, options]);
        return { prompt_id: 'example' };
      },
      deleteQueue: async (...args) => { calls.push(['delete', ...args]); return null; },
      interrupt: async (...args) => { calls.push(['interrupt', ...args]); return null; },
    });
  };
  const dispatch = createComfyHandler({ createClient });
  const handle = (input: Record<string, unknown>) => dispatch({ ...input, baseUrl: 'http://127.0.0.1:8000' }, { ...A, signal });
  const prompt = { 1: { class_type: 'EmptyImage', inputs: {} } };
  assert.deepEqual(await handle({ action: 'submit', prompt, clientId: 'panel-a' }), { prompt_id: 'example' });
  assert.deepEqual(await handle({ action: 'delete', ids: ['example'] }), { ok: true });
  assert.deepEqual(await handle({ action: 'interrupt', promptId: 'example' }), { ok: true });
  await assert.rejects(handle({ action: 'interrupt' }), /Select the running job/);
  assert.deepEqual(calls, [
    ['submit', prompt, { signal, clientId: 'panel-a', workflow: undefined }],
    ['delete', ['example'], { signal }],
    ['interrupt', { signal, promptId: 'example' }],
  ]);
});

test('preserves the node and condition that caused prompt rejection through the Orca RPC', async () => {
  const handler = createComfyHandler({
    createClient: () => mockClient({
      submit: async () => {
        throw Object.assign(new Error('Prompt failed validation.'), {
          details: { nodeErrors: [{ nodeId: '25', message: 'Value not in list', detail: 'ckpt_name' }] },
        });
      },
    }),
  });
  await assert.rejects(handler({ action: 'submit', prompt: {} }, A), {
    code: 'invalid_params',
    message: 'Prompt failed validation.\nNode 25: Value not in list (ckpt_name)',
  });
});

test('submits a workflow that exceeds the Orca RPC input limit using bounded chunks', async () => {
  const prompt = { 1: { class_type: 'Example', inputs: { text: '🎬'.repeat(30_000) } } };
  const workflow = { version: 0.4, nodes: [] };
  const bytes = Buffer.from(JSON.stringify({ prompt, clientId: 'example-client', workflow }));
  let submissions = 0;
  const handler = createComfyHandler({
    createClient: () => mockClient({
      submit: async (payload, options) => {
        submissions += 1;
        assert.deepEqual(payload, prompt);
        assert.equal(options?.clientId, 'example-client');
        assert.deepEqual(options?.workflow, workflow);
        return { prompt_id: 'example' };
      },
    }),
  });
  const { transferId } = await handler({ action: 'submitStart', total: bytes.length }, A);
  for (let offset = 0; offset < bytes.length;) {
    const data = bytes.subarray(offset, offset + 45 * 1024).toString('base64');
    const request: ComfyRequest = { action: 'uploadChunk', baseUrl: BASE_URL, transferId, offset, data };
    assert.ok(JSON.stringify(request).length < 64 * 1024);
    const reply = await handler(request, A);
    offset = reply.nextOffset;
  }
  await assert.rejects(handler({ action: 'uploadFinish', transferId }, A), /cannot be used/);
  assert.deepEqual(await handler({ action: 'submitFinish', transferId }, A), { prompt_id: 'example' });
  await assert.rejects(handler({ action: 'submitFinish', transferId }, A), /unavailable/);
  assert.equal(submissions, 1);
});

test('browses models with pagination and transfers custom workflow templates', async () => {
  const entries = Array.from({ length: 103 }, (_, index) => `fancy-model-${index}.safetensors`);
  const workflow = { nodes: [{ id: 1, type: 'LoadImage' }], links: [] };
  const handler = createComfyHandler({
    createClient: () => mockClient({
      modelFolders: async () => ['checkpoints', 'loras'],
      models: async (folder) => {
        assert.equal(folder, 'loras');
        return entries;
      },
      workflowTemplates: async () => ({ custom: ['Look', 'Example'] }),
      workflowTemplate: async (module, name) => {
        assert.deepEqual([module, name], ['custom', 'Look']);
        return workflow;
      },
      embeddings: async () => { throw new Error('Optional endpoint is unavailable'); },
    }),
  });
  assert.deepEqual(await handler({ action: 'library' }, A), {
    folders: ['checkpoints', 'loras'],
    templates: [{ module: 'custom', name: 'Look' }, { module: 'custom', name: 'Example' }],
    embeddings: 0,
  });
  assert.deepEqual(await handler({ action: 'models', folder: 'loras' }, A),
    { items: entries.slice(0, 100), total: 103, nextOffset: 100 });
  assert.deepEqual(await handler({ action: 'models', folder: 'loras', offset: 100 }, A),
    { items: entries.slice(100), total: 103, nextOffset: null });
  const template = await handler({ action: 'template', module: 'custom', name: 'Look' }, A);
  const chunk = await handler({ action: 'read', transferId: template.transferId, offset: 0 }, A);
  assert.deepEqual(JSON.parse(Buffer.from(chunk.data, 'base64').toString('utf8')), workflow);
});

test('summarizes websocket progress for one panel with cursor and falls back on disconnect', async (t) => {
  let time = 0;
  const handlers: ComfyEventOptions[] = [];
  let closed = 0;
  const handle = createComfyHandler({
    now: () => time,
    createClient: () => mockClient({
      events: (callbacks) => {
        handlers.push(callbacks);
        return { close: () => { closed += 1; } };
      },
    }),
  });
  t.after(handle.dispose);
  const input: ComfyRequest = { action: 'progress', clientId: 'example-a' };
  const first = await handle(input, A);
  assert.equal(first.connection, 'connecting');
  assert.deepEqual(first.events, []);
  const socket = handlers[0];
  assert.ok(socket);
  assert.equal(socket.clientId, input.clientId);
  socket.onOpen?.();
  socket.onEvent({ type: 'execution_start', data: { prompt_id: 'prompt', input: 'do not retain' } });
  socket.onEvent({ type: 'progress', data: { node: '10', value: 8, max: 20 } });
  const second = await handle({ ...input, sessionId: first.sessionId, cursor: first.cursor }, A);
  assert.equal(second.connection, 'connected');
  assert.equal(second.cursor, 2);
  assert.deepEqual(second.events[1], {
    sequence: 2, kind: 'progress', promptId: 'prompt', nodeId: '10', value: 8, max: 20, message: null,
  });
  assert.ok(!JSON.stringify(second).includes('do not retain'));
  assert.deepEqual((await handle({ ...input, sessionId: second.sessionId, cursor: second.cursor }, A)).events, []);

  const separate = await handle({ ...input, sessionId: first.sessionId, cursor: 0 }, B);
  assert.notEqual(separate.sessionId, first.sessionId);
  assert.deepEqual(separate.events, []);
  socket.onError?.(new ComfyError('offline'));
  assert.equal((await handle(input, A)).connection, 'disconnected');
  assert.equal(closed, 1);
  time = 2_000;
  assert.equal((await handle(input, A)).connection, 'connecting');
  assert.equal(handlers.length, 3);
  await handle({ action: 'progressStop', clientId: input.clientId }, A);
  assert.equal(closed, 2);
  time = 46_000;
  const afterExpiry = await handle(input, B);
  assert.notEqual(afterExpiry.sessionId, separate.sessionId);
  assert.equal(closed, 3);
  handle.dispose();
  assert.equal(closed, 4);
});

test('limits open progress sockets and retains a bounded event ring', async (t) => {
  const opened: ComfyEventOptions[] = [];
  const handle = createComfyHandler({
    createClient: () => mockClient({
      events: (callbacks) => {
        opened.push(callbacks);
        return { close() {} };
      },
    }),
  });
  t.after(handle.dispose);
  for (let index = 0; index < 8; index += 1) {
    await handle({ action: 'progress', clientId: `socket-${index}` }, A);
  }
  await assert.rejects(handle({ action: 'progress', clientId: 'ninth' }, A), /Too many/);
  const socket = opened[0];
  assert.ok(socket);
  for (let value = 1; value <= 105; value += 1) {
    socket.onEvent({ type: 'progress', data: { prompt_id: 'job', value, max: 105 } });
  }
  const { events, cursor } = await handle({ action: 'progress', clientId: 'socket-0' }, A);
  assert.equal(events.length, 100);
  assert.equal(events[0]?.sequence, 6);
  assert.equal(events.at(-1)?.sequence, cursor);
});
