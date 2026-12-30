import {
  addSource, appendClip, createProject, duration, moveClip, parseProject,
  removeClip, segments, splitClip, trimClip,
} from '../src/timeline.ts';
import type { MediaKind, Project, Source } from '../src/timeline.ts';
import { clock, Compositor, inspectAsset } from './compositor.ts';
import type { Asset } from './compositor.ts';
import { mountEditAssistant } from './edit-assistant.ts';
import type { EditBrief } from '../src/edit-assistant.ts';

type Save = (name: string, mimeType: string, data: string | ArrayBuffer) => Promise<void>;
interface StudioDocument {
  load: () => Promise<string>;
  save: (value: Project) => Promise<void>;
  onReplace: (listener: (value: string) => void) => Promise<void>;
  readOnly: () => boolean;
  previousDraft: () => Promise<unknown>;
}
type Selection = { kind: 'clip'; id: string } | { kind: 'title'; index: number };
const newId = () => crypto.randomUUID();
const demoId = 'demo-horizon';

function locate<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('The editor is missing ' + id + '.');
  return element as T;
}

function text<K extends keyof HTMLElementTagNameMap>(tag: K, content = '', className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = content;
  return element;
}

function button(label: string, action: () => void | Promise<void>, className?: string): HTMLButtonElement {
  const element = text('button', label, className);
  element.type = 'button';
  element.addEventListener('click', () => { void action(); });
  return element;
}

function fileKind(file: Blob, name: string): MediaKind {
  if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|avif|gif)$/i.test(name)) return 'image';
  if (file.type.startsWith('video/') || /\.(mp4|mov|m4v|mkv|webm)$/i.test(name)) return 'video';
  if (file.type.startsWith('audio/') || /\.(m4a|wav|flac|mp3|ogg|aac)$/i.test(name)) return 'audio';
  throw new Error('Choose a video, audio or image file supported by the Orca player.');
}

function filename(input: string): string {
  return input.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'horizon-project';
}

