type JsonObject = Record<string, unknown>;

export type ComfyFetch = (url: string, init: RequestInit) => Response | Promise<Response>;

export interface ComfyClientOptions {
  baseUrl?: string;
  fetchImpl?: ComfyFetch;
  timeoutMs?: number;
  maxMediaBytes?: number;
  maxJsonBytes?: number;
}

export interface ComfySystemStats extends JsonObject {
  comfyui_version?: string;
  os?: string;
  python_version?: string;
  ram_free?: number;
  ram_total?: number;
}

export interface ComfyDeviceStats extends JsonObject {
  name?: string;
  type?: string;
  index?: number | null;
  vram_free?: number;
  vram_total?: number;
}

export interface ComfyStats extends JsonObject {
  system?: ComfySystemStats;
  devices?: ComfyDeviceStats[];
}

export type ComfyQueueJob = [position: number, promptId: string, ...unknown[]];

export interface ComfyQueue extends JsonObject {
  queue_running?: ComfyQueueJob[];
  queue_pending?: ComfyQueueJob[];
}

export interface ComfyHistoryEntry extends JsonObject {
  prompt?: ComfyQueueJob;
  outputs?: JsonObject;
  status?: JsonObject;
}

export type ComfyHistory = Record<string, ComfyHistoryEntry>;
export type ComfyWorkflowTemplates = Record<string, string[]>;
export type ComfyOutputFolder = 'input' | 'output' | 'temp';

export interface ComfyMediaRef {
  filename: string;
  subfolder?: string;
  type?: ComfyOutputFolder;
}

export interface ComfyMedia {
  contentType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface ComfyPromptResult extends JsonObject {
  prompt_id: string;
  number?: number;
  node_errors?: JsonObject;
}

export interface ComfyUploadResult extends JsonObject {
  name: string;
  subfolder?: string;
  type?: ComfyOutputFolder;
}

export interface ComfyNodeError {
  nodeId: string;
  message: string;
  detail: string;
}

export interface ComfyErrorDetails {
  diagnostic: string;
  nodeErrors: ComfyNodeError[];
}

interface ComfyErrorOptions extends ErrorOptions {
  code?: string;
  status?: number;
  details?: ComfyErrorDetails;
}

const defaultBaseUrl = 'http://127.0.0.1:8188';
const defaultMaxBytes = 32 * 1024 * 1024;
const maxErrorBytes = 64 * 1024;
const outputFolders = new Set<string>(['input', 'output', 'temp'] satisfies ComfyOutputFolder[]);
const executionEventTypes = [
  'status', 'feature_flags', 'execution_start', 'execution_cached', 'executing',
  'progress', 'progress_state', 'executed', 'execution_success', 'execution_error', 'execution_interrupted',
] as const;
const executionEvents = new Set<string>(executionEventTypes);
const maxEventLength = 4 * 1024 * 1024;
const mediaTypesByExtension: Partial<Record<string, string>> = {
  avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif', jpeg: 'image/jpeg',
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', m4v: 'video/mp4',
  mov: 'video/quicktime', mp4: 'video/mp4', ogv: 'video/ogg', webm: 'video/webm',
};

export type ComfyEventType = (typeof executionEventTypes)[number];

export interface ComfyEvent {
  type: ComfyEventType;
  data: JsonObject;
}

export interface ComfyCloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
}

interface ComfySocket extends EventTarget {
  close(): void;
}

export interface ComfyEventOptions {
  clientId: string;
  onEvent: (event: ComfyEvent) => void;
  onOpen?: () => void;
  onError?: (error: ComfyError) => void;
  onClose?: (event: ComfyCloseEvent) => void;
  WebSocketImpl?: (new (url: string) => ComfySocket) | null;
}

export interface ComfyRequestOptions {
  signal?: AbortSignal;
}

export interface ComfyListOptions extends ComfyRequestOptions {
  maxItems?: number;
}

export interface ComfySubmitOptions extends ComfyRequestOptions {
  clientId?: string;
  workflow?: JsonObject;
}

export interface ComfyInterruptOptions extends ComfyRequestOptions {
  promptId?: string;
}

export interface ComfyUploadOptions extends ComfyRequestOptions {
  filename?: string;
  overwrite?: boolean;
  subfolder?: string;
}

interface RequestOptions extends ComfyRequestOptions {
  method?: 'GET' | 'POST';
  json?: unknown;
  body?: BodyInit;
}

type Validator<T> = (value: unknown) => value is T;

