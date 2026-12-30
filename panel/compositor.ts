import { duration, segments } from '../src/timeline.ts';
import type { Project, Source } from '../src/timeline.ts';
import { muxVp8 } from '../src/webm.ts';
import type { VP8Sample } from '../src/webm.ts';

export type Asset = {
  source: Source;
  url: string;
  element: HTMLImageElement | HTMLVideoElement | HTMLAudioElement;
};

const dimensions: Record<Project['aspect'], [number, number]> = {
  '16:9': [1280, 720],
  '9:16': [720, 1280],
  '1:1': [1080, 1080],
};

export function clock(seconds: number): string {
  const frames = Math.max(0, Math.floor(seconds * 24));
  return [Math.floor(frames / 1440), Math.floor(frames / 24) % 60, frames % 24]
    .map((part) => String(part).padStart(2, '0')).join(':');
}

function ready(media: HTMLMediaElement): Promise<void> {
  if (media.readyState >= 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Timed out reading this media file.')), 10_000);
    function finish(error?: Error) {
      clearTimeout(timeout);
      media.removeEventListener('loadedmetadata', loaded);
      media.removeEventListener('error', failed);
      if (error) reject(error);
      else resolve();
    }
    const loaded = () => finish();
    const failed = () => finish(new Error('This media could not be decoded by the Orca player.'));
    media.addEventListener('loadedmetadata', loaded);
    media.addEventListener('error', failed);
  });
}

export async function inspectAsset(id: string, name: string, kind: Source['kind'], url: string): Promise<Asset> {
  if (kind === 'image') {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { source: { id, name, kind, duration: 3600 }, url, element: image };
  }
  const element = document.createElement(kind);
  element.preload = 'auto';
  if (element instanceof HTMLVideoElement) element.playsInline = true;
  element.src = url;
  await ready(element);
  if (!Number.isFinite(element.duration) || element.duration <= 0) {
    throw new Error('The file does not have a finite media duration.');
  }
  return { source: { id, name, kind, duration: element.duration }, url, element };
}

type AudioRoute = { level: GainNode; media: MediaElementAudioSourceNode };

export class Compositor {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly assets: Map<string, Asset>;
  private readonly changed: (time: number, running: boolean) => void;
  private audio?: AudioContext;
  private monitor?: GainNode;
  private destination?: MediaStreamAudioDestinationNode;
  private readonly routes = new WeakMap<HTMLMediaElement, AudioRoute>();
  private readonly audioClips = new Map<string, { asset: Asset; element: HTMLAudioElement }>();
  private readonly videoClips = new Map<string, { asset: Asset; element: HTMLVideoElement }>();
  private ticker?: ReturnType<typeof setInterval>;
  private capture?: CanvasCaptureMediaStreamTrack;
  private playing = false;
  private startingAt = 0;
  private initialTime = 0;
  private playTime = 0;
  private project: Project;
  private pending?: MediaRecorder;

  constructor(canvas: HTMLCanvasElement, assets: Map<string, Asset>, project: Project, changed: (time: number, running: boolean) => void) {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Orca could not initialize the video canvas.');
    this.canvas = canvas;
    this.context = context;
    this.assets = assets;
    this.project = project;
    this.changed = changed;
  }

  get time(): number { return this.playTime; }
  get running(): boolean { return this.playing; }

  update(project: Project): void {
    this.pause();
    this.project = project;
    const clips = new Set(project.clips.map((clip) => clip.id));
    const audio = new Set(project.audio.map((clip) => clip.id));
    for (const [id, state] of this.audioClips) {
      if (!audio.has(id)) this.disposeMedia(this.audioClips, id, state.element);
    }
    for (const [id, state] of this.videoClips) {
      if (!clips.has(id)) this.disposeMedia(this.videoClips, id, state.element);
    }
    this.seek(this.time);
  }

  private disposeMedia<T>(map: Map<string, T>, id: string, element: HTMLMediaElement): void {
    element.pause();
    const route = this.routes.get(element);
    route?.media.disconnect();
    route?.level.disconnect();
    element.removeAttribute('src');
    element.load();
    map.delete(id);
  }

