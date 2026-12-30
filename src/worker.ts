import { createAssistantHandler } from './assistant-worker.ts';
import type { EditPlan } from './edit-assistant.ts';
import { randomUUID } from 'node:crypto';
import {
  createComfyClient,
  type ComfyClient, type ComfyClientOptions, type ComfyEvent, type ComfyMediaRef,
  type ComfyPromptResult, type ComfyStats, type ComfyUploadResult,
} from './comfy.ts';

type Fields = Record<string, unknown>;
type RequestOptions = { signal?: AbortSignal };
type PanelContext = RequestOptions & { panel?: { id: string } };
type ProgressConnection = 'connecting' | 'connected' | 'disconnected';
type JobRef = { id: string; number: number | null };
type HistoryItem = JobRef & { status: string; message: string; media: ComfyMediaRef[] };
type TemplateRef = { module: string; name: string };
type TransferRef = { transferId: string };
type TransferDescriptor = TransferRef & { total: number; contentType: string };
type TransferChunk = { offset: number; nextOffset: number; done: boolean; data: string };
type Ack = { ok: true };
type PromptPayload = { prompt: Fields; clientId?: string; workflow?: Fields };
type Heartbeat = { clientId: string; sessionId?: string; cursor?: number };
type ProgressSnapshot = { connection: ProgressConnection; sessionId: string; cursor: number; events: ProgressEvent[] };

type RpcMap = {
  connect: [Record<never, never>, { stats: ComfyStats; catalog: TransferDescriptor }];
  queue: [Record<never, never>, { running: JobRef[]; pending: JobRef[]; history: HistoryItem[] }];
  library: [Record<never, never>, { folders: string[]; templates: TemplateRef[]; embeddings: number }];
  models: [{ folder: string; offset?: number }, { items: string[]; total: number; nextOffset: number | null }];
  template: [TemplateRef, TransferDescriptor];
  progress: [Heartbeat, ProgressSnapshot];
  progressStop: [Pick<Heartbeat, 'clientId'>, Ack];
  submit: [PromptPayload, ComfyPromptResult];
  submitStart: [{ total: number }, TransferRef];
  submitFinish: [TransferRef, ComfyPromptResult];
  delete: [{ ids: string[] }, Ack];
  interrupt: [{ promptId: string }, Ack];
  media: [{ file: ComfyMediaRef }, TransferDescriptor];
  read: [TransferRef & { offset: number }, TransferChunk];
  uploadStart: [{ total: number; filename: string }, TransferRef];
  uploadChunk: [TransferRef & { offset: number; data: string }, { nextOffset: number }];
  uploadFinish: [TransferRef, ComfyUploadResult];
  cancelTransfer: [TransferRef, Ack];
};

type Action = keyof RpcMap;
export type ComfyRequest = { [A in Action]: { action: A; baseUrl?: string } & RpcMap[A][0] }[Action];
export type ComfyReply<A extends Action = Action> = RpcMap[A][1];

type ProgressEvent = {
  sequence: number;
  kind: ComfyEvent['type'];
  promptId: string;
  nodeId: string | null;
  value: number | null;
  max: number | null;
  message: string | null;
};

interface ProgressSession {
  id: string;
  revision: number;
  cursor: number;
  expires: number;
  retryAt: number;
  events: ProgressEvent[];
  promptId: string | null;
  connection: ProgressConnection;
  connectStarted: number;
  disconnect?: () => void;
  socket?: ReturnType<ComfyClient['events']>;
}

type TransferMode = { direction: 'read' }
  | { direction: 'write'; kind: 'image'; filename: string; offset: number }
  | { direction: 'write'; kind: 'prompt'; offset: number };
type TransferData = { owner: string; baseUrl: string; bytes: Buffer; expires: number };
type Transfer = TransferData & TransferMode;
type WriteTransfer = Extract<Transfer, { direction: 'write' }>;
type ImageTransfer = Extract<WriteTransfer, { kind: 'image' }>;

type ClientFactory = (options: ComfyClientOptions) => ComfyClient;
type HandlerOptions = { createClient?: ClientFactory; now?: () => number };
export type WorkerHost = {
  panels: {
    handle(name: 'comfy', handler: (input: unknown, context?: PanelContext) => Promise<ComfyReply>): unknown;
    handle(name: 'editing-assistant', handler: (input: unknown, context?: PanelContext) => Promise<EditPlan>): unknown;
  };
};