export class ComfyError extends Error {
  declare readonly code: string;
  declare readonly status?: number;
  declare readonly details?: ComfyErrorDetails;

  constructor(message: string, { code = 'comfy_error', status, details, cause }: ComfyErrorOptions = {}) {
    super(message, { cause });
    this.name = 'ComfyError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export function normalizeComfyBaseUrl(baseUrl: unknown): string {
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

function inputError(message: string): ComfyError {
  return new ComfyError(message, { code: 'invalid_input' });
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function plainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === 'number';
}

function systemStats(value: unknown): value is ComfySystemStats {
  return plainObject(value) && optionalString(value.comfyui_version)
    && optionalString(value.os) && optionalString(value.python_version)
    && optionalNumber(value.ram_free) && optionalNumber(value.ram_total);
}

function deviceStats(value: unknown): value is ComfyDeviceStats {
  return plainObject(value) && optionalString(value.name) && optionalString(value.type)
    && (value.index === null || optionalNumber(value.index))
    && optionalNumber(value.vram_free) && optionalNumber(value.vram_total);
}

function isStats(value: unknown): value is ComfyStats {
  return plainObject(value)
    && (value.system === undefined || systemStats(value.system))
    && (value.devices === undefined || (Array.isArray(value.devices) && value.devices.every(deviceStats)));
}

function queueJob(value: unknown): value is ComfyQueueJob {
  return Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'string';
}

function queueJobs(value: unknown): value is ComfyQueueJob[] {
  return Array.isArray(value) && value.every(queueJob);
}

function isQueue(value: unknown): value is ComfyQueue {
  return plainObject(value)
    && (value.queue_running === undefined || queueJobs(value.queue_running))
    && (value.queue_pending === undefined || queueJobs(value.queue_pending));
}

function historyEntry(value: unknown): value is ComfyHistoryEntry {
  return plainObject(value)
    && (value.prompt === undefined || queueJob(value.prompt))
    && (value.outputs === undefined || plainObject(value.outputs))
    && (value.status === undefined || plainObject(value.status));
}

function isHistory(value: unknown): value is ComfyHistory {
  return plainObject(value) && Object.values(value).every(historyEntry);
}

function workflowTemplateMap(value: unknown): value is ComfyWorkflowTemplates {
  return plainObject(value) && Object.values(value).every(stringList);
}

function isOutputFolder(value: unknown): value is ComfyOutputFolder {
  return typeof value === 'string' && outputFolders.has(value);
}

function uploadResult(value: unknown): value is ComfyUploadResult {
  return plainObject(value) && typeof value.name === 'string'
    && (value.subfolder === undefined || typeof value.subfolder === 'string')
    && (value.type === undefined || isOutputFolder(value.type));
}

function promptResult(value: JsonObject): value is ComfyPromptResult {
  return typeof value.prompt_id === 'string' && !!value.prompt_id
    && (value.number === undefined || typeof value.number === 'number')
    && (value.node_errors === undefined || plainObject(value.node_errors));
}

function promptIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z\d][a-z\d_-]{0,127}$/i.test(value)) {
    throw inputError('The ComfyUI job ID is invalid.');
  }
  return value;
}

function pathSegment(value: string): string {
  return encodeURIComponent(mediaFilename(value));
}

function mediaFilename(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512
      || value === '.' || value === '..' || /[\\/\u0000-\u001f\u007f]/.test(value)) {
    throw inputError('Enter a file name from the ComfyUI input or output folder.');
  }
  return value;
}

function mediaSubfolder(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw inputError('The ComfyUI subfolder is invalid.');
  }
  const normalized = value.replaceAll('\\', '/');
  if (normalized && normalized.split('/').some(segment => !segment || segment === '..' || segment === '.' || /[:]/.test(segment))) {
    throw inputError('The ComfyUI subfolder must be a relative directory.');
  }
  return normalized;
}

function sanitizedText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500) : '';
}

function apiError(payload: unknown, status: number): ComfyError {
  const response = plainObject(payload) ? payload : undefined;
  const error = plainObject(response?.error) ? response.error : undefined;
  const message = sanitizedText(error?.message ?? response?.error ?? response?.message);
  const diagnostic = sanitizedText(error?.details);
  const nodeErrors: ComfyNodeError[] = [];
  if (plainObject(response?.node_errors)) {
    for (const [nodeId, node] of Object.entries(response.node_errors).slice(0, 20)) {
      if (!plainObject(node) || !Array.isArray(node.errors)) continue;
      for (const detail of node.errors.slice(0, 5)) {
        if (!plainObject(detail)) continue;
        const message = sanitizedText(detail.message);
        if (message) nodeErrors.push({ nodeId: sanitizedText(nodeId), message, detail: sanitizedText(detail.details) });
      }
    }
  }
  return new ComfyError(message || `ComfyUI returned HTTP ${status}.`, {
    code: 'api_error', status, details: { diagnostic, nodeErrors },
  });
}

