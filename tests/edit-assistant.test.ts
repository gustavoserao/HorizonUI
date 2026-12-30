import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { assistantCommand, createAssistantHandler, readClaudePlan } from '../src/assistant-worker.ts';
import { editingPrompt, parseEditPlan, previewEdits, summarizeEdit, validateBrief } from '../src/edit-assistant.ts';
import type { EditOperation, EditPlan } from '../src/edit-assistant.ts';
import { createProject, duration } from '../src/timeline.ts';

const project = {
  ...createProject(),
  title: 'private-project-name',
  sources: [
    { id: 'private-source-id', name: 'private-video-name', kind: 'video' as const, duration: 12 },
    { id: 'audio-source', name: 'private-audio-name', kind: 'audio' as const, duration: 12 },
  ],
  clips: [{ id: 'private-clip-id', sourceId: 'private-source-id', in: 0, out: 12 }],
  audio: [{ id: 'private-audio-id', sourceId: 'audio-source', in: 0, out: 12, start: 0, gain: 1 }],
  titles: [{ text: 'Subtitle', start: 1, end: 7 }],
};
const brief = { provider: 'gpt', skill: 'rhythm', prompt: 'Remove time 3–5 seconds.', notes: 'Known silent pause.', skillText: '', timeline: summarizeEdit(project, 3) };
const cut: EditOperation = { action: 'ripple-cut', clip: '', start: 3, end: 5, text: '' };
const plan: EditPlan = { summary: 'Cut the pause', limitations: [], operations: [cut] };

test('sends anonymous timeline aliases and drops unexpected fields on the worker boundary', () => {
  const input = validateBrief({ ...brief, timeline: { ...brief.timeline, extra: '/unrelated/private' } });
  const prompt = editingPrompt(input);
  assert.match(prompt, /V1/);
  assert.match(prompt, /Known silent pause/);
  assert.match(prompt, /Subtitle/);
  assert.doesNotMatch(prompt, /private-|unrelated/);
});

test('previews ripple cuts across video, audio and titles without mutating the original', () => {
  let id = 0;
  const result = previewEdits(project, parseEditPlan(plan), () => 'new-' + ++id);
  assert.deepEqual(result.clips.map((clip) => [clip.in, clip.out]), [[0, 3], [5, 12]]);
  assert.deepEqual(result.audio.map((clip) => [clip.in, clip.out, clip.start]), [[0, 3, 0], [5, 12, 3]]);
  assert.deepEqual(result.titles, [{ text: 'Subtitle', start: 1, end: 5 }]);
  assert.equal(duration(result), 10);
  assert.equal(duration(project), 12);
});

test('rejects unsupported, invalid and stale clip operations before the app can apply them', () => {
  assert.throws(() => parseEditPlan({ ...plan, operations: [{ ...cut, action: 'run-shell' }] }), /unsupported operation/);
  assert.throws(() => previewEdits(project, { ...plan, operations: [{ ...cut, end: 15 }] }), /outside the timeline/);
  assert.throws(() => previewEdits(project, { ...plan, operations: [{ ...cut, action: 'split', clip: 'V5' }] }), /Unknown clip/);
  assert.throws(() => previewEdits(project, { ...plan, operations: [{ ...cut, start: 0.025 }] }), /shorter than/);
});

test('invokes only the chosen CLI, with the brief on stdin and structured responses', async () => {
  const handle = createAssistantHandler(async (command, prompt) => {
    assert.equal(command.binary, 'codex');
    assert.ok(command.args.includes('read-only'));
    assert.ok(command.args.includes('shell_tool'));
    assert.ok(!command.args.includes(brief.prompt));
    assert.match(prompt, /Remove time/);
    const file = command.args[command.args.indexOf('-o') + 1];
    await writeFile(file, JSON.stringify(plan));
    return '';
  });
  assert.deepEqual(await handle(brief), plan);
  const claude = assistantCommand('claude', '', '');
  assert.ok(claude.args.includes('--strict-mcp-config'));
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], '');
  assert.deepEqual(readClaudePlan(JSON.stringify({ structured_output: plan })), plan);
});

test('rejects concurrent requests and cancels a running assistant when the worker shuts down', async () => {
  let start: () => void = () => {};
  const started = new Promise<void>((resolve) => { start = resolve; });
  const handler = createAssistantHandler(async (_command, _input, _folder, signal) => {
    start();
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true }));
  });
  const first = handler(brief);
  await started;
  await assert.rejects(handler(brief), /in progress/);
  handler.dispose();
  await assert.rejects(first, /Cancelled/);
});