const DEFAULT_URL = 'http://127.0.0.1:8188';
const READ_CHUNK = 192 * 1024;
// A 45 KiB binary chunk leaves room for the JSON envelope in Orca's 64 KiB input limit.
const WRITE_CHUNK = 45 * 1024;
const MAX_TRANSFER = 32 * 1024 * 1024;
const MAX_BUFFERED = 96 * 1024 * 1024;
const MAX_TRANSFERS = 12;
const TRANSFER_TTL = 2 * 60 * 1000;
const QUEUE_LIMIT = 30;
const HISTORY_LIMIT = 20;
const MEDIA_LIMIT = 24;
const MODEL_PAGE_SIZE = 100;
const MODEL_PAGE_BYTES = 512 * 1024;
const TEMPLATE_LIMIT = 200;
const PROGRESS_LIMIT = 8;
const PROGRESS_TTL = 45_000;
const PROGRESS_BUFFER = 100;
const PROGRESS_BACKOFF = 2_000;
const PROGRESS_CONNECT_TIMEOUT = 10_000;
const PROGRESS_KINDS = new Set([
  'execution_start', 'execution_cached', 'executing', 'progress', 'executed',
  'execution_interrupted', 'execution_error', 'execution_success',
]);
const TERMINAL_PROGRESS = new Set(['execution_interrupted', 'execution_error', 'execution_success']);

function workerError(message: string, code: 'invalid_params' | 'conflict' = 'invalid_params') {
  return Object.assign(new Error(message), { code });
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function mediaReference(value: unknown): ComfyMediaRef {
  if (!isRecord(value) || typeof value.filename !== 'string') throw workerError('Select a media file.');
  const { filename, subfolder, type } = value;
  if (subfolder !== undefined && typeof subfolder !== 'string') throw workerError('The media folder is invalid.');
  if (type !== undefined && type !== 'input' && type !== 'output' && type !== 'temp') {
    throw workerError('The media storage type is invalid.');
  }
  return { filename, subfolder, type };
}

function mediaFrom(outputs: unknown): ComfyMediaRef[] {
  if (!isRecord(outputs)) return [];
  const files = new Map<string, ComfyMediaRef>();
  for (const channels of Object.values(outputs)) {
    if (!isRecord(channels)) continue;
    for (const channel of ['images', 'gifs', 'videos']) {
      const entries = channels[channel];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries as unknown[]) {
        if (!isRecord(entry) || typeof entry.filename !== 'string') continue;
        const file: ComfyMediaRef = {
          filename: entry.filename,
          subfolder: typeof entry.subfolder === 'string' ? entry.subfolder : '',
          type: entry.type === 'temp' ? 'temp' : 'output',
        };
        files.set(JSON.stringify(file), file);
        if (files.size === MEDIA_LIMIT) return [...files.values()];
      }
    }
  }
  return [...files.values()];
}

function queueEntries(entries: unknown): JobRef[] {
  if (!Array.isArray(entries)) return [];
  const jobs: JobRef[] = [];
  for (const entry of entries.slice(0, QUEUE_LIMIT) as unknown[]) {
    if (Array.isArray(entry) && typeof entry[1] === 'string') {
      jobs.push({ id: entry[1], number: finiteNumber(entry[0]) });
    }
  }
  return jobs;
}

function historyEntries(history: unknown): HistoryItem[] {
  if (!isRecord(history)) return [];
  const entries = Object.entries(history).reverse().slice(0, HISTORY_LIMIT);
  return entries.map(([id, entry]) => {
    const job = isRecord(entry) ? entry : {};
    const status = isRecord(job.status) ? job.status : {};
    const messages: unknown[] = Array.isArray(status.messages) ? status.messages : [];
    const error = messages.findLast((item) => Array.isArray(item) && item[0] === 'execution_error');
    const info: unknown = Array.isArray(error) ? error[1] : undefined;
    const message = isRecord(info) ? info.exception_message : undefined;
    return {
      id,
      number: Array.isArray(job.prompt) ? finiteNumber(job.prompt[0]) : null,
      status: typeof status.status_str === 'string' && status.status_str ? status.status_str : 'unknown',
      message: typeof message === 'string' ? message.slice(0, 1500) : '',
      media: mediaFrom(job.outputs),
    };
  });
}

