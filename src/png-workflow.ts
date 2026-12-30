const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const maxMetadataBytes = 8 * 1024 * 1024;
const maxChunks = 100_000;
const maxCandidates = 8;
const textTypes = new Set(['tEXt', 'zTXt', 'iTXt']);

interface MetadataCandidate {
  type: string;
  payload: Uint8Array;
  separator: number;
  checkedBytes: Uint8Array;
  checksum: number;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) {
    crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return crc;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function ascii(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

function metadataCandidates(bytes: Uint8Array): MetadataCandidate[] {
  if (!signature.every((byte, index) => bytes[index] === byte)) {
    throw new Error('This file does not have a valid PNG signature.');
  }

  const candidates: Record<'workflow' | 'prompt', MetadataCandidate[]> = { workflow: [], prompt: [] };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = signature.length;
  let chunkCount = 0;

  while (offset + 12 <= bytes.length) {
    if (++chunkCount > maxChunks) throw new Error('This PNG contains too many chunks to inspect.');
    const length = view.getUint32(offset);
    const start = offset + 8;
    const end = start + length;
    if (length > 0x7fffffff || end + 4 > bytes.length) break;
    const type = ascii(bytes.subarray(offset + 4, start));
    if (chunkCount === 1 && (type !== 'IHDR' || length !== 13)) {
      throw new Error('The PNG image header is missing or invalid.');
    }
    if (type === 'IEND') {
      if (length !== 0) throw new Error('The PNG end chunk is invalid.');
      return [...candidates.workflow, ...candidates.prompt];
    }
    if (textTypes.has(type)) {
      const payload = bytes.subarray(start, end);
      const separator = payload.subarray(0, 80).indexOf(0);
      if (separator > 0) {
        const keyword = ascii(payload.subarray(0, separator));
        if ((keyword === 'workflow' || keyword === 'prompt') && candidates[keyword].length < maxCandidates) {
          candidates[keyword].push({
            type, payload, separator, checkedBytes: bytes.subarray(offset + 4, end), checksum: view.getUint32(end),
          });
        }
      }
    }
    offset = end + 4;
  }
  throw new Error('The PNG is truncated or missing its end chunk.');
}

function tooLarge() {
  return new Error('Embedded workflow metadata exceeds the 8 MiB limit.');
}

async function decompress(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('This runtime cannot decompress embedded PNG workflow metadata.');
  }

  let offset = 0;
  const stream = new ReadableStream<BufferSource>({
    pull(controller) {
      const next = Math.min(offset + 4096, data.length);
      controller.enqueue(new Uint8Array(data.subarray(offset, next)));
      offset = next;
      if (offset === data.length) controller.close();
    },
  });
  const reader = stream.pipeThrough(new DecompressionStream('deflate')).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        throw new Error('Compressed PNG workflow metadata is damaged.');
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxMetadataBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(size);
  offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function latin1(bytes: Uint8Array): string {
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    pieces.push(ascii(bytes.subarray(offset, offset + 4096)));
  }
  return pieces.join('');
}

async function readText({ type, payload, separator, checkedBytes, checksum }: MetadataCandidate): Promise<string> {
  if (payload.length > maxMetadataBytes) throw tooLarge();
  if (crc32(checkedBytes) !== checksum) throw new Error('A PNG workflow text chunk failed its checksum.');
  const headerEnd = separator + 1;
  if (type === 'tEXt') return latin1(payload.subarray(headerEnd));

  if (type === 'zTXt') {
    if (payload[headerEnd] !== 0) throw new Error('The PNG workflow uses an unsupported text compression method.');
    return latin1(await decompress(payload.subarray(headerEnd + 1)));
  }

  const compression = payload[headerEnd];
  const method = payload[headerEnd + 1];
  if (compression !== 0 && (compression !== 1 || method !== 0)) {
    throw new Error('The PNG workflow uses an unsupported international text compression method.');
  }
  const languageEnd = payload.indexOf(0, headerEnd + 2);
  const translationEnd = languageEnd === -1 ? -1 : payload.indexOf(0, languageEnd + 1);
  if (translationEnd === -1) throw new Error('The international PNG workflow text fields are incomplete.');
  const body = payload.subarray(translationEnd + 1);
  const textBytes = compression === 1 ? await decompress(body) : body;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(textBytes);
  } catch {
    throw new Error('The PNG workflow contains invalid UTF-8 text.');
  }
}

export async function readPngWorkflow(data: unknown): Promise<string> {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!(bytes instanceof Uint8Array)) throw new Error('Select a PNG image to import a ComfyUI workflow.');

  const candidates = metadataCandidates(bytes);
  if (!candidates.length) throw new Error('This PNG has no embedded ComfyUI workflow or API prompt.');

  let firstProblem;
  for (const candidate of candidates) {
    try {
      const text = await readText(candidate);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error('The embedded workflow text is not valid JSON.');
      }
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new Error('The embedded workflow JSON must be an object.');
      }
      return text;
    } catch (error) {
      firstProblem ??= error;
    }
  }
  throw firstProblem;
}
