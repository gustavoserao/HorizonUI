import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import {
  ComfyError, createComfyClient, normalizeComfyBaseUrl,
  type ComfyCloseEvent, type ComfyEvent, type ComfyEventOptions, type ComfyFetch,
} from '../src/comfy.ts';

const json = (value: unknown) => Response.json(value);

test('normalizes loopback origins and rejects URLs outside the loopback HTTP API', () => {
  assert.equal(normalizeComfyBaseUrl('http://localhost:8000/'), 'http://127.0.0.1:8000');
  assert.equal(normalizeComfyBaseUrl('http://[::1]:8000'), 'http://[::1]:8000');
  assert.equal(createComfyClient().baseUrl, 'http://127.0.0.1:8188');

  for (const url of [
    'http://example.com:8188', 'http://192.168.1.7:8188', 'http://[::2]:8000',
    'http://localhost.evil.example:8188', 'https://localhost:8188',
    'http://localhost:0', 'http://localhost:65536', 'http://localhost:8188/api',
    'http://user@localhost:8188', 'http://localhost:8188/#fragment',
    'http://localhost:8188/?a=b', 'http://127.0.0.999',
  ]) {
    assert.throws(() => createComfyClient({ baseUrl: url }), { code: 'invalid_url' });
  }
});

test('requests catalog, queue, history and stats through the local API', async () => {
  const received: [string, RequestInit][] = [];
  const client = createComfyClient({
    baseUrl: 'http://[::1]:8000',
    fetchImpl(url, options) {
      received.push([url, options]);
      if (new URL(url).pathname.startsWith('/api/history')) return json({});
      return json({ available: true });
    },
  });
  assert.deepEqual(await client.stats(), { available: true });
  await client.objectInfo();
  await client.queue();
  await client.history('job-1234');
  await client.history(undefined, { maxItems: 12 });
  assert.deepEqual(received.map(([url]) => url), [
    'http://[::1]:8000/api/system_stats', 'http://[::1]:8000/api/object_info',
    'http://[::1]:8000/api/queue', 'http://[::1]:8000/api/history/job-1234',
    'http://[::1]:8000/api/history?max_items=12',
  ]);
  assert.ok(received.every(([, init]) => init.method === 'GET' && init.redirect === 'manual' && init.credentials === 'omit'));
  await assert.rejects(client.history('..'), { code: 'invalid_input' });
  await assert.rejects(client.history(undefined, { maxItems: -1 }), { code: 'invalid_input' });
});

test('discovers model categories, model names, embeddings, features and custom module examples', async () => {
  const calls: string[] = [];
  const templates = { 'Example Pack': ['example #1'] };
  const workflow = { version: 0.4, nodes: [], links: [] };
  const responses = new Map<string, unknown>([
    ['/api/models', ['checkpoints', 'LoRA library']],
    ['/api/models/LoRA%20library', ['a.safetensors', 'folder/b.safetensors']],
    ['/api/embeddings', ['style']],
    ['/api/features', { progress_state: true }],
    ['/api/workflow_templates', templates],
    ['/api/workflow_templates/Example%20Pack/example%20%231.json', workflow],
  ]);
  const client = createComfyClient({
    fetchImpl(url) {
      const path = new URL(url).pathname;
      calls.push(path);
      assert.ok(responses.has(path));
      return json(responses.get(path));
    },
  });
  assert.deepEqual(await client.modelFolders(), ['checkpoints', 'LoRA library']);
  assert.deepEqual(await client.models('LoRA library', { maxItems: 1 }), ['a.safetensors']);
  assert.deepEqual(await client.models('LoRA library'), ['a.safetensors', 'folder/b.safetensors']);
  assert.deepEqual(await client.embeddings(), ['style']);
  assert.deepEqual(await client.features(), { progress_state: true });
  assert.deepEqual(await client.workflowTemplates(), templates);
  assert.deepEqual(await client.workflowTemplate('Example Pack', 'example #1'), workflow);
  await assert.rejects(client.models('LoRA library', { maxItems: 0 }), { code: 'invalid_input' });
  await assert.rejects(client.models('..'), { code: 'invalid_input' });
  await assert.rejects(client.workflowTemplate('my/module', 'example'), { code: 'invalid_input' });
  await assert.rejects(client.workflowTemplate('module', 'dir\\example'), { code: 'invalid_input' });
  assert.equal(calls.length, 7);

  const malformed = createComfyClient({ fetchImpl: () => json({ module: {} }) });
  await assert.rejects(malformed.modelFolders(), { code: 'invalid_response' });
  await assert.rejects(malformed.workflowTemplates(), { code: 'invalid_response' });
});