function boundedText(value: unknown) {
  return typeof value === 'string' ? value.slice(0, 400) : null;
}

function progressEvent(session: ProgressSession, packet: ComfyEvent) {
  const kind = packet?.type;
  const data = packet?.data;
  if (!PROGRESS_KINDS.has(kind) || !data || typeof data !== 'object') return;

  const promptId = boundedText(data.prompt_id) ?? session.promptId;
  if (!promptId) return;
  if (kind === 'execution_start' || kind === 'executing') session.promptId = promptId;
  if (TERMINAL_PROGRESS.has(kind) && session.promptId === promptId) session.promptId = null;

  const node = data.node ?? data.node_id;
  const event: ProgressEvent = {
    sequence: ++session.cursor,
    kind,
    promptId,
    nodeId: typeof node === 'number' ? String(node) : boundedText(node),
    value: finiteNumber(data.value),
    max: finiteNumber(data.max),
    message: boundedText(data.exception_message),
  };
  if (session.events.length === PROGRESS_BUFFER) session.events.shift();
  session.events.push(event);
}

function createProgressSessions(now: () => number) {
  const sessions = new Map<string, ProgressSession>();
  let expiryTimer: ReturnType<typeof setInterval> | undefined;

  function stopSession(key: string, session: ProgressSession) {
    sessions.delete(key);
    session.revision += 1;
    session.socket?.close();
    if (!sessions.size && expiryTimer) {
      clearInterval(expiryTimer);
      expiryTimer = undefined;
    }
  }

  function expire() {
    const time = now();
    for (const [key, session] of sessions) {
      if (session.expires <= time) stopSession(key, session);
    }
  }

  function connect(session: ProgressSession, client: ComfyClient, clientId: string) {
    session.connection = 'connecting';
    session.connectStarted = now();
    const revision = ++session.revision;
    const current = () => revision === session.revision;
    const disconnected = () => {
      if (!current()) return;
      session.revision += 1;
      const socket = session.socket;
      session.socket = undefined;
      session.connection = 'disconnected';
      session.retryAt = now() + PROGRESS_BACKOFF;
      socket?.close();
    };
    session.disconnect = disconnected;
    try {
      const socket = client.events({
        clientId,
        onOpen: () => { if (current()) session.connection = 'connected'; },
        onEvent: (event) => { if (current()) progressEvent(session, event); },
        onClose: disconnected,
        onError: disconnected,
      });
      if (current()) session.socket = socket;
      else socket?.close();
    } catch {
      disconnected();
    }
  }

  function request(
    action: 'progress' | 'progressStop', input: Fields, client: ComfyClient, owner: string, baseUrl: string,
  ): ProgressSnapshot | Ack {
    const { clientId } = input;
    if (typeof clientId !== 'string' || !/^[a-z\d][a-z\d_-]{0,127}$/i.test(clientId)) {
      throw workerError('The ComfyUI progress client ID is invalid.');
    }
    const key = JSON.stringify([owner, baseUrl, clientId]);
    expire();
    let session = sessions.get(key);
    if (action === 'progressStop') {
      if (session) stopSession(key, session);
      return { ok: true };
    }

    if (!session) {
      if (sessions.size >= PROGRESS_LIMIT) throw workerError('Too many active progress panels.', 'conflict');
      session = {
        id: randomUUID(), revision: 0, cursor: 0, expires: 0, retryAt: 0, connectStarted: 0,
        events: [], promptId: null, connection: 'disconnected',
      };
      sessions.set(key, session);
      if (!expiryTimer) {
        expiryTimer = setInterval(expire, 5_000);
        expiryTimer.unref?.();
      }
    }

    const time = now();
    session.expires = time + PROGRESS_TTL;
    if (session.connection === 'connecting' && time - session.connectStarted >= PROGRESS_CONNECT_TIMEOUT) {
      session.disconnect?.();
    }
    if (session.connection === 'disconnected' && time >= session.retryAt) connect(session, client, clientId);
    const cursor = input.sessionId === session.id && typeof input.cursor === 'number' && Number.isSafeInteger(input.cursor) &&
      input.cursor >= 0 && input.cursor <= session.cursor ? input.cursor : 0;
    return {
      connection: session.connection,
      sessionId: session.id,
      cursor: session.cursor,
      events: session.events.filter((event) => event.sequence > cursor),
    };
  }

  return {
    request,
    dispose() {
      for (const [key, session] of sessions) stopSession(key, session);
    },
  };
}