export function createStudio(save: Save, documentBinding: StudioDocument | undefined, ask: (brief: EditBrief, signal: AbortSignal) => Promise<unknown>) {
  const root = locate('studio');
  const media = new Map<string, Asset>();
  const undo: Project[] = [];
  const redo: Project[] = [];
  let project = createProject();
  let selected: Selection | null = null;
  let exporting = false;
  let encoded: { type: string; bytes: ArrayBuffer } | null = null;
  let relink: Source | undefined;
  let revision = 0;
  let pendingSave = Promise.resolve();
  let pendingReplacement: string | undefined;
  let documentInvalid = false;
  let documentReady = !documentBinding;
  let previousDraft: Project | undefined;
  const canEdit = () => documentReady && !documentInvalid && !documentBinding?.readOnly();
  const scrub = locate<HTMLInputElement>('scrub');
  const mediaFile = locate<HTMLInputElement>('media-file');
  const projectFile = locate<HTMLInputElement>('project-file');
  const notice = locate('studio-notice');

  function showNotice(message: string, error = false) {
    notice.textContent = message;
    notice.hidden = !message;
    notice.dataset.error = String(error);
  }

  const report = (error: unknown) => showNotice(error instanceof Error ? error.message : String(error), true);
  const guard = (action: () => void) => {
    try { action(); }
    catch (error) { report(error); }
  };

  const compositor = new Compositor(locate('video-canvas'), media, project, (time, running) => {
    scrub.value = String(time);
    const position = 100 * time / Math.max(1, duration(project));
    locate('playhead').style.left = position + '%';
    locate('play-time').textContent = clock(time);
    const control = locate<HTMLButtonElement>('play');
    control.setAttribute('aria-label', running ? 'Pause' : 'Play');
    control.textContent = running ? 'Ⅱ' : '▶';
    if (!exporting || !running) return;
    locate('export-video').textContent = 'Encoding ' + Math.floor(position) + '%';
  });

  function update(value: Project, history = true, persist = true) {
    if (exporting) return;
    project = parseProject(value);
    revision++;
    if (!history) {
      undo.length = 0;
      redo.length = 0;
    }
    encoded = null;
    compositor.update(project);
    render();
    if (documentBinding && persist) {
      const snapshot = project;
      const version = revision;
      pendingSave = pendingSave.then(() => {
        if (version === revision && canEdit()) return documentBinding.save(snapshot);
      }).catch((error) => {
        report(new Error('Orca could not update the project editor. Use Save a copy to keep the edit. ' + (error instanceof Error ? error.message : '')));
      });
    }
  }

  function commit(next: Project) {
    ensureEdit();
    if (next === project) return;
    parseProject(next);
    undo.push(project);
    if (undo.length > 60) undo.shift();
    redo.length = 0;
    update(next);
  }

  function restore(from: Project[], to: Project[]) {
    if (!from.length || exporting || !canEdit()) return;
    const previous = from.pop();
    if (!previous) return;
    to.push(project);
    selected = null;
    update(previous);
  }

  function lock(locked: boolean) {
    for (const item of root.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('button, input, select')) {
      item.disabled = locked;
    }
  }

  function addClip(sourceId: string) {
    guard(() => {
      const id = newId();
      let next = appendClip(project, sourceId, id);
      const source = project.sources.find((entry) => entry.id === sourceId);
      if (source?.kind === 'image') next = trimClip(next, id, 0, 4);
      if (source?.kind === 'audio') {
        next = { ...next, audio: next.audio.map((clip) => clip.id === id ? { ...clip, start: compositor.time } : clip) };
      }
      selected = { kind: 'clip', id };
      commit(next);
    });
  }

  function timelineClip(label: string, start: number, end: number, tone: string, pick: () => void, active: boolean, poster?: string) {
    const length = Math.max(1, duration(project));
    const clip = button(label, pick, 'timeline-clip ' + tone);
    clip.style.left = 100 * start / length + '%';
    clip.style.width = 100 * (end - start) / length + '%';
    clip.classList.toggle('is-selected', active);
    clip.setAttribute('aria-pressed', String(active));
    if (poster) clip.style.backgroundImage = `linear-gradient(90deg, #211737ed, #211737a6), url("${poster}")`;
    return clip;
  }

  function selectClip(selection: Selection, time?: number) {
    if (exporting) return;
    selected = selection;
    if (time !== undefined) {
      compositor.pause();
      compositor.seek(time);
    }
    render();
  }

  function renderTimeline() {
    const end = duration(project);
    scrub.max = String(end || 1);
    locate('total-time').textContent = clock(end);
    const ruler = locate('ruler');
    ruler.replaceChildren(...Array.from({ length: 5 }, (_, index) => text('span', clock(index * end / 4))));
    const video = locate('video-track'), audio = locate('audio-track'), titles = locate('title-track');
    video.replaceChildren();
    audio.replaceChildren();
    titles.replaceChildren();
    if (!project.clips.length) video.append(text('small', 'Add a video or image from Media.'));
    if (!project.audio.length) audio.append(text('small', 'Audio'));
    for (const [index, { clip, start, end: out }] of segments(project).entries()) {
      const source = project.sources.find((item) => item.id === clip.sourceId);
      const asset = media.get(clip.sourceId);
      const poster = asset?.source.kind === 'image' ? asset.url : undefined;
      video.append(timelineClip('V' + (index + 1) + ' · ' + (source?.name ?? 'Video'), start, out, 'video-clip',
        () => selectClip({ kind: 'clip', id: clip.id }, start), selected?.kind === 'clip' && selected.id === clip.id, poster));
    }
    for (const [index, title] of project.titles.entries()) {
      titles.append(timelineClip(title.text, title.start, title.end, 'title-clip',
        () => selectClip({ kind: 'title', index }, title.start), selected?.kind === 'title' && selected.index === index));
    }
    for (const [index, item] of project.audio.entries()) {
      const source = project.sources.find((entry) => entry.id === item.sourceId);
      audio.append(timelineClip('A' + (index + 1) + ' · ' + (source?.name ?? 'Audio'), item.start, item.start + item.out - item.in, 'audio-clip',
        () => selectClip({ kind: 'clip', id: item.id }, item.start), selected?.kind === 'clip' && selected.id === item.id));
    }
  }

  function field(label: string, value: number | string, changed: (value: string) => void, type = 'text', bounds = [0, 86400]) {
    const item = text('label', '', 'studio-field');
    const input = text('input');
    input.type = type;
    input.value = String(value);
    input.required = true;
    if (type === 'number') {
      input.step = 'any';
      input.min = String(bounds[0]);
      input.max = String(bounds[1]);
    }
    input.addEventListener('change', () => {
      if (input.reportValidity()) guard(() => changed(input.value));
    });
    item.append(text('span', label), input);
    return item;
  }

  function renderInspector() {
    const target = locate('clip-inspector');
    target.replaceChildren();
    if (!canEdit()) return;
    const selection = selected;
    if (selection?.kind === 'title') {
      const title = project.titles[selection.index];
      if (title) {
        target.append(text('h3', 'Title'));
        const changeTitle = (properties: Partial<typeof title>) => {
          commit({ ...project, titles: project.titles.map((entry, index) => index === selection.index ? { ...title, ...properties } : entry) });
        };
        target.append(
          field('Text', title.text, (value) => changeTitle({ text: value })),
          field('Start · s', title.start, (value) => changeTitle({ start: Number(value) }), 'number'),
          field('End · s', title.end, (value) => changeTitle({ end: Number(value) }), 'number'),
          button('Remove title', () => {
            selected = null;
            commit({ ...project, titles: project.titles.filter((_, index) => index !== selection.index) });
          }, 'quiet'),
        );
        return;
      }
    }
    const id = selection?.kind === 'clip' ? selection.id : null;
    const audio = project.audio.find((entry) => entry.id === id);
    const clip = audio ?? project.clips.find((entry) => entry.id === id);
    const source = project.sources.find((entry) => entry.id === clip?.sourceId);
    if (clip && source) {
      target.append(text('h3', source.name), text('p', source.kind + ' · ' + clock(clip.out - clip.in), 'meta'));
      target.append(
        field('In · s', clip.in, (value) => commit(trimClip(project, clip.id, Number(value), clip.out)), 'number', [0, source.duration]),
        field('Out · s', clip.out, (value) => commit(trimClip(project, clip.id, clip.in, Number(value))), 'number', [0, source.duration]),
      );
      if (audio) {
        const changeAudio = (properties: Partial<typeof audio>) => {
          commit({ ...project, audio: project.audio.map((entry) => entry.id === audio.id ? { ...audio, ...properties } : entry) });
        };
        target.append(field('Timeline start · s', audio.start, (value) => changeAudio({ start: Number(value) }), 'number'));
        target.append(field('Gain', audio.gain, (value) => changeAudio({ gain: Number(value) }), 'number', [0, 4]));
      } else {
        const order = text('div', '', 'studio-order');
        order.append(button('← Earlier', () => guard(() => commit(moveClip(project, clip.id, -1)))),
          button('Later →', () => guard(() => commit(moveClip(project, clip.id, 1)))));
        target.append(order);
      }
      target.append(button('Remove clip', () => guard(() => {
        selected = null;
        commit(removeClip(project, clip.id));
      }), 'quiet'));
      return;
    }
    target.append(text('p', 'Select a clip or title to edit its properties.', 'meta'));
  }

  function renderMedia() {
    const list = locate('media-list');
    list.replaceChildren();
    for (const source of project.sources) {
      const asset = media.get(source.id);
      const card = text('article', '', 'media-card');
      const thumbnail = text('div', '', 'media-thumbnail');
      if (asset && source.kind === 'image') {
        const image = text('img');
        image.src = asset.url;
        image.alt = '';
        thumbnail.append(image);
      } else {
        thumbnail.append(text('span', source.kind === 'audio' ? '♫' : source.kind === 'video' ? '▶' : '◇'));
      }
      const labels = text('div', '', 'media-labels');
      labels.append(text('strong', source.name), text('small', asset ? source.kind : 'Media missing'));
      const control = button(asset ? '＋' : 'Relink', () => {
        if (asset) addClip(source.id);
        else {
          relink = source;
          mediaFile.click();
        }
      });
      control.setAttribute('aria-label', (asset ? 'Add to timeline: ' : 'Relink media: ') + source.name);
      card.append(thumbnail, labels, control);
      list.append(card);
    }
    if (!project.sources.length) list.append(text('p', 'Import video, images or audio to start.', 'meta'));
  }

  function render() {
    locate<HTMLInputElement>('project-title').value = project.title;
    locate<HTMLSelectElement>('aspect').value = project.aspect;
    renderMedia();
    renderTimeline();
    renderInspector();
    const readOnly = !canEdit();
    for (const name of ['new-project', 'open-project', 'import-media', 'ai-edit', 'add-title', 'recover-project']) {
      locate<HTMLButtonElement>(name).disabled = readOnly;
    }
    locate<HTMLInputElement>('project-title').readOnly = readOnly;
    locate<HTMLSelectElement>('aspect').disabled = readOnly;
    locate<HTMLButtonElement>('undo-edit').disabled = readOnly || !undo.length;
    locate<HTMLButtonElement>('redo-edit').disabled = readOnly || !redo.length;
    locate<HTMLButtonElement>('split-clip').disabled = readOnly || selected?.kind !== 'clip';
    locate<HTMLButtonElement>('export-video').disabled = !duration(project);
    locate('export-video').textContent = encoded ? 'Save video' : 'Export video';
  }

  async function addMedia(file: Blob, name: string, append = false, match?: Source): Promise<void> {
    ensureEdit();
    const kind = fileKind(file, name);
    if (match?.kind && kind !== match.kind) throw new Error('Choose a replacement of the same media type.');
    const url = URL.createObjectURL(file);
    const id = match?.id ?? newId();
    try {
      const asset = await inspectAsset(id, match?.name ?? name, kind, url);
      ensureEdit();
      if (match && asset.source.duration + .05 < match.duration) throw new Error('The replacement is shorter than the original source.');
      const previous = media.get(id);
      if (previous?.url.startsWith('blob:')) URL.revokeObjectURL(previous.url);
      media.set(id, asset);
      if (!match) commit(addSource(project, asset.source));
      else {
        compositor.update(project);
        render();
      }
      if (append) addClip(id);
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
  }

  function ensureEdit() {
    if (exporting) throw new Error('Wait for the current export to finish.');
    if (!canEdit()) throw new Error('This project is read-only or could not be loaded.');
  }

  locate('import-media').addEventListener('click', () => { relink = undefined; mediaFile.click(); });
  mediaFile.addEventListener('change', async () => {
    const files = [...(mediaFile.files ?? [])];
    mediaFile.value = '';
    const match = relink;
    relink = undefined;
    const failures = [];
    for (const file of match ? files.slice(0, 1) : files) {
      try { ensureEdit(); await addMedia(file, file.name, false, match); }
      catch (error) { failures.push(file.name + ' · ' + (error instanceof Error ? error.message : String(error))); }
    }
    if (failures.length) showNotice(failures.join('\n'), true);
    else if (files.length) showNotice('');
  });
  locate('new-project').addEventListener('click', () => guard(() => {
    selected = null;
    commit(createProject());
    showNotice('');
  }));
  locate('recover-project').addEventListener('click', () => guard(() => {
    if (!previousDraft) return;
    selected = null;
    commit(previousDraft);
    reportMissingMedia();
  }));
  locate('open-project').addEventListener('click', () => projectFile.click());
  projectFile.addEventListener('change', async () => {
    const file = projectFile.files?.[0];
    projectFile.value = '';
    if (!file) return;
    try {
      ensureEdit();
      if (file.size > 4 * 1024 * 1024) throw new Error('Choose a project JSON file no larger than 4 MiB.');
      const restored = parseProject(JSON.parse(await file.text()));
      selected = null;
      commit(restored);
      reportMissingMedia();
    } catch (error) { report(error); }
  });
  locate('save-project').addEventListener('click', () => {
    void save(filename(project.title) + '.horizon-edit.json', 'application/json', JSON.stringify(project, null, 2) + '\n').catch(report);
  });
  locate('export-video').addEventListener('click', async () => {
    if (exporting) return;
    try {
      if (encoded) {
        const extension = encoded.type.startsWith('video/mp4') ? 'mp4' : 'webm';
        await save(filename(project.title) + '.' + extension, encoded.type, encoded.bytes);
        return;
      }
      exporting = true;
      lock(true);
      locate('export-video').textContent = 'Preparing…';
      const result = await compositor.record();
      encoded = { type: result.type, bytes: await result.arrayBuffer() };
      showNotice('Video encoded. Choose Save video to select a destination.');
    } catch (error) { report(error); }
    finally {
      exporting = false;
      lock(false);
      if (pendingReplacement !== undefined) {
        const replacement = pendingReplacement;
        pendingReplacement = undefined;
        replaceDocument(replacement);
      } else render();
    }
  });
  const projectTitle = locate<HTMLInputElement>('project-title');
  projectTitle.addEventListener('change', () => guard(() => commit({ ...project, title: projectTitle.value.trim() || 'Untitled project' })));
  const ratio = locate<HTMLSelectElement>('aspect');
  ratio.addEventListener('change', () => guard(() => commit({ ...project, aspect: ratio.value as Project['aspect'] })));
  locate('undo-edit').addEventListener('click', () => restore(undo, redo));
  locate('redo-edit').addEventListener('click', () => restore(redo, undo));
  locate('play').addEventListener('click', () => {
    if (compositor.running) compositor.pause();
    else void compositor.play().catch(report);
  });
  locate('jump-start').addEventListener('click', () => compositor.seek(0));
  locate('jump-end').addEventListener('click', () => compositor.seek(duration(project)));
  scrub.addEventListener('input', () => compositor.seek(scrub.valueAsNumber));
  for (const name of ['video-track', 'audio-track', 'title-track', 'ruler']) {
    locate(name).addEventListener('click', (event) => {
      if (!(event.target instanceof Element) || event.target.closest('button') || exporting) return;
      const rectangle = locate('timeline-tracks').getBoundingClientRect();
      compositor.seek((event.clientX - rectangle.left) / rectangle.width * duration(project));
    });
  }
  locate('split-clip').addEventListener('click', () => guard(() => {
    if (selected?.kind !== 'clip') return;
    const id = selected.id;
    const position = segments(project).find((entry) => entry.clip.id === id)?.start ?? project.audio.find((entry) => entry.id === id)?.start;
    if (position === undefined) return;
    const second = newId();
    const result = splitClip(project, id, compositor.time - position, second);
    selected = { kind: 'clip', id: second };
    commit(result);
  }));
  locate('add-title').addEventListener('click', () => guard(() => {
    const start = compositor.time;
    const titles = [...project.titles, { text: 'Your title', start, end: start + 3 }];
    selected = { kind: 'title', index: titles.length - 1 };
    commit({ ...project, titles });
  }));
  root.addEventListener('keydown', (event) => {
    if (!(event.target instanceof Element) || event.target.closest('input, textarea, select, button')) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) restore(redo, undo);
      else restore(undo, redo);
    }
  });

  mountEditAssistant({
    current: () => ({ project, revision, time: compositor.time }),
    ask,
    apply: (candidate, expectedRevision) => {
      ensureEdit();
      if (revision !== expectedRevision) throw new Error('The timeline changed. Request a new edit plan.');
      selected = null;
      commit(candidate);
      showNotice('Assistant edits applied. Undo restores the previous timeline.');
    },
  });

  function reportMissingMedia() {
    const missing = project.sources.filter((source) => !media.has(source.id)).length;
    showNotice(missing ? 'Relink ' + missing + ' media item(s) in the Media panel.' : '');
  }

  function replaceDocument(value: string) {
    if (exporting) {
      pendingReplacement = value;
      return;
    }
    documentReady = true;
    try {
      const next = value.trim() ? parseProject(JSON.parse(value)) : createProject();
      documentInvalid = false;
      selected = null;
      update(next, false, false);
      reportMissingMedia();
    } catch (error) {
      documentInvalid = true;
      revision++;
      render();
      report(error);
    }
  }

  if (documentBinding) {
    locate('new-project').textContent = 'Clear timeline';
    locate('new-project').title = 'Replace this project with an empty timeline';
    locate('open-project').textContent = 'Import project';
    locate('save-project').textContent = 'Save a copy';
    void documentBinding.previousDraft().then((value) => {
      if (!value) return;
      previousDraft = parseProject(value);
      locate('recover-project').hidden = false;
    }).catch(() => {});
  }

  const startupRevision = revision;
  void (async () => {
    try {
      const url = new URL('./assets/ridge-at-dusk.jpg', import.meta.url).href;
      const demo = inspectAsset(demoId, 'Ridge at dusk', 'image', url).then((asset) => {
        media.set(demoId, asset);
        return asset;
      }).catch(() => undefined);
      if (documentBinding) {
        const stored = await documentBinding.load();
        replaceDocument(stored);
        await documentBinding.onReplace(replaceDocument);
        if (await demo && project.sources.some((source) => source.id === demoId)) {
          compositor.update(project);
          render();
          reportMissingMedia();
        }
        return;
      }
      const asset = await demo;
      if (!asset || revision !== startupRevision) return;
      update({
        ...createProject(), title: 'Beyond the horizon', sources: [asset.source],
        clips: [{ id: 'demo-shot', sourceId: demoId, in: 0, out: 8 }],
        titles: [{ text: 'Beyond the horizon', start: 0, end: 2.8 }],
      }, false, false);
      selected = { kind: 'clip', id: 'demo-shot' };
      render();
    } catch (error) { report(error); }
  })();
  render();
  return {
    pause: () => { if (!exporting) compositor.pause(); },
    async addGenerated(blob: Blob, name: string) {
      ensureEdit();
      await addMedia(blob, name, true);
      showNotice('Added to the timeline.');
    },
  };
}
