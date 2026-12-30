/** Options accepted by the Orca plugin request channel. */
export interface PluginRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Subset of the Orca panel host (`globalThis.orca`) used by HorizonUI. */
export interface OrcaHost {
  plugin?: {
    request(channel: string, payload: Record<string, unknown>, options?: PluginRequestOptions): Promise<unknown>;
  };
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
  };
  files?: {
    saveAs(options: { suggestedName: string; mimeType: string; data: string | ArrayBuffer | Uint8Array }): Promise<unknown>;
  };
  document?: {
    session(): Promise<DocumentSession>;
  };
}

/** Live text document session for the custom editor surface. */
export interface DocumentSession {
  readonly readOnly?: boolean;
  readonly value: string;
  change(text: string): void;
  onReplace(listener: (text: string) => void): void;
}

/** Handle describing bytes staged by the worker for chunked download. */
export interface Transfer {
  transferId: string;
  total: number;
  contentType?: string;
}

interface ReadChunk {
  data: string;
  offset: number;
  nextOffset: number;
}

interface UploadReply {
  nextOffset: number;
}

export type RpcParams = Record<string, unknown>;

function allocate(total: number) {
  return new Uint8Array(total);
}

/** Byte buffer type produced by `receive` (backed by a plain ArrayBuffer). */
export type Bytes = ReturnType<typeof allocate>;

export interface Bridge {
  rpc<T = unknown>(action: string, params?: RpcParams, url?: string): Promise<T>;
  receive(transfer: Pick<Transfer, 'total' | 'transferId'>, url?: string): Promise<Bytes>;
  sendTransfer<T = unknown>(start: string, finish: string, bytes: Uint8Array, fields: RpcParams, url?: string): Promise<T>;
}

export function createBridge(host: OrcaHost | undefined, getUrl: () => string): Bridge {
  async function rpc<T = unknown>(action: string, params: RpcParams = {}, url: string = getUrl()): Promise<T> {
    if (!host?.plugin) throw new Error('Open HorizonUI inside Orca to connect to ComfyUI.');
    return await host.plugin.request('comfy', { ...params, action, baseUrl: url }, { timeoutMs: 30_000 }) as T;
  }

  async function receive(transfer: Pick<Transfer, 'total' | 'transferId'>, url: string = getUrl()): Promise<Bytes> {
    const { total, transferId } = transfer;
    if (!Number.isSafeInteger(total) || total < 0 || total > 64 * 1024 * 1024) {
      throw new Error('The engine returned a file beyond the transfer limit.');
    }
    const bytes = allocate(total);
    try {
      for (let offset = 0; offset < total;) {
        const chunk = await rpc<ReadChunk>('read', { transferId, offset }, url);
        const data = Uint8Array.from(atob(chunk.data), (value) => value.charCodeAt(0));
        if (chunk.offset !== offset || chunk.nextOffset !== offset + data.length ||
            data.length === 0 || chunk.nextOffset > total) {
          throw new Error('The engine returned an invalid data chunk.');
        }
        bytes.set(data, offset);
        offset = chunk.nextOffset;
      }
      return bytes;
    } finally {
      await rpc('cancelTransfer', { transferId }, url).catch(() => {});
    }
  }

  const chunkBytes = 45 * 1024;
  async function sendTransfer<T = unknown>(
    start: string, finish: string, bytes: Uint8Array, fields: RpcParams, url: string = getUrl(),
  ): Promise<T> {
    const { transferId } = await rpc<Pick<Transfer, 'transferId'>>(start, { ...fields, total: bytes.length }, url);
    try {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        const chunk = bytes.subarray(offset, offset + chunkBytes);
        const reply = await rpc<UploadReply>('uploadChunk', {
          transferId, offset, data: btoa(String.fromCharCode(...chunk)),
        }, url);
        if (reply.nextOffset !== offset + chunk.length) throw new Error('ComfyUI did not accept the whole chunk.');
      }
      return await rpc<T>(finish, { transferId }, url);
    } finally {
      await rpc('cancelTransfer', { transferId }, url).catch(() => {});
    }
  }
  return { rpc, receive, sendTransfer };
}
