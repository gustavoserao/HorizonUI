const defaultBaseUrl = 'http://127.0.0.1:8188';
const defaultMaxBytes = 32 * 1024 * 1024;
const maxErrorBytes = 64 * 1024;
const outputFolders = new Set(['input', 'output', 'temp']);
const executionEvents = new Set([
  'status', 'feature_flags', 'execution_start', 'execution_cached', 'executing',
  'progress', 'progress_state', 'executed', 'execution_success', 'execution_error', 'execution_interrupted',
]);
const maxEventLength = 4 * 1024 * 1024;
const mediaTypesByExtension = {
  avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif', jpeg: 'image/jpeg',
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', m4v: 'video/mp4',
  mov: 'video/quicktime', mp4: 'video/mp4', ogv: 'video/ogg', webm: 'video/webm',
};

export class ComfyError extends Error {
  constructor(message, { code = 'comfy_error', status, details, cause } = {}) {
    super(message, { cause });
    this.name = 'ComfyError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export function normalizeComfyBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string') {
    throw new ComfyError('Enter a local ComfyUI HTTP URL.', { code: 'invalid_url' });
  }
  const match = /^http:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::(\d{1,5}))?\/?$/i.exec(baseUrl.trim());
  if (!match || match[2] === '0') {
    throw new ComfyError('Use a loopback ComfyUI address such as http://127.0.0.1:8188.', { code: 'invalid_url' });
  }
  try {
    const url = new URL(baseUrl.trim());
    if (url.port === '0') throw new Error();
    // Resolve the local alias without consulting DNS or the host file.
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    return url.origin;
  } catch {
    throw new ComfyError('The ComfyUI loopback address or port is invalid.', { code: 'invalid_url' });
  }
}

function inputError(message) {
  return new ComfyError(message, { code: 'invalid_input' });
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function plainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function promptIdentifier(value) {
  if (typeof value !== 'string' || !/^[a-z\d][a-z\d_-]{0,127}$/i.test(value)) {
    throw inputError('The ComfyUI job ID is invalid.');
  }
  return value;
}

function pathSegment(value) {
  return encodeURIComponent(mediaFilename(value));
}

function mediaFilename(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512
      || value === '.' || value === '..' || /[\\/\u0000-\u001f\u007f]/.test(value)) {
    throw inputError('Enter a file name from the ComfyUI input or output folder.');
  }
  return value;
}

function mediaSubfolder(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw inputError('The ComfyUI subfolder is invalid.');
  }
  const normalized = value.replaceAll('\\', '/');
  if (normalized && normalized.split('/').some(segment => !segment || segment === '..' || segment === '.' || /[:]/.test(segment))) {
    throw inputError('The ComfyUI subfolder must be a relative directory.');
  }
  return normalized;
}

function sanitizedText(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500) : '';
}

function apiError(payload, status) {
  const message = sanitizedText(payload?.error?.message ?? payload?.error ?? payload?.message);
  const diagnostic = sanitizedText(payload?.error?.details);
  const nodeErrors = [];
  if (plainObject(payload?.node_errors)) {
    for (const [nodeId, node] of Object.entries(payload.node_errors).slice(0, 20)) {
      if (!Array.isArray(node?.errors)) continue;
      for (const error of node.errors.slice(0, 5)) {
        const message = sanitizedText(error?.message);
        if (message) nodeErrors.push({ nodeId: sanitizedText(nodeId), message, detail: sanitizedText(error?.details) });
      }
    }
  }
  return new ComfyError(message || `ComfyUI returned HTTP ${status}.`, {
    code: 'api_error', status, details: { diagnostic, nodeErrors },
  });
}

function responseTooLarge(limit, status) {
  return new ComfyError(`The ComfyUI response exceeds the ${limit.toLocaleString('en-US')}-byte limit.`, {
    code: 'response_too_large', status,
  });
}

