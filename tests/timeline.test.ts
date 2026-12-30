import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LIMITS, MIN_CLIP, TimelineError, addSource, appendClip, createProject, duration, moveClip,
  parseProject, removeClip, segments, splitClip, trimClip,
} from '../src/timeline.ts';
import type { Project } from '../src/timeline.ts';

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

function sample(): Project {
  let project = createProject();
  project = addSource(project, { id: 'v1', name: 'Beach.mp4', kind: 'video', duration: 10 });
  project = addSource(project, { id: 'i1', name: 'Logo.png', kind: 'image', duration: 3 });
  project = addSource(project, { id: 'a1', name: 'Music.mp3', kind: 'audio', duration: 20 });
  project = appendClip(project, 'v1', 'c1');
  project = appendClip(project, 'i1', 'c2');
  return deepFreeze(project);
}

const ids = (project: Project) => project.clips.map(clip => clip.id);
const throwsMessage = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(fn, (error: unknown) => error instanceof TimelineError && pattern.test(error.message));

test('createProject returns an empty, serializable v1 project', () => {
  const project = createProject();
  assert.equal(project.version, 1);
  assert.equal(project.aspect, '16:9');
  assert.deepEqual([project.sources, project.clips, project.audio, project.titles], [[], [], [], []]);
  assert.equal(duration(project), 0);
  assert.notEqual(createProject(), createProject(), 'each call returns a fresh object');
  assert.deepEqual(parseProject(JSON.parse(JSON.stringify(project))), project);
});

test('appendClip places video/image clips sequentially and audio at start 0', () => {
  const project = appendClip(sample(), 'a1', 'm1');
  assert.deepEqual(segments(project).map(({ clip, start, end }) => [clip.id, start, end]), [['c1', 0, 10], ['c2', 10, 13]]);
  assert.deepEqual(project.audio, [{ id: 'm1', sourceId: 'a1', in: 0, out: 20, start: 0, gain: 1 }]);
  assert.deepEqual(ids(project), ['c1', 'c2'], 'audio never lands on the video track');
});

test('duration follows the video track but extends for longer audio and titles', () => {
  const base = sample();
  assert.equal(duration(base), 13);
  assert.equal(duration(appendClip(base, 'a1', 'm1')), 20, 'audio past the video adds a black tail');
  const titled: Project = { ...base, titles: [{ text: 'The End', start: 12, end: 25 }] };
  assert.equal(duration(titled), 25);
  const shortAudio = trimClip(appendClip(base, 'a1', 'm1'), 'm1', 0, 2);
  assert.equal(duration(shortAudio), 13, 'shorter audio does not shrink the timeline');
});

test('operations never mutate their input', () => {
  const project = sample();
  const snapshot = JSON.stringify(project);
  // deepFreeze would make any mutation throw in strict mode; also compare contents.
  trimClip(project, 'c1', 1, 5);
  splitClip(project, 'c1', 4, 'c3');
  moveClip(project, 'c2', -1);
  removeClip(project, 'c1');
  appendClip(project, 'a1', 'm1');
  addSource(project, { id: 'v2', name: 'x', kind: 'video', duration: 1 });
  assert.equal(JSON.stringify(project), snapshot);
});

test('addSource validates sources and rejects duplicates', () => {
  const project = sample();
  throwsMessage(() => addSource(project, { id: 'v1', name: 'again', kind: 'video', duration: 2 }), /already exists/);
  throwsMessage(() => addSource(project, { id: 'x', name: 'x', kind: 'gif' as never, duration: 2 }), /kind must be/);
  throwsMessage(() => addSource(project, { id: 'x', name: 'x', kind: 'video', duration: -1 }), /negative/);
  throwsMessage(() => addSource(project, { id: 'x', name: 'x', kind: 'video', duration: 0.01 }), /minimum clip length/);
  throwsMessage(() => addSource(project, { id: '', name: 'x', kind: 'video', duration: 1 }), /non-empty/);
});

test('appendClip rejects unknown sources and duplicate clip ids across tracks', () => {
  const project = appendClip(sample(), 'a1', 'm1');
  throwsMessage(() => appendClip(project, 'nope', 'c9'), /Unknown source "nope"/);
  throwsMessage(() => appendClip(project, 'v1', 'c1'), /"c1" already exists/);
  throwsMessage(() => appendClip(project, 'v1', 'm1'), /"m1" already exists/);
});