test('emits supported JSON WebSocket messages and disposes a loopback subscription', () => {
  let createdSocket: MockWebSocket | undefined;
  class MockWebSocket extends EventTarget {
    readonly url: string;
    closeCount = 0;

    constructor(url: string) {
      super();
      this.url = url;
      createdSocket = this;
    }

    receive(data: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }

    close() {
      this.closeCount++;
    }
  }

  function currentSocket() {
    assert.ok(createdSocket);
    return createdSocket;
  }

  const messages: ComfyEvent[] = [];
  const connections: (string | ComfyCloseEvent)[] = [];
  const errors: string[] = [];
  const options: ComfyEventOptions = {
    clientId: 'horizon-session',
    WebSocketImpl: MockWebSocket,
    onOpen: () => connections.push('open'),
    onEvent: event => messages.push(event),
    onError: error => errors.push(error.code),
    onClose: event => connections.push(event),
  };
  const client = createComfyClient({ baseUrl: 'http://[::1]:8000' });
  const subscription = client.events(options);
  const socket = currentSocket();
  assert.equal(socket.url, 'ws://[::1]:8000/ws?clientId=horizon-session');
  socket.dispatchEvent(new Event('open'));
  socket.receive(new Uint8Array([1, 2, 3]));
  socket.receive('invalid JSON');
  socket.receive(JSON.stringify({ type: 'unknown_extension_message', data: {} }));
  socket.receive(JSON.stringify({ type: 'progress', data: [2, 4] }));
  const progress = { type: 'progress', data: { prompt_id: 'job-1', node: '5', value: 2, max: 4 } };
  socket.receive(JSON.stringify(progress));
  socket.dispatchEvent(new Event('error'));
  assert.deepEqual(messages, [progress]);
  assert.deepEqual(connections, ['open']);
  assert.deepEqual(errors, ['websocket_error']);

  subscription.close();
  subscription.close();
  assert.equal(socket.closeCount, 1);
  socket.receive(JSON.stringify(progress));
  assert.deepEqual(messages, [progress]);

  const disconnected = client.events(options);
  const nextSocket = currentSocket();
  nextSocket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'Disconnected', wasClean: false }));
  disconnected.close();
  assert.equal(nextSocket.closeCount, 0);
  assert.deepEqual(connections.at(-1), { code: 1006, reason: 'Disconnected', wasClean: false });
  assert.throws(() => client.events({ ...options, clientId: 'invalid?id' }), { code: 'invalid_input' });
  assert.throws(() => client.events({ ...options, WebSocketImpl: null }), { code: 'websocket_unavailable' });
});

test('submits prompt metadata and uses explicit queue and interruption payloads', async () => {
  const writes: [string, unknown][] = [];
  const client = createComfyClient({
    fetchImpl(url, init) {
      const path = new URL(url).pathname;
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json');
      assert.ok(typeof init.body === 'string');
      writes.push([path, JSON.parse(init.body)]);
      return path.endsWith('/prompt') ? json({ prompt_id: 'job-01', number: 5, node_errors: {} }) : new Response(null);
    },
  });
  const prompt = { 1: { class_type: 'SaveImage', inputs: { images: ['2', 0] } } };
  const workflow = { version: 0.4, nodes: [{ id: 1 }], links: [] };
  assert.equal((await client.submit(prompt, { clientId: 'horizon-session', workflow })).prompt_id, 'job-01');
  await client.interrupt({ promptId: 'job-01' });
  await client.interrupt();
  await client.deleteQueue(['job-01', 'job-02']);
  await client.clearQueue();
  assert.deepEqual(writes, [
    ['/api/prompt', { prompt, client_id: 'horizon-session', extra_data: { extra_pnginfo: { workflow } } }],
    ['/api/interrupt', { prompt_id: 'job-01' }], ['/api/interrupt', {}],
    ['/api/queue', { delete: ['job-01', 'job-02'] }], ['/api/queue', { clear: true }],
  ]);
  await assert.rejects(client.submit({}), { code: 'invalid_input' });
  await assert.rejects(client.deleteQueue([]), { code: 'invalid_input' });
});