async function readBytes(response, limit) {
  const length = Number(response.headers.get('content-length'));
  if (length > limit) {
    void response.body?.cancel().catch(() => {});
    throw responseTooLarge(limit, response.status);
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw responseTooLarge(limit, response.status);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readJson(response, limit) {
  const bytes = await readBytes(response, limit);
  if (!bytes.byteLength) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ComfyError('ComfyUI returned an invalid JSON response. Check the local server and port.', {
      code: 'invalid_response', status: response.status,
    });
  }
}

function outputType(response, filename) {
  const received = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const extension = filename.split('.').at(-1).toLowerCase();
  const type = !received || received === 'application/octet-stream' ? mediaTypesByExtension[extension] : received;
  if (!type || !/^(?:image|video)\/[a-z0-9][a-z0-9.+-]*$/.test(type) || type === 'image/svg+xml') {
    void response.body?.cancel().catch(() => {});
    throw new ComfyError('The ComfyUI output is not a supported preview image or video.', {
      code: 'unsupported_media', status: response.status,
    });
  }
  return type;
}

function connectEvents(origin, {
  clientId, onEvent, onOpen, onError, onClose, WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const session = promptIdentifier(clientId);
  if (typeof WebSocketImpl !== 'function') {
    throw new ComfyError('WebSocket is unavailable in this runtime.', { code: 'websocket_unavailable' });
  }
  if (typeof onEvent !== 'function' || [onOpen, onError, onClose].some(hook => hook !== undefined && typeof hook !== 'function')) {
    throw inputError('Provide a handler for ComfyUI WebSocket events.');
  }

  const url = new URL('/ws', origin);
  url.protocol = 'ws:';
  url.searchParams.set('clientId', session);
  let socket;
  try {
    socket = new WebSocketImpl(url.href);
  } catch (cause) {
    throw new ComfyError('Could not open the ComfyUI WebSocket connection.', { code: 'websocket_error', cause });
  }

  let closed = false;
  function message({ data }) {
    if (typeof data !== 'string' || data.length > maxEventLength) return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (plainObject(event) && executionEvents.has(event.type) && plainObject(event.data)) {
      onEvent({ type: event.type, data: event.data });
    }
  }
  const open = () => onOpen?.();
  const error = () => onError?.(new ComfyError('The ComfyUI WebSocket connection failed.', { code: 'websocket_error' }));
  function close({ code, reason, wasClean }) {
    removeListeners();
    onClose?.({ code, reason: sanitizedText(reason), wasClean });
  }

  function removeListeners() {
    closed = true;
    socket.removeEventListener('open', open);
    socket.removeEventListener('message', message);
    socket.removeEventListener('error', error);
    socket.removeEventListener('close', close);
  }
  socket.addEventListener('open', open);
  socket.addEventListener('message', message);
  socket.addEventListener('error', error);
  socket.addEventListener('close', close);

  return Object.freeze({
    close() {
      if (closed) return;
      removeListeners();
      socket.close();
    },
  });
}

export function createComfyClient({
  baseUrl = defaultBaseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  maxMediaBytes = defaultMaxBytes,
  maxJsonBytes = defaultMaxBytes,
} = {}) {
  const origin = normalizeComfyBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function' || !positiveInteger(timeoutMs) || timeoutMs > 2_147_483_647
      || !positiveInteger(maxMediaBytes) || !positiveInteger(maxJsonBytes)) {
    throw inputError('The ComfyUI client timeout and response limits must be positive integers.');
  }

  async function request(path, { signal, method = 'GET', json, body, mediaFilename, empty = false, expect = plainObject } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      cancel();
    }, timeoutMs);

    try {
      controller.signal.throwIfAborted();
      const headers = { Accept: mediaFilename ? 'image/*, video/*, application/octet-stream' : 'application/json' };
      if (json !== undefined) headers['Content-Type'] = 'application/json';

      const response = await fetchImpl(`${origin}/api${path}`, {
        method, headers, body: json === undefined ? body : JSON.stringify(json),
        signal: controller.signal, redirect: 'manual', credentials: 'omit', cache: 'no-store',
      });
      if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw new ComfyError('ComfyUI attempted to redirect the local request.', { code: 'redirect', status: response.status });
      }
      if (!response.ok) {
        let payload;
        try {
          payload = await readJson(response, maxErrorBytes);
        } catch (error) {
          if (controller.signal.aborted || !(error instanceof ComfyError)) throw error;
        }
        throw apiError(payload, response.status);
      }
      if (mediaFilename) {
        const contentType = outputType(response, mediaFilename);
        const bytes = await readBytes(response, maxMediaBytes);
        return { contentType, bytes };
      }
      if (empty) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const payload = await readJson(response, maxJsonBytes);
      if (!expect(payload)) {
        throw new ComfyError('ComfyUI returned an unexpected JSON response.', { code: 'invalid_response', status: response.status });
      }
      return payload;
    } catch (error) {
      if (controller.signal.aborted) {
        const message = timedOut ? `ComfyUI did not finish the request within ${timeoutMs} ms.` : 'The ComfyUI request was cancelled.';
        throw new ComfyError(message, { code: timedOut ? 'timeout' : 'aborted', cause: error });
      }
      if (error instanceof ComfyError) throw error;
      throw new ComfyError(`Could not communicate with ComfyUI at ${origin}. Check that the local server is running.`, {
        code: 'unreachable', cause: error,
      });
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
    }
  }

  return Object.freeze({
    baseUrl: origin,
    stats: ({ signal } = {}) => request('/system_stats', { signal }),
    objectInfo: ({ signal } = {}) => request('/object_info', { signal }),
    modelFolders: ({ signal } = {}) => request('/models', { signal, expect: stringList }),
    async models(folder, { signal, maxItems } = {}) {
      if (maxItems !== undefined && !positiveInteger(maxItems)) throw inputError('The model list limit must be a positive integer.');
      const models = await request(`/models/${pathSegment(folder)}`, { signal, expect: stringList });
      return maxItems === undefined ? models : models.slice(0, maxItems);
    },
    embeddings: ({ signal } = {}) => request('/embeddings', { signal, expect: stringList }),
    features: ({ signal } = {}) => request('/features', { signal }),
    workflowTemplates: ({ signal } = {}) => request('/workflow_templates', {
      signal, expect: value => plainObject(value) && Object.values(value).every(stringList),
    }),
    async workflowTemplate(module, name, { signal } = {}) {
      return request(`/workflow_templates/${pathSegment(module)}/${pathSegment(name)}.json`, { signal });
    },
    events: options => connectEvents(origin, options),
    queue: ({ signal } = {}) => request('/queue', { signal }),
    async history(promptId, { maxItems = 50, signal } = {}) {
      if (promptId !== undefined) return request(`/history/${promptIdentifier(promptId)}`, { signal });
      if (!positiveInteger(maxItems)) throw inputError('The history limit must be a positive integer.');
      return request(`/history?max_items=${maxItems}`, { signal });
    },
    async submit(prompt, { clientId, workflow, signal } = {}) {
      if (!plainObject(prompt) || !Object.keys(prompt).length) throw inputError('Add nodes to the workflow before running it.');
      if (workflow !== undefined && !plainObject(workflow)) throw inputError('Workflow metadata must be a JSON object.');
      const json = { prompt };
      if (clientId !== undefined) json.client_id = promptIdentifier(clientId);
      if (workflow !== undefined) json.extra_data = { extra_pnginfo: { workflow } };
      const result = await request('/prompt', { method: 'POST', json, signal });
      if (typeof result.prompt_id !== 'string' || !result.prompt_id) {
        throw new ComfyError('ComfyUI did not return a job ID.', { code: 'invalid_response' });
      }
      return result;
    },
    async interrupt({ promptId, signal } = {}) {
      const json = promptId === undefined ? {} : { prompt_id: promptIdentifier(promptId) };
      return request('/interrupt', { method: 'POST', json, signal, empty: true });
    },
    async deleteQueue(ids, { signal } = {}) {
      if (!Array.isArray(ids) || !ids.length) throw inputError('Select jobs to remove from the queue.');
      const json = { delete: ids.map(promptIdentifier) };
      return request('/queue', { method: 'POST', json, signal, empty: true });
    },
    clearQueue: ({ signal } = {}) => request('/queue', { method: 'POST', json: { clear: true }, signal, empty: true }),
    async uploadImage(data, { filename = data?.name, subfolder = '', overwrite = false, signal } = {}) {
      if (!(data instanceof Blob) && !(data instanceof Uint8Array)) throw inputError('Select an image to upload.');
      const size = data instanceof Blob ? data.size : data.byteLength;
      if (!size || size > maxMediaBytes) throw inputError(`The source image must be between 1 and ${maxMediaBytes.toLocaleString('en-US')} bytes.`);
      mediaFilename(filename);
      const folder = mediaSubfolder(subfolder);
      const image = data instanceof Blob ? data : new Blob([data]);
      const body = new FormData();
      body.append('image', image, filename);
      body.append('type', 'input');
      if (folder) body.append('subfolder', folder);
      if (overwrite === true) body.append('overwrite', 'true');
      return request('/upload/image', { method: 'POST', body, signal });
    },
    async view({ filename, subfolder = '', type = 'output' } = {}, { signal } = {}) {
      if (!outputFolders.has(type)) throw inputError('Choose a ComfyUI input, output or temp folder.');
      const query = new URLSearchParams({ filename: mediaFilename(filename), subfolder: mediaSubfolder(subfolder), type });
      return request(`/view?${query}`, { signal, mediaFilename: filename });
    },
  });
}
