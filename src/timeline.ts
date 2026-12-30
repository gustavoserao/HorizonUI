// HorizonUI timeline model: pure, immutable operations over a serializable Project.

export type MediaKind = 'video' | 'image' | 'audio';

export interface Source {
  id: string;
  name: string;
  kind: MediaKind;
  duration: number;
}

export interface Clip {
  id: string;
  sourceId: string;
  in: number;
  out: number;
}

export interface AudioClip extends Clip {
  start: number;
  gain: number;
}

export interface Title {
  text: string;
  start: number;
  end: number;
}

export interface Project {
  version: 1;
  title: string;
  aspect: '16:9' | '9:16' | '1:1';
  sources: Source[];
  clips: Clip[];
  audio: AudioClip[];
  titles: Title[];
}

export interface Segment {
  clip: Clip;
  start: number;
  end: number;
}

export const MIN_CLIP = 0.05;
export const LIMITS = Object.freeze({
  sources: 500,
  clips: 2000,
  audio: 500,
  titles: 500,
  idLength: 128,
  nameLength: 256,
  textLength: 500,
  maxSeconds: 24 * 60 * 60,
  maxGain: 4,
});

const ASPECTS = ['16:9', '9:16', '1:1'] as const;
const KINDS: readonly MediaKind[] = ['video', 'image', 'audio'];
// Tolerance for floating-point comparisons on time values.
const EPS = 1e-9;

export class TimelineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimelineError';
  }
}

const fail = (message: string): never => {
  throw new TimelineError(message);
};

export function createProject(): Project {
  return { version: 1, title: 'Untitled project', aspect: '16:9', sources: [], clips: [], audio: [], titles: [] };
}

const clipLength = (clip: Clip): number => clip.out - clip.in;

export function segments(project: Project): Array<{ clip: Clip; start: number; end: number }> {
  let cursor = 0;
  return project.clips.map(clip => {
    const start = cursor;
    cursor += clipLength(clip);
    return { clip, start, end: cursor };
  });
}

/**
 * Total timeline length. The video track defines the primary length; audio clips
 * and titles that extend past it lengthen the timeline, rendered over a black tail.
 */
export function duration(project: Project): number {
  let end = project.clips.reduce((sum, clip) => sum + clipLength(clip), 0);
  for (const clip of project.audio) end = Math.max(end, clip.start + clipLength(clip));
  for (const title of project.titles) end = Math.max(end, title.end);
  return end;
}

// ---------------------------------------------------------------------------
// Validation helpers (shared by mutations and parseProject)

function checkId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string.`);
  const id = value as string;
  if (id.length > LIMITS.idLength) fail(`${label} is too long (max ${LIMITS.idLength} characters).`);
  return id;
}

function checkText(value: unknown, label: string, max: number, allowEmpty = true): string {
  if (typeof value !== 'string') fail(`${label} must be a string.`);
  const text = value as string;
  if (!allowEmpty && text.trim() === '') fail(`${label} must not be empty.`);
  if (text.length > max) fail(`${label} is too long (max ${max} characters).`);
  return text;
}

function checkTime(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a finite number of seconds.`);
  const time = value as number;
  if (time < 0) fail(`${label} cannot be negative (got ${time}).`);
  if (time > LIMITS.maxSeconds) fail(`${label} exceeds the ${LIMITS.maxSeconds}s limit.`);
  return time;
}

function checkSource(value: unknown, label = 'Source'): Source {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  const raw = value as Record<string, unknown>;
  const id = checkId(raw.id, `${label} id`);
  const name = checkText(raw.name, `Source "${id}" name`, LIMITS.nameLength);
  if (!KINDS.includes(raw.kind as MediaKind)) fail(`Source "${id}" kind must be one of ${KINDS.join(', ')}.`);
  const sourceDuration = checkTime(raw.duration, `Source "${id}" duration`);
  if (sourceDuration < MIN_CLIP) fail(`Source "${id}" is shorter than the ${MIN_CLIP}s minimum clip length.`);
  return { id, name, kind: raw.kind as MediaKind, duration: sourceDuration };
}

