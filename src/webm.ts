/** Minimal finite WebM container for a single VP8 video track. Frames are already encoded. */
export interface VP8Sample {
  timestamp: number;
  key: boolean;
  bytes: Uint8Array<ArrayBuffer>;
}

type Bytes = Uint8Array<ArrayBuffer>;

function integer(value: number, minimumBytes = 1): Bytes {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid video container integer.');
  const result: number[] = [];
  do {
    result.unshift(value % 256);
    value = Math.floor(value / 256);
  } while (value);
  while (result.length < minimumBytes) result.unshift(0);
  return Uint8Array.from(result);
}

function encodedSize(value: number): Bytes {
  let width = 1;
  while (value >= 2 ** (7 * width) - 1) width++;
  return integer(value + 2 ** (7 * width), width);
}

function element(id: number, ...data: Bytes[]): Bytes {
  const key = integer(id);
  const size = data.reduce((length, bytes) => length + bytes.length, 0);
  const length = encodedSize(size);
  const result = new Uint8Array(key.length + length.length + size);
  result.set(key);
  result.set(length, key.length);
  let offset = key.length + length.length;
  for (const bytes of data) {
    result.set(bytes, offset);
    offset += bytes.length;
  }
  return result;
}

const uint = (id: number, value: number) => element(id, integer(value));
const text = (id: number, value: string) => element(id, new TextEncoder().encode(value));

export function muxVp8(samples: VP8Sample[], width: number, height: number, seconds: number, fps: number): Blob {
  if (!samples.length || !samples[0].key || samples[0].timestamp !== 0) {
    throw new Error('The video encoder did not return an opening keyframe.');
  }
  const header = element(0x1a45dfa3, uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8),
    text(0x4282, 'webm'), uint(0x4287, 2), uint(0x4285, 2));
  const duration = new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0, seconds * 1000);
  const info = element(0x1549a966, uint(0x2ad7b1, 1_000_000), element(0x4489, duration),
    text(0x4d80, 'HorizonUI'), text(0x5741, 'HorizonUI'));
  const video = element(0xe0, uint(0xb0, width), uint(0xba, height));
  const tracks = element(0x1654ae6b, element(0xae, uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 1),
    uint(0x23e383, Math.round(1e9 / fps)), text(0x86, 'V_VP8'), video));

  const clusters: Bytes[] = [];
  const cues: Bytes[] = [];
  let blocks: Bytes[] = [];
  let base = 0;
  let last = -1;
  let position = info.length + tracks.length;
  function closeCluster() {
    if (!blocks.length) return;
    const cluster = element(0x1f43b675, uint(0xe7, base), ...blocks);
    clusters.push(cluster);
    cues.push(element(0xbb, uint(0xb3, base), element(0xb7, uint(0xf7, 1), uint(0xf1, position))));
    position += cluster.length;
    blocks = [];
  }

  for (const sample of samples) {
    const ms = Math.round(sample.timestamp / 1000);
    if (ms <= last) throw new Error('Encoded video frames arrived out of time order.');
    last = ms;
    if (sample.key && blocks.length) closeCluster();
    if (!blocks.length) base = ms;
    const relative = ms - base;
    if (relative > 32767) throw new Error('The video encoder did not emit a keyframe soon enough.');
    const block = new Uint8Array(4);
    block[0] = 0x81;
    new DataView(block.buffer).setInt16(1, relative);
    block[3] = sample.key ? 0x80 : 0;
    blocks.push(element(0xa3, block, sample.bytes));
  }
  closeCluster();
  return new Blob([header, element(0x18538067, info, tracks, ...clusters, element(0x1c53bb6b, ...cues))], { type: 'video/webm' });
}