function templateEntries(modules: unknown): TemplateRef[] {
  const result: TemplateRef[] = [];
  if (!isRecord(modules)) return result;
  for (const [module, names] of Object.entries(modules)) {
    if (!Array.isArray(names) || module.length > 255) continue;
    for (const name of names) {
      if (typeof name !== 'string' || name.length > 255) continue;
      result.push({ module, name });
      if (result.length === TEMPLATE_LIMIT) return result;
    }
  }
  return result;
}

function modelPage(models: string[], offset: number): ComfyReply<'models'> {
  const eligible = models.filter((name) => name.length <= 4096);
  const items: string[] = [];
  let bytes = 0;
  let next = offset;
  for (const item of eligible.slice(offset, offset + MODEL_PAGE_SIZE)) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > MODEL_PAGE_BYTES) break;
    items.push(item);
    next += 1;
  }
  return { items, total: eligible.length, nextOffset: next < eligible.length ? next : null };
}

function parseChunk(data: unknown) {
  if (typeof data !== 'string' || data.length > WRITE_CHUNK * 4 / 3 || data.length % 4 !== 0) {
    throw workerError('Invalid transfer chunk.');
  }
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.toString('base64') !== data) {
    throw workerError('Invalid base64 transfer chunk.');
  }
  return bytes;
}

async function submitPrompt(client: ComfyClient, input: Fields, options: RequestOptions) {
  const { prompt, clientId, workflow } = input;
  if (!isRecord(prompt)) throw workerError('Enter a workflow prompt object.');
  if (clientId !== undefined && typeof clientId !== 'string') throw workerError('The ComfyUI client ID is invalid.');
  if (workflow !== undefined && !isRecord(workflow)) throw workerError('Workflow metadata must be a JSON object.');
  try {
    return await client.submit(prompt, { ...options, clientId, workflow });
  } catch (error) {
    if (!(error instanceof Error) || !('details' in error) || !isRecord(error.details)) throw error;
    const nodes = error.details.nodeErrors;
    if (!Array.isArray(nodes) || !nodes.length) throw error;

    // Orca delivers the worker error's message to the frame, so include rejected fields here.
    const messages = (nodes.slice(0, 4) as unknown[]).flatMap((node) => {
      if (!isRecord(node) || typeof node.message !== 'string') return [];
      const location = typeof node.nodeId === 'string' && node.nodeId ? `Node ${node.nodeId}: ` : '';
      const detail = typeof node.detail === 'string' && node.detail ? ` (${node.detail})` : '';
      return [`${location}${node.message}${detail}`];
    });
    if (!messages.length) throw error;
    throw workerError(`${error.message}\n${messages.join('\n')}`.slice(0, 2000));
  }
}