  seek(seconds: number): void {
    this.playTime = Math.min(Math.max(seconds, 0), duration(this.project));
    if (this.playing) {
      this.startingAt = performance.now();
      this.initialTime = this.playTime;
    }
    this.draw(this.playTime, true);
    this.changed(this.playTime, this.playing);
  }

  async play(): Promise<void> {
    if (this.playing || !duration(this.project)) return;
    await this.audioReady();
    if (this.playTime >= duration(this.project)) this.playTime = 0;
    const active = this.visualAt(this.playTime);
    if (active?.element instanceof HTMLVideoElement) await ready(active.element);
    this.startClock();
  }

  private startClock(): void {
    this.playing = true;
    this.startingAt = performance.now();
    this.initialTime = this.playTime;
    this.draw(this.playTime, true);
    this.changed(this.playTime, true);
    this.capture?.requestFrame();
    this.ticker = setInterval(() => this.frame(performance.now()), 1000 / 24);
  }

  pause(): void {
    clearInterval(this.ticker);
    this.ticker = undefined;
    this.playing = false;
    for (const entry of [...this.videoClips.values(), ...this.audioClips.values()]) entry.element.pause();
    this.changed(this.playTime, false);
  }

  private frame = (now: number): void => {
    if (!this.playing) return;
    const end = duration(this.project);
    this.playTime = Math.min(end, this.initialTime + (now - this.startingAt) / 1000);
    if (this.playTime >= end) {
      if (this.pending?.state === 'recording') this.pending.stop();
      this.pause();
      this.draw(end);
      return;
    }
    this.draw(this.playTime);
    this.changed(this.playTime, true);
    this.capture?.requestFrame();
  };

  private audioReady(): Promise<void> {
    if (!this.audio) {
      this.audio = new AudioContext();
      this.destination = this.audio.createMediaStreamDestination();
      this.monitor = this.audio.createGain();
      this.monitor.connect(this.audio.destination);
    }
    return this.audio.resume();
  }

  private gain(media: HTMLMediaElement, value: number): void {
    if (!this.audio || !this.monitor || !this.destination) return;
    let route = this.routes.get(media);
    if (!route) {
      route = { level: this.audio.createGain(), media: this.audio.createMediaElementSource(media) };
      route.media.connect(route.level);
      route.level.connect(this.monitor);
      route.level.connect(this.destination);
      this.routes.set(media, route);
    }
    route.level.gain.value = value;
  }

  private video(id: string, asset: Asset): HTMLVideoElement {
    const existing = this.videoClips.get(id);
    if (existing?.asset === asset) return existing.element;
    if (existing) this.disposeMedia(this.videoClips, id, existing.element);
    const element = document.createElement('video');
    element.playsInline = true;
    element.preload = 'auto';
    element.src = asset.url;
    element.addEventListener('seeked', () => { if (!this.playing) this.draw(this.playTime); });
    element.addEventListener('loadeddata', () => { if (!this.playing) this.draw(this.playTime); });
    this.videoClips.set(id, { asset, element });
    return element;
  }

  private audioFor(id: string, asset: Asset): HTMLAudioElement {
    const existing = this.audioClips.get(id);
    if (existing?.asset === asset) return existing.element;
    if (existing) this.disposeMedia(this.audioClips, id, existing.element);
    const element = new Audio(asset.url);
    element.preload = 'auto';
    this.audioClips.set(id, { asset, element });
    return element;
  }

  private sync(media: HTMLMediaElement, time: number, force: boolean): void {
    if (media.readyState >= 1 && (force || Math.abs(media.currentTime - time) > (this.playing ? .24 : .05))) {
      const seekTo = Math.max(0, Math.min(time, media.duration - .015));
      if (Math.abs(seekTo - media.currentTime) > .01) media.currentTime = seekTo;
    }
    if (this.playing && media.paused) void media.play().catch(() => {});
  }

