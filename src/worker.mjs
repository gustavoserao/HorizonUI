import { randomUUID } from 'node:crypto';
import { createComfyClient } from './comfy.mjs';

const DEFAULT_URL = 'http://127.0.0.1:8188';
const READ_CHUNK = 48 * 1024;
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

function workerError(message, code = 'invalid_params') {
  return Object.assign(new Error(message), { code });
}

function mediaFrom(outputs) {
  const files = new Map();
  for (const channels of Object.values(outputs ?? {})) {
    for (const channel of ['images', 'gifs', 'videos']) {
      if (!Array.isArray(channels?.[channel])) continue;
      for (const entry of channels[channel]) {
        if (typeof entry?.filename !== 'string') continue;
        const file = {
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

function queueEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.slice(0, QUEUE_LIMIT)
    .filter((entry) => Array.isArray(entry) && typeof entry[1] === 'string')
    .map(([number, id]) => ({ id, number: Number.isFinite(number) ? number : null }));
}

function historyEntries(history) {
  const entries = Object.entries(history ?? {}).reverse().slice(0, HISTORY_LIMIT);
  return entries.map(([id, entry]) => {
    const error = entry?.status?.messages?.findLast?.((item) => item?.[0] === 'execution_error');
    const message = error?.[1]?.exception_message;
    return {
      id,
      number: Number.isFinite(entry?.prompt?.[0]) ? entry.prompt[0] : null,
      status: entry?.status?.status_str || 'unknown',
      message: typeof message === 'string' ? message.slice(0, 1500) : '',
      media: mediaFrom(entry?.outputs),
    };
  });
}

function boundedText(value) {
  return typeof value === 'string' ? value.slice(0, 400) : null;
}

function progressEvent(session, packet) {
  const kind = packet?.type;
  const data = packet?.data;
  if (!PROGRESS_KINDS.has(kind) || !data || typeof data !== 'object') return;

  const promptId = boundedText(data.prompt_id) ?? session.promptId;
  if (!promptId) return;
  if (kind === 'execution_start' || kind === 'executing') session.promptId = promptId;
  if (TERMINAL_PROGRESS.has(kind) && session.promptId === promptId) session.promptId = null;

  const node = data.node ?? data.node_id;
  const event = {
    sequence: ++session.cursor,
    kind,
    promptId,
    nodeId: typeof node === 'number' ? String(node) : boundedText(node),
    value: Number.isFinite(data.value) ? data.value : null,
    max: Number.isFinite(data.max) ? data.max : null,
    message: boundedText(data.exception_message),
  };
  if (session.events.length === PROGRESS_BUFFER) session.events.shift();
  session.events.push(event);
}

function createProgressSessions(now) {
  const sessions = new Map();
  let expiryTimer;

  function stopSession(key, session) {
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

  function connect(session, client, clientId) {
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

  function request(action, input, client, owner, baseUrl) {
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
        id: randomUUID(), revision: 0, cursor: 0, expires: 0, retryAt: 0,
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
      session.disconnect();
    }
    if (session.connection === 'disconnected' && time >= session.retryAt) connect(session, client, clientId);
    const cursor = input.sessionId === session.id && Number.isSafeInteger(input.cursor) &&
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

function templateEntries(modules) {
  const result = [];
  for (const [module, names] of Object.entries(modules ?? {})) {
    if (!Array.isArray(names) || module.length > 255) continue;
    for (const name of names) {
      if (typeof name !== 'string' || name.length > 255) continue;
      result.push({ module, name });
      if (result.length === TEMPLATE_LIMIT) return result;
    }
  }
  return result;
}

function modelPage(models, offset) {
  const eligible = models.filter((name) => name.length <= 4096);
  const items = [];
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

function parseChunk(data) {
  if (typeof data !== 'string' || data.length > WRITE_CHUNK * 4 / 3 || data.length % 4 !== 0) {
    throw workerError('Invalid transfer chunk.');
  }
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.toString('base64') !== data) {
    throw workerError('Invalid base64 transfer chunk.');
  }
  return bytes;
}

async function submitPrompt(client, input, options) {
  try {
    return await client.submit(input.prompt, { ...options, clientId: input.clientId, workflow: input.workflow });
  } catch (error) {
    const nodes = error?.details?.nodeErrors;
    if (!Array.isArray(nodes) || !nodes.length) throw error;

    // Orca delivers the worker error's message to the frame, so include rejected fields here.
    const messages = nodes.slice(0, 4).map(({ nodeId, message, detail }) => {
      const location = nodeId ? `Node ${nodeId}: ` : '';
      return `${location}${message}${detail ? ` (${detail})` : ''}`;
    });
    throw workerError(`${error.message}\n${messages.join('\n')}`.slice(0, 2000));
  }
}

export function createComfyHandler({ createClient = createComfyClient, now = Date.now } = {}) {
  const transfers = new Map();
  const progress = createProgressSessions(now);
  let loading = 0;

  function purgeExpired() {
    for (const [id, transfer] of transfers) {
      if (transfer.expires <= now()) transfers.delete(id);
    }
  }

  function reserve(total) {
    if (!Number.isInteger(total) || total < 1 || total > MAX_TRANSFER) {
      throw workerError('Files and node catalogs must be between 1 byte and 32 MiB.');
    }
    let buffered = 0;
    for (const transfer of transfers.values()) buffered += transfer.bytes.length;
    if (buffered + total > MAX_BUFFERED || transfers.size >= MAX_TRANSFERS) {
      throw workerError('The transfer buffer is full. Close unused previews and try again.', 'conflict');
    }
  }

  function keep(owner, baseUrl, bytes, options) {
    const transferId = randomUUID();
    transfers.set(transferId, { owner, baseUrl, bytes, expires: now() + TRANSFER_TTL, ...options });
    return transferId;
  }

  function getTransfer(transferId, owner, baseUrl, direction) {
    const transfer = transfers.get(transferId);
    if (!transfer || transfer.owner !== owner || transfer.baseUrl !== baseUrl ||
        (direction && transfer.direction !== direction)) {
      throw workerError('Transfer expired or is unavailable. Start the transfer again.');
    }
    transfer.expires = now() + TRANSFER_TTL;
    return transfer;
  }

  function offer(owner, baseUrl, bytes, contentType) {
    reserve(bytes.length);
    return {
      transferId: keep(owner, baseUrl, bytes, { direction: 'read' }),
      total: bytes.length,
      contentType,
    };
  }

  function finish(transferId, owner, baseUrl, kind) {
    const transfer = getTransfer(transferId, owner, baseUrl, 'write');
    if (transfer.kind !== kind) throw workerError('Transfer cannot be used for this action.');
    if (transfer.offset !== transfer.bytes.length) throw workerError('Upload has not finished transferring.');
    // Consume before awaiting network I/O, so repeated requests cannot submit twice.
    transfers.delete(transferId);
    return transfer;
  }

  async function download(work) {
    if (loading >= 3) throw workerError('Three transfers are loading. Try again shortly.', 'conflict');
    loading += 1;
    try {
      return await work();
    } finally {
      loading -= 1;
    }
  }

  async function handleComfy(input, { panel, signal } = {}) {
    if (!input || typeof input !== 'object' || typeof input.action !== 'string') {
      throw workerError('A ComfyUI action is required.');
    }
    purgeExpired();

    const { action, transferId } = input;
    const baseUrl = input.baseUrl ?? DEFAULT_URL;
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
        if (!Number.isSafeInteger(offset) || offset < 0) throw workerError('Invalid model list offset.');
        const models = await client.models(input.folder, options);
        return modelPage(models, offset);
      }
      case 'template':
        return download(async () => {
          const workflow = await client.workflowTemplate(input.module, input.name, options);
          return offer(owner, baseUrl, Buffer.from(JSON.stringify(workflow)), 'application/json');
        });
      case 'progress':
      case 'progressStop':
        return progress.request(action, input, client, owner, baseUrl);
      case 'submit':
        return submitPrompt(client, input, options);
      case 'submitStart': {
        reserve(input.total);
        return { transferId: keep(owner, baseUrl, Buffer.alloc(input.total), {
          direction: 'write', kind: 'prompt', offset: 0,
        }) };
      }
      case 'submitFinish': {
        const transfer = finish(transferId, owner, baseUrl, 'prompt');
        let prompt;
        try {
          prompt = JSON.parse(transfer.bytes.toString('utf8'));
        } catch {
          throw workerError('The uploaded prompt is not valid JSON.');
        }
        if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) {
          throw workerError('The uploaded prompt must be a JSON object.');
        }
        return submitPrompt(client, prompt, options);
      }
      case 'delete':
        await client.deleteQueue(input.ids, options);
        return { ok: true };
      case 'interrupt':
        if (typeof input.promptId !== 'string' || !input.promptId) {
          throw workerError('Select the running job to interrupt.');
        }
        await client.interrupt({ ...options, promptId: input.promptId });
        return { ok: true };
      case 'media':
        return download(async () => {
          const { bytes, contentType } = await client.view(input.file, options);
          const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          return offer(owner, baseUrl, buffer, contentType);
        });
      case 'read': {
        const { bytes } = getTransfer(transferId, owner, baseUrl, 'read');
        const { offset } = input;
        if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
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
        return client.uploadImage(new Blob([transfer.bytes]), { ...options, filename: transfer.filename });
      }
      case 'cancelTransfer':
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

let activeHandler;

export default function activate(orca) {
  activeHandler?.dispose();
  activeHandler = createComfyHandler();
  orca.panels.handle('comfy', activeHandler);
}

export function deactivate() {
  activeHandler?.dispose();
  activeHandler = undefined;
}