test('trimClip enforces source bounds and the minimum clip length', () => {
  const project = sample();
  const trimmed = trimClip(project, 'c1', 2, 6);
  assert.deepEqual(trimmed.clips[0], { id: 'c1', sourceId: 'v1', in: 2, out: 6 });
  assert.deepEqual(segments(trimmed).map(s => [s.start, s.end]), [[0, 4], [4, 7]]);
  assert.equal(trimClip(project, 'c1', 0, MIN_CLIP).clips[0].out, MIN_CLIP);

  throwsMessage(() => trimClip(project, 'c1', -1, 5), /cannot be negative/);
  throwsMessage(() => trimClip(project, 'c1', 0, 10.5), /past the end of source "v1"/);
  throwsMessage(() => trimClip(project, 'c1', 5, 5.01), /at least 0.05s/);
  throwsMessage(() => trimClip(project, 'c1', 6, 2), /at least 0.05s/);
  throwsMessage(() => trimClip(project, 'c1', Number.NaN, 2), /finite number/);
  throwsMessage(() => trimClip(project, 'zz', 0, 1), /Unknown clip "zz"/);

  const withAudio = trimClip(appendClip(project, 'a1', 'm1'), 'm1', 1, 4);
  assert.deepEqual(withAudio.audio[0], { id: 'm1', sourceId: 'a1', in: 1, out: 4, start: 0, gain: 1 });
});

test('splitClip cuts at source in + timeline offset and keeps order', () => {
  const project = trimClip(sample(), 'c1', 2, 8);
  const split = splitClip(project, 'c1', 1.5, 'c1b');
  assert.deepEqual(split.clips.slice(0, 2), [
    { id: 'c1', sourceId: 'v1', in: 2, out: 3.5 },
    { id: 'c1b', sourceId: 'v1', in: 3.5, out: 8 },
  ]);
  assert.deepEqual(ids(split), ['c1', 'c1b', 'c2']);
  assert.equal(duration(split), duration(project), 'splitting preserves total length');

  throwsMessage(() => splitClip(project, 'c1', 0, 'x'), /both parts/);
  throwsMessage(() => splitClip(project, 'c1', 6, 'x'), /both parts/);
  throwsMessage(() => splitClip(project, 'c1', 5.99, 'x'), /both parts/);
  throwsMessage(() => splitClip(project, 'c1', 1, 'c2'), /already exists/);

  let audio = appendClip(project, 'a1', 'm1');
  audio = { ...audio, audio: [{ ...audio.audio[0], start: 4 }] };
  const splitAudio = splitClip(audio, 'm1', 5, 'm2');
  assert.deepEqual(splitAudio.audio, [
    { id: 'm1', sourceId: 'a1', in: 0, out: 5, start: 4, gain: 1 },
    { id: 'm2', sourceId: 'a1', in: 5, out: 20, start: 9, gain: 1 },
  ]);
});

test('moveClip reorders the video track and is a no-op at the edges', () => {
  const project = splitClip(sample(), 'c1', 5, 'c3');
  assert.deepEqual(ids(moveClip(project, 'c2', -1)), ['c1', 'c2', 'c3']);
  assert.deepEqual(ids(moveClip(project, 'c1', 1)), ['c3', 'c1', 'c2']);
  assert.equal(moveClip(project, 'c1', -1), project);
  assert.equal(moveClip(project, 'c2', 1), project);
  throwsMessage(() => moveClip(project, 'c1', 2 as never), /direction/);
  throwsMessage(() => moveClip(appendClip(project, 'a1', 'm1'), 'm1', 1), /audio track/);
});

test('removeClip removes from either track and ripples the video track', () => {
  const project = appendClip(sample(), 'a1', 'm1');
  const noFirst = removeClip(project, 'c1');
  assert.deepEqual(segments(noFirst).map(s => [s.clip.id, s.start, s.end]), [['c2', 0, 3]]);
  assert.deepEqual(removeClip(project, 'm1').audio, []);
  throwsMessage(() => removeClip(project, 'missing'), /Unknown clip/);
});

test('parseProject round-trips a valid project and drops unknown fields', () => {
  let project = appendClip(sample(), 'a1', 'm1');
  project = { ...project, title: 'Trip', aspect: '9:16', titles: [{ text: 'Hello', start: 0, end: 2 }] };
  const json = JSON.parse(JSON.stringify(project));
  assert.deepEqual(parseProject(json), project);
  json.extra = 'ignored';
  json.clips[0].secret = true;
  const parsed = parseProject(json);
  assert.equal('extra' in parsed, false);
  assert.equal('secret' in parsed.clips[0], false);
});