  private visualAt(time: number): { element: HTMLImageElement | HTMLVideoElement; time: number; demo: boolean } | null {
    const visual = segments(this.project);
    const videoEnd = visual.at(-1)?.end ?? 0;
    const t = time === videoEnd && time === duration(this.project) ? Math.max(0, time - .01) : time;
    const active = visual.find((item) => t >= item.start && t < item.end);
    if (!active) return null;
    const asset = this.assets.get(active.clip.sourceId);
    if (!asset) return null;
    const elapsed = t - active.start + active.clip.in;
    if (asset.element instanceof HTMLImageElement) return { element: asset.element, time: elapsed, demo: asset.source.id === 'demo-horizon' };
    return { element: this.video(active.clip.id, asset), time: elapsed, demo: false };
  }

  private draw(time: number, force = false): void {
    const [width, height] = dimensions[this.project.aspect];
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const ctx = this.context;
    ctx.fillStyle = '#0b0a10';
    ctx.fillRect(0, 0, width, height);

    const active = this.visualAt(time);
    const playingAudio = new Set<HTMLMediaElement>();
    if (active?.element instanceof HTMLVideoElement) {
      this.gain(active.element, 1);
      this.sync(active.element, active.time, force);
      playingAudio.add(active.element);
    }
    if (this.playing) {
      for (const clip of this.project.audio) {
        const asset = this.assets.get(clip.sourceId);
        const offset = time - clip.start;
        if (asset && offset >= 0 && offset < clip.out - clip.in) {
          const media = this.audioFor(clip.id, asset);
          this.gain(media, clip.gain);
          this.sync(media, offset + clip.in, force);
          playingAudio.add(media);
        }
      }
    }
    for (const { element } of [...this.audioClips.values(), ...this.videoClips.values()]) {
      if (!playingAudio.has(element) && !element.paused) element.pause();
    }
    if (active) {
      const element = active.element;
      const [w, h] = element instanceof HTMLImageElement
        ? [element.naturalWidth, element.naturalHeight]
        : [element.videoWidth, element.videoHeight];
      if (w && h && (!(element instanceof HTMLVideoElement) || element.readyState >= 2)) {
        const fit = Math.min(width / w, height / h);
        const scale = active.demo ? fit * (1 + Math.min(.055, active.time * .008)) : fit;
        ctx.drawImage(element, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
      }
    }
    const titles = this.project.titles.filter((item) => time >= item.start && time < item.end);
    if (titles.length) {
      const fontSize = Math.round(Math.min(width, height) * .061);
      ctx.font = `650 ${fontSize}px system-ui`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.lineJoin = 'round';
      titles.forEach((title, index) => {
        const y = height * .9 - index * fontSize * 1.3;
        ctx.lineWidth = fontSize * .095;
        ctx.strokeStyle = '#000b';
        ctx.fillStyle = '#fff';
        ctx.strokeText(title.text, width / 2, y, width * .86);
        ctx.fillText(title.text, width / 2, y, width * .86);
      });
    }
  }

  private async encodeStills(length: number): Promise<Blob | null> {
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined' ||
        this.project.audio.length || this.project.clips.some((clip) => this.assets.get(clip.sourceId)?.source.kind !== 'image')) return null;
    const fps = 24;
    const [width, height] = dimensions[this.project.aspect];
    const config: VideoEncoderConfig = { codec: 'vp8', width, height, framerate: fps, bitrate: 2_000_000, latencyMode: 'realtime' };
    const support = await VideoEncoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (!support.supported) return null;
    const samples: VP8Sample[] = [];
    let encodingError: Error | undefined;
    let bytes = 0;
    const encoder = new VideoEncoder({
      output(chunk) {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        bytes += data.length;
        samples.push({ timestamp: chunk.timestamp, key: chunk.type === 'key', bytes: data });
      },
      error(error) { encodingError = error; },
    });
    try {
      encoder.configure(config);
      const count = Math.ceil(length * fps);
      for (let i = 0; i < count; i++) {
        const time = i / fps;
        this.draw(time);
        const frame = new VideoFrame(this.canvas, { timestamp: Math.round(time * 1e6), duration: Math.round(1e6 / fps) });
        try { encoder.encode(frame, { keyFrame: i % (2 * fps) === 0 }); }
        finally { frame.close(); }
        this.playTime = time;
        if (i % 16 === 15) {
          await encoder.flush();
          if (encodingError) throw encodingError;
          if (bytes > 63 * 1024 * 1024) throw new Error('The encoded video exceeds the Orca 64 MiB save limit.');
          this.changed(time, true);
        }
      }
      await encoder.flush();
      if (encodingError) throw encodingError;
      if (samples.length !== count) throw new Error('The encoder omitted frames from the timeline.');
      const output = muxVp8(samples, width, height, length, fps);
      if (output.size > 64 * 1024 * 1024) throw new Error('The encoded video exceeds the Orca 64 MiB save limit.');
      return output;
    } finally {
      if (encoder.state !== 'closed') encoder.close();
      this.seek(0);
    }
  }