test('provides bounded node validation messages and omits arbitrary backend fields', async () => {
  const client = createComfyClient({
    fetchImpl() {
      return Response.json({
        error: { type: 'prompt_outputs_failed_validation', message: 'Prompt rejected', details: 'Missing image\ninput' },
        node_errors: { 5: { errors: [{ message: 'Required input is missing', details: 'images', extra_info: { value: 'private' } }] } },
      }, { status: 400 });
    },
  });
  const payload = { 1: { class_type: 'SaveImage', inputs: {} } };
  await assert.rejects(client.submit(payload), error => {
    assert.ok(error instanceof ComfyError);
    assert.equal(error.message, 'Prompt rejected');
    assert.equal(error.code, 'api_error');
    assert.equal(error.status, 400);
    assert.deepEqual(error.details, {
      diagnostic: 'Missing image input',
      nodeErrors: [{ nodeId: '5', message: 'Required input is missing', detail: 'images' }],
    });
    return true;
  });
});

test('uses named multipart uploads and encodes safe image and video output references', async () => {
  const bytes = new Uint8Array([20, 25, 30]);
  const client = createComfyClient({
    fetchImpl(url, init) {
      const request = new URL(url);
      if (request.pathname === '/api/upload/image') {
        assert.equal(init.method, 'POST');
        assert.ok(init.body instanceof FormData);
        const image = init.body.get('image');
        assert.ok(image instanceof File);
        assert.equal(image.name, 'a b.png');
        assert.equal(image.size, 3);
        assert.equal(init.body.get('type'), 'input');
        assert.equal(init.body.get('subfolder'), 'inspiration/2026');
        assert.equal(init.body.get('overwrite'), 'true');
        return json({ name: image.name, subfolder: init.body.get('subfolder'), type: 'input' });
      }
      assert.equal(request.pathname, '/api/view');
      assert.equal(request.searchParams.get('filename'), 'a & b.mp4');
      assert.equal(request.searchParams.get('subfolder'), 'my folder/set 1');
      assert.equal(request.searchParams.get('type'), 'temp');
      return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } });
    },
  });
  assert.deepEqual(await client.uploadImage(bytes, { filename: 'a b.png', subfolder: 'inspiration\\2026', overwrite: true }), {
    name: 'a b.png', subfolder: 'inspiration/2026', type: 'input',
  });
  assert.deepEqual(await client.view({ filename: 'a & b.mp4', subfolder: 'my folder/set 1', type: 'temp' }), {
    contentType: 'video/mp4', bytes,
  });
  await assert.rejects(client.uploadImage(bytes, { filename: '../a.png' }), { code: 'invalid_input' });
  await assert.rejects(client.view({ filename: 'a.png', subfolder: 'sub/../dir' }), { code: 'invalid_input' });
  await assert.rejects(Reflect.apply(client.view, client, [{ filename: 'a.png', type: 'unknown' }]), { code: 'invalid_input' });
});

test('enforces declared and streamed size limits and rejects active SVG previews', async () => {
  const maySee = { filename: 'preview.png' };
  const declared = new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'image/png', 'Content-Length': '20' } });
  const streamed = new Response(new Uint8Array([1, 2, 3, 4, 5]), { headers: { 'Content-Type': 'image/png' } });
  for (const response of [declared, streamed]) {
    const client = createComfyClient({ maxMediaBytes: 4, fetchImpl: () => response });
    await assert.rejects(client.view(maySee), { code: 'response_too_large' });
  }
  const svg = createComfyClient({ fetchImpl: () => new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } }) });
  await assert.rejects(svg.view({ filename: 'preview.svg' }), { code: 'unsupported_media' });
  const tiny = createComfyClient({ fetchImpl: () => json({ value: 'long' }), maxJsonBytes: 5 });
  await assert.rejects(tiny.objectInfo(), { code: 'response_too_large' });
});

test('aborts pending requests and distinguishes external cancellation from timeouts', async () => {
  const fetchImpl: ComfyFetch = (_url, { signal }) => new Promise<Response>((_, reject) => {
    assert.ok(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const controller = new AbortController();
  const pending = createComfyClient({ fetchImpl }).stats({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { code: 'aborted' });
  await assert.rejects(createComfyClient({ fetchImpl, timeoutMs: 5 }).stats(), { code: 'timeout' });
  await assert.rejects(createComfyClient({ fetchImpl }).stats({ signal: AbortSignal.abort() }), { code: 'aborted' });
});

test('native fetch does not follow redirects and times out during response streaming', async t => {
  const requests: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === '/api/queue') {
      response.writeHead(302, { Location: '/unexpected' });
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = createComfyClient({ baseUrl: `http://127.0.0.1:${address.port}` });
  await assert.rejects(client.queue(), { code: 'redirect', status: 302 });
  await assert.rejects(createComfyClient({ baseUrl: client.baseUrl, timeoutMs: 200 }).stats(), { code: 'timeout' });
  assert.deepEqual(requests, ['/api/queue', '/api/system_stats']);
});