test('parseProject rejects malformed, out-of-bounds, and duplicate data with readable errors', () => {
  const valid = () => JSON.parse(JSON.stringify(appendClip(sample(), 'a1', 'm1')));
  const cases: Array<[string, (p: any) => unknown, RegExp]> = [
    ['not an object', () => 'nope', /must be an object/],
    ['array', () => [], /must be an object/],
    ['version', p => ({ ...p, version: 2 }), /Unsupported project version 2/],
    ['aspect', p => ({ ...p, aspect: '4:3' }), /aspect must be one of/],
    ['clips type', p => ({ ...p, clips: {} }), /clips must be an array/],
    ['duplicate source', p => ({ ...p, sources: [...p.sources, p.sources[0]] }), /Duplicate source id "v1"/],
    ['duplicate clip', p => ({ ...p, clips: [p.clips[0], p.clips[0]] }), /Duplicate clip id "c1"/],
    ['duplicate across tracks', p => ({ ...p, audio: [{ ...p.audio[0], id: 'c1' }] }), /Duplicate clip id "c1"/],
    ['negative in', p => { p.clips[0].in = -0.5; return p; }, /cannot be negative/],
    ['negative start', p => { p.audio[0].start = -1; return p; }, /start cannot be negative/],
    ['out past source', p => { p.clips[0].out = 11; return p; }, /past the end of source/],
    ['too short', p => { p.clips[0].out = 0.01; return p; }, /at least 0.05s/],
    ['NaN-ish', p => { p.clips[0].out = '5'; return p; }, /finite number/],
    ['unknown source', p => { p.clips[0].sourceId = 'ghost'; return p; }, /unknown source "ghost"/],
    ['audio on video track', p => ({ ...p, clips: [{ ...p.audio[0], id: 'zz' }] }), /audio source "a1" on the video track/],
    ['video on audio track', p => ({ ...p, audio: [{ ...p.clips[0], id: 'zz', start: 0, gain: 1 }] }), /video source "v1" on the audio track/],
    ['gain', p => { p.audio[0].gain = 99; return p; }, /gain must be a number between 0/],
    ['negative source duration', p => { p.sources[0].duration = -3; return p; }, /cannot be negative/],
    ['huge duration', p => { p.sources[0].duration = 1e9; return p; }, /exceeds the 86400s limit/],
    ['empty title text', p => ({ ...p, titles: [{ text: '  ', start: 0, end: 1 }] }), /text must not be empty/],
    ['inverted title', p => ({ ...p, titles: [{ text: 'x', start: 5, end: 2 }] }), /Title #1 must end/],
    ['negative title', p => ({ ...p, titles: [{ text: 'x', start: -1, end: 2 }] }), /cannot be negative/],
    ['long id', p => { p.clips[0].id = 'x'.repeat(LIMITS.idLength + 1); return p; }, /too long/],
    ['too many sources', p => ({ ...p, sources: Array.from({ length: LIMITS.sources + 1 }, (_, i) => ({ ...p.sources[0], id: `s${i}` })) }), /too many sources/],
    ['too many titles', p => ({ ...p, titles: Array.from({ length: LIMITS.titles + 1 }, () => ({ text: 'x', start: 0, end: 1 })) }), /too many titles/],
  ];
  for (const [name, mutate, pattern] of cases) {
    assert.throws(() => parseProject(mutate(valid())), (error: unknown) =>
      error instanceof TimelineError && pattern.test(error.message), `case: ${name}`);
  }
});

test('parseProject enforces the overall timeline length bound', () => {
  const sources = [{ id: 'v', name: 'long', kind: 'video', duration: LIMITS.maxSeconds }];
  const clips = [
    { id: 'a', sourceId: 'v', in: 0, out: LIMITS.maxSeconds },
    { id: 'b', sourceId: 'v', in: 0, out: 1 },
  ];
  const raw = { version: 1, title: 't', aspect: '1:1', sources, clips, audio: [], titles: [] };
  throwsMessage(() => parseProject(raw), /longer than the 86400s limit/);
  assert.equal(duration(parseProject({ ...raw, clips: clips.slice(0, 1) })), LIMITS.maxSeconds);
});