  async record(): Promise<Blob> {
    if (this.pending) throw new Error('An export is already in progress.');
    const length = duration(this.project);
    if (!length || length > 180) throw new Error('Choose a timeline between 0 and 180 seconds for export.');
    const mediaClips = [...this.project.clips, ...this.project.audio];
    const missing = mediaClips.some((clip) => !this.assets.has(clip.sourceId));
    if (missing) throw new Error('Relink all used media before exporting.');
    this.pause();
    this.seek(0);
    const exact = await this.encodeStills(length);
    if (exact) return exact;
    if (!globalThis.MediaRecorder) throw new Error('Video encoding is unavailable in this Orca build.');
    await this.audioReady();
    await Promise.all(this.project.clips.flatMap((clip) => {
      const asset = this.assets.get(clip.sourceId);
      return asset?.source.kind === 'video' ? [ready(this.video(clip.id, asset))] : [];
    }));
    const canvasTrack = this.canvas.captureStream(0).getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
    if (!canvasTrack) throw new Error('Orca did not supply a canvas capture track.');
    this.capture = canvasTrack;
    const tracks = [canvasTrack];
    const audioTrack = this.destination?.stream.getAudioTracks()[0];
    const stream = new MediaStream(audioTrack ? [...tracks, audioTrack] : tracks);
    const choices = ['video/mp4;codecs=avc1.42001E,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    const mimeType = choices.find((choice) => MediaRecorder.isTypeSupported(choice));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
      this.pending = recorder;
      const chunks: Blob[] = [];
      const output = new Promise<Blob>((resolve, reject) => {
        recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
        recorder.onerror = () => reject(new Error('Orca could not encode the timeline.'));
        timeout = setTimeout(() => reject(new Error('The video encoder timed out. Keep the editor visible during export.')), (length + 15) * 1000);
        recorder.onstop = () => {
          const blob = new Blob(chunks, { type: recorder.mimeType });
          if (blob.size > 64 * 1024 * 1024) reject(new Error('The encoded video exceeds the Orca 64 MiB save limit.'));
          else if (!blob.size) reject(new Error('The encoder did not return a video.'));
          else resolve(blob);
        };
      });
      if (this.monitor) this.monitor.gain.value = 0;
      recorder.start(300);
      this.startClock();
      const recorded = await output;
      const url = URL.createObjectURL(recorded);
      try {
        const check = document.createElement('video');
        check.preload = 'metadata';
        check.src = url;
        await ready(check).catch(() => {});
        if (Number.isFinite(check.duration) && check.duration < length - .35) {
          throw new Error('The encoder stopped early. Keep the editor visible and try again.');
        }
      } finally { URL.revokeObjectURL(url); }
      return recorded;
    } finally {
      if (this.pending?.state === 'recording') this.pending.stop();
      this.pending = undefined;
      clearTimeout(timeout);
      this.capture = undefined;
      this.pause();
      if (this.monitor) this.monitor.gain.value = 1;
      for (const track of tracks) track.stop();
    }
  }
}