export function createComfyHandler({ createClient = createComfyClient, now = Date.now }: HandlerOptions = {}) {
  const transfers = new Map<string, Transfer>();
  const progress = createProgressSessions(now);
  let loading = 0;

  function purgeExpired() {
    for (const [id, transfer] of transfers) {
      if (transfer.expires <= now()) transfers.delete(id);
    }
  }

  function reserve(total: unknown): asserts total is number {
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > MAX_TRANSFER) {
      throw workerError('Files and node catalogs must be between 1 byte and 32 MiB.');
    }
    let buffered = 0;
    for (const transfer of transfers.values()) buffered += transfer.bytes.length;
    if (buffered + total > MAX_BUFFERED || transfers.size >= MAX_TRANSFERS) {
      throw workerError('The transfer buffer is full. Close unused previews and try again.', 'conflict');
    }
  }

  function keep(owner: string, baseUrl: string, bytes: Buffer, options: TransferMode) {
    const transferId = randomUUID();
    transfers.set(transferId, { owner, baseUrl, bytes, expires: now() + TRANSFER_TTL, ...options });
    return transferId;
  }

  function getTransfer(transferId: unknown, owner: string, baseUrl: string, direction: 'write'): WriteTransfer;
  function getTransfer(transferId: unknown, owner: string, baseUrl: string, direction?: 'read'): Transfer;
  function getTransfer(transferId: unknown, owner: string, baseUrl: string, direction?: Transfer['direction']): Transfer {
    const transfer = typeof transferId === 'string' ? transfers.get(transferId) : undefined;
    if (!transfer || transfer.owner !== owner || transfer.baseUrl !== baseUrl ||
        (direction && transfer.direction !== direction)) {
      throw workerError('Transfer expired or is unavailable. Start the transfer again.');
    }
    transfer.expires = now() + TRANSFER_TTL;
    return transfer;
  }

  function offer(owner: string, baseUrl: string, bytes: Buffer, contentType: string): TransferDescriptor {
    reserve(bytes.length);
    return {
      transferId: keep(owner, baseUrl, bytes, { direction: 'read' }),
      total: bytes.length,
      contentType,
    };
  }

  function finish(transferId: unknown, owner: string, baseUrl: string, kind: 'image'): ImageTransfer;
  function finish(transferId: unknown, owner: string, baseUrl: string, kind: 'prompt'): WriteTransfer;
  function finish(transferId: unknown, owner: string, baseUrl: string, kind: WriteTransfer['kind']): WriteTransfer {
    if (typeof transferId !== 'string') throw workerError('Transfer expired or is unavailable. Start the transfer again.');
    const transfer = getTransfer(transferId, owner, baseUrl, 'write');
    if (transfer.kind !== kind) throw workerError('Transfer cannot be used for this action.');
    if (transfer.offset !== transfer.bytes.length) throw workerError('Upload has not finished transferring.');
    // Consume before awaiting network I/O, so repeated requests cannot submit twice.
    transfers.delete(transferId);
    return transfer;
  }

  async function download<T>(work: () => Promise<T>): Promise<T> {
    if (loading >= 3) throw workerError('Three transfers are loading. Try again shortly.', 'conflict');
    loading += 1;
    try {
      return await work();
    } finally {
      loading -= 1;
    }
  }

  function handleComfy<R extends ComfyRequest>(input: R, context?: PanelContext): Promise<ComfyReply<R['action']>>;
  function handleComfy(input: unknown, context?: PanelContext): Promise<ComfyReply>;
  async function handleComfy(input: unknown, { panel, signal }: PanelContext = {}): Promise<ComfyReply> {
    if (!isRecord(input) || typeof input.action !== 'string') {
      throw workerError('A ComfyUI action is required.');
    }
    purgeExpired();

    const { action, transferId } = input;
    const baseUrl = input.baseUrl ?? DEFAULT_URL;
    if (typeof baseUrl !== 'string') throw workerError('Enter a local ComfyUI HTTP URL.');
    const owner = panel?.id ?? 'development';
    const client = createClient({ baseUrl, maxMediaBytes: MAX_TRANSFER });
    const options = { signal };

    switch (action) {
      case 'connect':
        return download(async () => {
          const [stats, catalog] = await Promise.all([client.stats(options), client.objectInfo(options)]);
          const bytes = Buffer.from(JSON.stringify(catalog), 'utf8');
          return { stats, catalog: offer(owner, baseUrl, bytes, 'application/json') };
        });
      case 'queue': {
        const [queue, history] = await Promise.all([
          client.queue(options),
          client.history(undefined, { ...options, maxItems: HISTORY_LIMIT }),
        ]);
        return {
          running: queueEntries(queue?.queue_running),
          pending: queueEntries(queue?.queue_pending),
          history: historyEntries(history),
        };
      }
      case 'library': {
        const [folders, templates, embeddings] = await Promise.all([
          client.modelFolders(options),
          client.workflowTemplates(options).catch(() => ({})),
          client.embeddings(options).catch(() => []),
        ]);
        return {
          folders: folders.filter((folder) => folder.length <= 255).slice(0, 100),
          templates: templateEntries(templates),
          embeddings: embeddings.length,
        };
      }
      case 'models': {
        const offset = input.offset ?? 0;
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
          throw workerError('Invalid model list offset.');
        }
        if (typeof input.folder !== 'string') throw workerError('Select a model folder.');
        const models = await client.models(input.folder, options);
        return modelPage(models, offset);
      }
      case 'template': {
        const { module, name } = input;
        if (typeof module !== 'string' || typeof name !== 'string') throw workerError('Select a workflow template.');
        return download(async () => {
          const workflow = await client.workflowTemplate(module, name, options);
          return offer(owner, baseUrl, Buffer.from(JSON.stringify(workflow)), 'application/json');
        });
      }
      case 'progress':
      case 'progressStop':
        return progress.request(action, input, client, owner, baseUrl);
      case 'submit':
        return submitPrompt(client, input, options);
      case 'submitStart': {
        const { total } = input;
        reserve(total);
        return { transferId: keep(owner, baseUrl, Buffer.alloc(total), {
          direction: 'write', kind: 'prompt', offset: 0,
        }) };
      }
      case 'submitFinish': {
        const transfer = finish(transferId, owner, baseUrl, 'prompt');
        let prompt: unknown;
        try {
          prompt = JSON.parse(transfer.bytes.toString('utf8'));
        } catch {
          throw workerError('The uploaded prompt is not valid JSON.');
        }
        if (!isRecord(prompt)) {
          throw workerError('The uploaded prompt must be a JSON object.');
        }
        return submitPrompt(client, prompt, options);
      }
      case 'delete': {
        const { ids } = input;
        if (!Array.isArray(ids) || !ids.every((value: unknown): value is string => typeof value === 'string')) {
          throw workerError('Select pending jobs to remove.');
        }
        await client.deleteQueue(ids, options);
        return { ok: true };
      }
      case 'interrupt':
        if (typeof input.promptId !== 'string' || !input.promptId) {
          throw workerError('Select the running job to interrupt.');
        }
        await client.interrupt({ ...options, promptId: input.promptId });
        return { ok: true };
      case 'media': {
        const file = mediaReference(input.file);
        return download(async () => {
          const { bytes, contentType } = await client.view(file, options);
          const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          return offer(owner, baseUrl, buffer, contentType);
        });
      }
      case 'read': {
        const { bytes } = getTransfer(transferId, owner, baseUrl, 'read');
        const { offset } = input;
        if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
          throw workerError('Invalid download offset.');
        }
        const nextOffset = Math.min(offset + READ_CHUNK, bytes.length);
        return { offset, nextOffset, done: nextOffset === bytes.length, data: bytes.toString('base64', offset, nextOffset) };
      }
      case 'uploadStart': {
        const { total, filename } = input;
        if (typeof filename !== 'string' || !filename.trim() || filename.length > 255 ||
            filename === '.' || filename === '..' || /[/\\\x00-\x1f]/.test(filename)) {
          throw workerError('Choose an image with a valid filename.');
        }
        reserve(total);
        return { transferId: keep(owner, baseUrl, Buffer.alloc(total), {
          direction: 'write', kind: 'image', filename, offset: 0,
        }) };
      }
      case 'uploadChunk': {
        const transfer = getTransfer(transferId, owner, baseUrl, 'write');
        const chunk = parseChunk(input.data);
        const { offset } = input;
        if (offset !== transfer.offset || offset + chunk.length > transfer.bytes.length) {
          throw workerError('Upload chunk is out of order or exceeds the file size.');
        }
        chunk.copy(transfer.bytes, offset);
        transfer.offset += chunk.length;
        return { nextOffset: transfer.offset };
      }
      case 'uploadFinish': {
        const transfer = finish(transferId, owner, baseUrl, 'image');
        return client.uploadImage(transfer.bytes, { ...options, filename: transfer.filename });
      }
      case 'cancelTransfer':
        if (typeof transferId !== 'string') throw workerError('Transfer expired or is unavailable. Start the transfer again.');
        getTransfer(transferId, owner, baseUrl);
        transfers.delete(transferId);
        return { ok: true };
      default:
        throw workerError(`Unknown ComfyUI action: ${action.slice(0, 40)}.`);
    }
  }

  handleComfy.dispose = () => {
    progress.dispose();
    transfers.clear();
  };
  return handleComfy;
}

let activeHandler: ReturnType<typeof createComfyHandler> | undefined;
let activeAssistant: ReturnType<typeof createAssistantHandler> | undefined;

export default function activate(orca: WorkerHost) {
  deactivate();
  activeHandler = createComfyHandler();
  activeAssistant = createAssistantHandler();
  orca.panels.handle('comfy', activeHandler);
  orca.panels.handle('editing-assistant', activeAssistant);
}

export function deactivate() {
  activeHandler?.dispose();
  activeHandler = undefined;
  activeAssistant?.dispose();
  activeAssistant = undefined;
}
