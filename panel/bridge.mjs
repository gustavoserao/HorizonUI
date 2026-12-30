export function createBridge(host, getUrl) {
  async function rpc(action, params = {}, url = getUrl()) {
    if (!host?.plugin) throw new Error('Open HorizonUI inside Orca to connect to ComfyUI.');
    return host.plugin.request('comfy', { ...params, action, baseUrl: url }, { timeoutMs: 30_000 });
  }

  async function receive(transfer, url = getUrl()) {
    const { total, transferId } = transfer;
    if (!Number.isSafeInteger(total) || total < 0 || total > 64 * 1024 * 1024) {
      throw new Error('The engine returned a file beyond the transfer limit.');
    }
    const bytes = new Uint8Array(total);
    try {
      for (let offset = 0; offset < total;) {
        const chunk = await rpc('read', { transferId, offset }, url);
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
  async function sendTransfer(start, finish, bytes, fields, url = getUrl()) {
    const { transferId } = await rpc(start, { ...fields, total: bytes.length }, url);
    try {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        const chunk = bytes.subarray(offset, offset + chunkBytes);
        const reply = await rpc('uploadChunk', { transferId, offset, data: btoa(String.fromCharCode(...chunk)) }, url);
        if (reply.nextOffset !== offset + chunk.length) throw new Error('ComfyUI did not accept the whole chunk.');
      }
      return await rpc(finish, { transferId }, url);
    } finally {
      await rpc('cancelTransfer', { transferId }, url).catch(() => {});
    }
  }
  return { rpc, receive, sendTransfer };
}