function checkRange(source: Source, clipId: string, inPoint: unknown, outPoint: unknown): { in: number; out: number } {
  const start = checkTime(inPoint, `Clip "${clipId}" in point`);
  const end = checkTime(outPoint, `Clip "${clipId}" out point`);
  if (end > source.duration + EPS) {
    fail(`Clip "${clipId}" out point ${end}s is past the end of source "${source.id}" (${source.duration}s).`);
  }
  if (end - start < MIN_CLIP - EPS) fail(`Clip "${clipId}" must be at least ${MIN_CLIP}s long.`);
  return { in: start, out: Math.min(end, source.duration) };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function findSource(project: Project, sourceId: string): Source {
  return project.sources.find(source => source.id === sourceId) ?? fail(`Unknown source "${sourceId}".`);
}

function clipIdTaken(project: Project, id: string): boolean {
  return project.clips.some(clip => clip.id === id) || project.audio.some(clip => clip.id === id);
}

type Located = { track: 'clips'; index: number; clip: Clip } | { track: 'audio'; index: number; clip: AudioClip };

function locate(project: Project, clipId: string): Located {
  const index = project.clips.findIndex(clip => clip.id === clipId);
  if (index !== -1) return { track: 'clips', index, clip: project.clips[index] };
  const audioIndex = project.audio.findIndex(clip => clip.id === clipId);
  if (audioIndex !== -1) return { track: 'audio', index: audioIndex, clip: project.audio[audioIndex] };
  return fail(`Unknown clip "${clipId}".`);
}

function replaceAt<T>(items: readonly T[], index: number, ...replacements: T[]): T[] {
  return [...items.slice(0, index), ...replacements, ...items.slice(index + 1)];
}

// ---------------------------------------------------------------------------
// Mutations (each returns a new Project; inputs are never modified)

export function addSource(project: Project, source: Source): Project {
  const checked = checkSource(source);
  if (project.sources.some(existing => existing.id === checked.id)) fail(`A source with id "${checked.id}" already exists.`);
  if (project.sources.length >= LIMITS.sources) fail(`A project can hold at most ${LIMITS.sources} sources.`);
  return { ...project, sources: [...project.sources, checked] };
}

/** Appends the whole source to the end of the video track, or to the audio track (start 0) for audio sources. */
export function appendClip(project: Project, sourceId: string, clipId: string): Project {
  const source = findSource(project, sourceId);
  const id = checkId(clipId, 'Clip id');
  if (clipIdTaken(project, id)) fail(`A clip with id "${id}" already exists.`);
  if (source.kind === 'audio') {
    if (project.audio.length >= LIMITS.audio) fail(`The audio track can hold at most ${LIMITS.audio} clips.`);
    const clip: AudioClip = { id, sourceId, in: 0, out: source.duration, start: 0, gain: 1 };
    return { ...project, audio: [...project.audio, clip] };
  }
  if (project.clips.length >= LIMITS.clips) fail(`The video track can hold at most ${LIMITS.clips} clips.`);
  return { ...project, clips: [...project.clips, { id, sourceId, in: 0, out: source.duration }] };
}

export function trimClip(project: Project, clipId: string, inPoint: number, outPoint: number): Project {
  const found = locate(project, clipId);
  const range = checkRange(findSource(project, found.clip.sourceId), clipId, inPoint, outPoint);
  if (found.track === 'audio') {
    return { ...project, audio: replaceAt(project.audio, found.index, { ...found.clip, ...range }) };
  }
  return { ...project, clips: replaceAt(project.clips, found.index, { ...found.clip, ...range }) };
}

/** Splits a clip `offset` seconds after its timeline start; the cut lands at source time `in + offset`. */
export function splitClip(project: Project, clipId: string, offset: number, secondId: string): Project {
  const found = locate(project, clipId);
  const id = checkId(secondId, 'Second clip id');
  if (clipIdTaken(project, id)) fail(`A clip with id "${id}" already exists.`);
  if (typeof offset !== 'number' || !Number.isFinite(offset)) fail('Split offset must be a finite number of seconds.');
  const { clip } = found;
  const cut = clip.in + offset;
  if (offset < MIN_CLIP - EPS || clip.out - cut < MIN_CLIP - EPS) {
    fail(`Cannot split clip "${clipId}" there: both parts must be at least ${MIN_CLIP}s long.`);
  }
  if (found.track === 'audio') {
    if (project.audio.length >= LIMITS.audio) fail(`The audio track can hold at most ${LIMITS.audio} clips.`);
    const first: AudioClip = { ...found.clip, out: cut };
    const second: AudioClip = { ...found.clip, id, in: cut, start: found.clip.start + offset };
    return { ...project, audio: replaceAt(project.audio, found.index, first, second) };
  }
  if (project.clips.length >= LIMITS.clips) fail(`The video track can hold at most ${LIMITS.clips} clips.`);
  const first: Clip = { ...clip, out: cut };
  const second: Clip = { ...clip, id, in: cut };
  return { ...project, clips: replaceAt(project.clips, found.index, first, second) };
}

/** Swaps a video clip with its neighbour. Moving past either end of the track is a no-op. */
export function moveClip(project: Project, clipId: string, direction: -1 | 1): Project {
  if (direction !== -1 && direction !== 1) fail('Move direction must be -1 (earlier) or 1 (later).');
  const found = locate(project, clipId);
  if (found.track === 'audio') fail(`Clip "${clipId}" is on the audio track; set its start time instead of reordering.`);
  const target = found.index + direction;
  if (target < 0 || target >= project.clips.length) return project;
  const clips = [...project.clips];
  [clips[found.index], clips[target]] = [clips[target], clips[found.index]];
  return { ...project, clips };
}

export function removeClip(project: Project, clipId: string): Project {
  const found = locate(project, clipId);
  if (found.track === 'audio') return { ...project, audio: project.audio.filter((_, i) => i !== found.index) };
  return { ...project, clips: project.clips.filter((_, i) => i !== found.index) };
}

// ---------------------------------------------------------------------------
// Deserialization

function checkArray(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(`Project ${label} must be an array.`);
  const items = value as unknown[];
  if (items.length > max) fail(`Project has too many ${label} (max ${max}).`);
  return items;
}

/** Validates untrusted serialized data (e.g. JSON.parse output) and returns a clean Project copy. */
export function parseProject(value: unknown): Project {
  if (!isRecord(value)) fail('Project must be an object.');
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) fail(`Unsupported project version ${JSON.stringify(raw.version)}; expected 1.`);
  const title = checkText(raw.title, 'Project title', LIMITS.nameLength);
  if (!ASPECTS.includes(raw.aspect as Project['aspect'])) fail(`Project aspect must be one of ${ASPECTS.join(', ')}.`);

  const sources: Source[] = [];
  const sourceIds = new Set<string>();
  checkArray(raw.sources, 'sources', LIMITS.sources).forEach((item, i) => {
    const source = checkSource(item, `Source #${i + 1}`);
    if (sourceIds.has(source.id)) fail(`Duplicate source id "${source.id}".`);
    sourceIds.add(source.id);
    sources.push(source);
  });
  const sourceById = new Map(sources.map(source => [source.id, source]));

  const clipIds = new Set<string>();
  const readClip = (item: unknown, label: string, audioTrack: boolean): Clip => {
    if (!isRecord(item)) fail(`${label} must be an object.`);
    const rawClip = item as Record<string, unknown>;
    const id = checkId(rawClip.id, `${label} id`);
    if (clipIds.has(id)) fail(`Duplicate clip id "${id}".`);
    clipIds.add(id);
    const sourceId = checkId(rawClip.sourceId, `Clip "${id}" sourceId`);
    const source = sourceById.get(sourceId) ?? fail(`Clip "${id}" references unknown source "${sourceId}".`);
    if (audioTrack !== (source.kind === 'audio')) {
      fail(`Clip "${id}" uses ${source.kind} source "${sourceId}" on the ${audioTrack ? 'audio' : 'video'} track.`);
    }
    return { id, sourceId, ...checkRange(source, id, rawClip.in, rawClip.out) };
  };

  const clips = checkArray(raw.clips, 'clips', LIMITS.clips).map((item, i) => readClip(item, `Clip #${i + 1}`, false));
  const audio = checkArray(raw.audio, 'audio', LIMITS.audio).map((item, i): AudioClip => {
    const clip = readClip(item, `Audio clip #${i + 1}`, true);
    const rawClip = item as Record<string, unknown>;
    const start = checkTime(rawClip.start, `Audio clip "${clip.id}" start`);
    const gain = rawClip.gain;
    if (typeof gain !== 'number' || !Number.isFinite(gain) || gain < 0 || gain > LIMITS.maxGain) {
      fail(`Audio clip "${clip.id}" gain must be a number between 0 and ${LIMITS.maxGain}.`);
    }
    return { ...clip, start, gain: gain as number };
  });
  const titles = checkArray(raw.titles, 'titles', LIMITS.titles).map((item, i): Title => {
    const label = `Title #${i + 1}`;
    if (!isRecord(item)) fail(`${label} must be an object.`);
    const rawTitle = item as Record<string, unknown>;
    const text = checkText(rawTitle.text, `${label} text`, LIMITS.textLength, false);
    const start = checkTime(rawTitle.start, `${label} start`);
    const end = checkTime(rawTitle.end, `${label} end`);
    if (end - start < MIN_CLIP - EPS) fail(`${label} must end at least ${MIN_CLIP}s after it starts.`);
    return { text, start, end };
  });

  const project: Project = { version: 1, title, aspect: raw.aspect as Project['aspect'], sources, clips, audio, titles };
  if (duration(project) > LIMITS.maxSeconds) fail(`Project is longer than the ${LIMITS.maxSeconds}s limit.`);
  return project;
}