function responseTooLarge(limit: number, status: number): ComfyError {
  return new ComfyError(`The ComfyUI response exceeds the ${limit.toLocaleString('en-US')}-byte limit.`, {
    code: 'response_too_large', status,
  });
}

async function readBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const length = Number(response.headers.get('content-length'));
  if (length > limit) {
    void response.body?.cancel().catch(() => {});
    throw responseTooLarge(limit, response.status);
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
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

async function readJson(response: Response, limit: number): Promise<unknown> {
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

function outputType(response: Response, filename: string): string {
  const received = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  const extension = filename.split('.').at(-1)?.toLowerCase() ?? '';
  const type = !received || received === 'application/octet-stream' ? mediaTypesByExtension[extension] : received;
  if (!type || !/^(?:image|video)\/[a-z0-9][a-z0-9.+-]*$/.test(type) || type === 'image/svg+xml') {
    void response.body?.cancel().catch(() => {});
    throw new ComfyError('The ComfyUI output is not a supported preview image or video.', {
      code: 'unsupported_media', status: response.status,
    });
  }
  return type;
}

function isExecutionEvent(value: unknown): value is ComfyEventType {
  return typeof value === 'string' && executionEvents.has(value);
}

function connectEvents(origin: string, {
  clientId, onEvent, onOpen, onError, onClose, WebSocketImpl = globalThis.WebSocket,
}: ComfyEventOptions): { close(): void } {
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
  let socket: ComfySocket;
  try {
    socket = new WebSocketImpl(url.href);
  } catch (cause) {
    throw new ComfyError('Could not open the ComfyUI WebSocket connection.', { code: 'websocket_error', cause });
  }

  let closed = false;
  function message(event: Event) {
    const data = 'data' in event ? event.data : undefined;
    if (typeof data !== 'string' || data.length > maxEventLength) return;
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return;
    }
    if (plainObject(payload) && isExecutionEvent(payload.type) && plainObject(payload.data)) {
      onEvent({ type: payload.type, data: payload.data });
    }
  }
  const open = () => onOpen?.();
  const error = () => onError?.(new ComfyError('The ComfyUI WebSocket connection failed.', { code: 'websocket_error' }));
  function close(event: Event) {
    removeListeners();
    const code = 'code' in event && typeof event.code === 'number' ? event.code : 1006;
    const reason = 'reason' in event ? sanitizedText(event.reason) : '';
    const wasClean = 'wasClean' in event && event.wasClean === true;
    onClose?.({ code, reason, wasClean });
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
}: ComfyClientOptions = {}) {
  const origin = normalizeComfyBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function' || !positiveInteger(timeoutMs) || timeoutMs > 2_147_483_647
      || !positiveInteger(maxMediaBytes) || !positiveInteger(maxJsonBytes)) {
    throw inputError('The ComfyUI client timeout and response limits must be positive integers.');
  }

  function request<T>(path: string, options: RequestOptions & { expect: Validator<T> }): Promise<T>;
  function request(path: string, options: RequestOptions & { mediaFilename: string }): Promise<ComfyMedia>;
  function request(path: string, options: RequestOptions & { empty: true }): Promise<null>;
  function request(path: string, options?: RequestOptions): Promise<JsonObject>;
  async function request(
    path: string,
    { signal, method = 'GET', json, body, mediaFilename, empty = false, expect = plainObject }:
      RequestOptions & { mediaFilename?: string; empty?: boolean; expect?: (value: unknown) => boolean } = {},
  ): Promise<unknown> {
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
      const headers: Record<string, string> = { Accept: mediaFilename ? 'image/*, video/*, application/octet-stream' : 'application/json' };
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
        let payload: unknown;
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
    stats: ({ signal }: ComfyRequestOptions = {}) => request('/system_stats', { signal, expect: isStats }),
    objectInfo: ({ signal }: ComfyRequestOptions = {}) => request('/object_info', { signal }),
    modelFolders: ({ signal }: ComfyRequestOptions = {}) => request('/models', { signal, expect: stringList }),
    async models(folder: string, { signal, maxItems }: ComfyListOptions = {}) {
      if (maxItems !== undefined && !positiveInteger(maxItems)) throw inputError('The model list limit must be a positive integer.');
      const models = await request(`/models/${pathSegment(folder)}`, { signal, expect: stringList });
      return maxItems === undefined ? models : models.slice(0, maxItems);
    },
    embeddings: ({ signal }: ComfyRequestOptions = {}) => request('/embeddings', { signal, expect: stringList }),
    features: ({ signal }: ComfyRequestOptions = {}) => request('/features', { signal }),
    workflowTemplates: ({ signal }: ComfyRequestOptions = {}) => request('/workflow_templates', { signal, expect: workflowTemplateMap }),
    async workflowTemplate(module: string, name: string, { signal }: ComfyRequestOptions = {}) {
      return request(`/workflow_templates/${pathSegment(module)}/${pathSegment(name)}.json`, { signal });
    },
    events: (options: ComfyEventOptions) => connectEvents(origin, options),
    queue: ({ signal }: ComfyRequestOptions = {}) => request('/queue', { signal, expect: isQueue }),
    async history(promptId?: string, { maxItems = 50, signal }: ComfyListOptions = {}) {
      if (promptId !== undefined) return request(`/history/${promptIdentifier(promptId)}`, { signal, expect: isHistory });
      if (!positiveInteger(maxItems)) throw inputError('The history limit must be a positive integer.');
      return request(`/history?max_items=${maxItems}`, { signal, expect: isHistory });
    },
    async submit(prompt: JsonObject, { clientId, workflow, signal }: ComfySubmitOptions = {}) {
      if (!plainObject(prompt) || !Object.keys(prompt).length) throw inputError('Add nodes to the workflow before running it.');
      if (workflow !== undefined && !plainObject(workflow)) throw inputError('Workflow metadata must be a JSON object.');
      const json: JsonObject = { prompt };
      if (clientId !== undefined) json.client_id = promptIdentifier(clientId);
      if (workflow !== undefined) json.extra_data = { extra_pnginfo: { workflow } };
      const result = await request('/prompt', { method: 'POST', json, signal });
      if (!promptResult(result)) {
        throw new ComfyError('ComfyUI did not return a job ID.', { code: 'invalid_response' });
      }
      return result;
    },
    async interrupt({ promptId, signal }: ComfyInterruptOptions = {}) {
      const json = promptId === undefined ? {} : { prompt_id: promptIdentifier(promptId) };
      return request('/interrupt', { method: 'POST', json, signal, empty: true });
    },
    async deleteQueue(ids: string[], { signal }: ComfyRequestOptions = {}) {
      if (!Array.isArray(ids) || !ids.length) throw inputError('Select jobs to remove from the queue.');
      const json = { delete: ids.map(promptIdentifier) };
      return request('/queue', { method: 'POST', json, signal, empty: true });
    },
    clearQueue: ({ signal }: ComfyRequestOptions = {}) => request('/queue', { method: 'POST', json: { clear: true }, signal, empty: true }),
    async uploadImage(data: Blob | Uint8Array, { filename, subfolder = '', overwrite = false, signal }: ComfyUploadOptions = {}) {
      if (!(data instanceof Blob) && !(data instanceof Uint8Array)) throw inputError('Select an image to upload.');
      const size = data instanceof Blob ? data.size : data.byteLength;
      if (!size || size > maxMediaBytes) throw inputError(`The source image must be between 1 and ${maxMediaBytes.toLocaleString('en-US')} bytes.`);
      const name = mediaFilename(filename ?? ('name' in data ? data.name : undefined));
      const folder = mediaSubfolder(subfolder);
      const image = data instanceof Blob ? data : new Blob([new Uint8Array(data)]);
      const body = new FormData();
      body.append('image', image, name);
      body.append('type', 'input');
      if (folder) body.append('subfolder', folder);
      if (overwrite === true) body.append('overwrite', 'true');
      return request('/upload/image', { method: 'POST', body, signal, expect: uploadResult });
    },
    async view(ref: ComfyMediaRef, { signal }: ComfyRequestOptions = {}) {
      const type = ref?.type ?? 'output';
      if (!isOutputFolder(type)) throw inputError('Choose a ComfyUI input, output or temp folder.');
      const filename = mediaFilename(ref?.filename);
      const query = new URLSearchParams({ filename, subfolder: mediaSubfolder(ref?.subfolder ?? ''), type });
      return request(`/view?${query}`, { signal, mediaFilename: filename });
    },
  });
}

export type ComfyClient = ReturnType<typeof createComfyClient>;
