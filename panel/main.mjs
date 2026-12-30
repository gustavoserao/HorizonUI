import {
  createGraph, getInputs, getNodeInputs, getNodeOutputs, addNode, moveNode, removeNode,
  connect, disconnect, setWidget, importWorkflow, exportWorkflow, compilePrompt,
} from '../src/graph.mjs';
import { readPngWorkflow } from '../src/png-workflow.mjs';
import { createBridge } from './bridge.mjs';
import { layout } from './layout.mjs';

document.body.innerHTML = layout;

const $ = (id) => document.getElementById(id);
const host = globalThis.orca;
const defaultUrl = 'http://127.0.0.1:8188';
const starterPrompt = {
  1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 31735 } },
  2: { class_type: 'PreviewImage', inputs: { images: ['1', 0] } },
};
const emptyQueue = () => ({ running: [], pending: [], history: [] });
const viewport = $('viewport');
const surface = $('surface');
const svgNamespace = 'http://www.w3.org/2000/svg';
const clientId = globalThis.crypto.randomUUID();
const camera = { x: 32, y: 35, zoom: 1 };
const editHistory = { undo: [], redo: [] };
const state = {
  url: defaultUrl, catalog: {}, graph: createGraph(), queue: emptyQueue(),
  selected: null, output: null, connected: false, connecting: false,
  updatingQueue: false, running: false, pendingDocument: null, session: null,
  invalidDocument: false, detailView: 'inspector', item: null, previewToken: 0,
  progress: { cursor: 0, sessionId: undefined, connection: 'disconnected' },
  currentRun: null, updatingProgress: false,
  library: null, models: null, fetchingModels: false, libraryRequest: 0,
};
const { rpc, receive, sendTransfer } = createBridge(host, () => state.url);
let drag;
let persistence = Promise.resolve();
let catalogEntries = [];
let queueRenderKey;
let portElements = new Map();

function element(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

function button(label, action, className = '') {
  const item = element('button', className, label);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
}

function notice(message, error = false) {
  $('notice').hidden = !message;
  $('notice').textContent = message ?? '';
  $('notice').dataset.error = String(error);
}

function report(error) {
  notice(error instanceof Error ? error.message : String(error), true);
}

function editable() {
  return !state.session?.readOnly && !state.invalidDocument;
}

function getNode(id) {
  return state.graph.nodes.find((node) => node.id === id);
}

function workflow() {
  return exportWorkflow(state.graph, state.catalog);
}

function saveDraft() {
  const document = workflow();
  if (!state.connected) state.pendingDocument = document;
  if (state.session) {
    state.session.change(JSON.stringify(document, null, 2) + '\n');
    return;
  }
  persistence = persistence.catch(() => {}).then(() => host?.storage.set('draft', document));
  persistence.catch(report);
}

function commit(graph) {
  if (!editable()) return;
  const undo = editHistory.undo;
  undo.push(state.graph);
  if (undo.length > 50) undo.shift();
  editHistory.redo.length = 0;
  state.graph = graph;
  saveDraft();
  renderGraph();
  renderInspector();
}

function restore(from, to) {
  if (!editable() || !from.length) return;
  to.push(state.graph);
  state.graph = from.pop();
  state.selected = null;
  state.output = null;
  saveDraft();
  renderGraph();
  renderInspector();
}

function loadDocument(json, { write = false } = {}) {
  const graph = importWorkflow(json, state.catalog);
  if (write) {
    commit(graph);
  } else {
    state.graph = graph;
    editHistory.undo.length = 0;
    editHistory.redo.length = 0;
  }
  state.selected = null;
  state.output = null;
  state.pendingDocument = Object.keys(state.catalog).length ? null : json;
  state.invalidDocument = false;
  renderGraph();
  renderInspector();
  fit();
}

async function connectEngine(url) {
  if (state.connecting) return;
  state.connecting = true;
  updateControls();
  notice('Loading node definitions…');
  try {
    const { stats, catalog } = await rpc('connect', {}, url);
    const bytes = await receive(catalog, url);
    state.catalog = JSON.parse(new TextDecoder().decode(bytes));
    catalogEntries = Object.entries(state.catalog)
      .map(([type, def]) => ({ type, title: def.display_name ?? type, category: def.category || 'Other' }))
      .sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
    if (state.connected && state.url !== url) {
      rpc('progressStop', { clientId }, state.url).catch(() => {});
      state.progress = { cursor: 0, sessionId: undefined, connection: 'disconnected' };
      state.currentRun = null;
    }
    state.url = url;
    state.library = null;
    state.models = null;
    state.libraryRequest++;
    state.connected = true;
    state.queue = emptyQueue();
    $('engine-form').hidden = true;
    if (state.pendingDocument !== null && !state.invalidDocument) loadDocument(state.pendingDocument);
    await host?.storage.set('endpoint', url);
    const version = stats?.system?.comfyui_version;
    const device = stats?.devices?.[0]?.type;
    notice('Connected to ComfyUI' + (version ? ' ' + version : '') + (device ? ' · ' + device.toUpperCase() : ''));
    renderLibrary();
    renderGraph();
    renderInspector();
    if (state.detailView === 'assets') refreshLibrary();
    await Promise.all([refreshQueue(), refreshProgress()]);
  } catch (error) {
    report(error);
    if (!state.connected) $('engine-form').hidden = false;
  } finally {
    state.connecting = false;
    updateControls();
  }
}

function updateControls() {
  $('connection').classList.toggle('connected', state.connected);
  $('connection-label').textContent = state.connecting ? 'Connecting…' : state.connected ? 'Engine connected' : 'Connect engine';
  $('engine-form').querySelector('button').disabled = state.connecting;
  $('run').disabled = !state.connected || state.running || !state.graph.nodes.length || state.invalidDocument;
  $('import-button').disabled = !editable();
  $('starter').disabled = !editable() || !state.connected || !state.catalog.EmptyImage || !state.catalog.PreviewImage;
  $('export-api').disabled = !state.connected || !state.graph.nodes.length || state.invalidDocument;
  $('export').disabled = state.invalidDocument;
  $('summary').textContent = state.graph.nodes.length + ' nodes · ' + state.graph.links.length + ' links';
  $('hint').textContent = state.output ? 'Select an input to connect' : '';
}

function renderLibrary() {
  const result = $('node-list');
  result.replaceChildren();
  const term = $('search').value.trim().toLowerCase();
  const matching = catalogEntries.filter(({ type, title, category }) =>
    [type, title, category].some((value) => value.toLowerCase().includes(term)));
  let group;
  for (const card of matching.slice(0, 150)) {
    if (card.category !== group) {
      group = card.category;
      result.append(element('h3', '', group));
    }
    const item = button(card.title, () => {
      try {
        const anchor = getNode(state.selected) ?? state.graph.nodes.at(-1);
        const origin = canvasPoint(Math.max(18, viewport.clientWidth / 2 - 115), Math.max(18, viewport.clientHeight / 2 - 60));
        const point = anchor ? { x: anchor.x + Math.max(anchor.width || 232, 232) + 48, y: anchor.y } : origin;
        const occupied = ({ x, y }) => state.graph.nodes.some((node) =>
          Math.abs(node.x - x) < 250 && Math.abs(node.y - y) < 170);
        while (occupied(point)) point.y += 195;
        const graph = addNode(state.graph, state.catalog, card.type, point);
        state.selected = graph.nodes.at(-1).id;
        commit(graph);
        $('library').classList.remove('open');
        const screenX = point.x * camera.zoom + camera.x;
        if (screenX < 0 || screenX + 230 * camera.zoom > viewport.clientWidth) fit();
      } catch (error) { report(error); }
    }, 'list-button');
    item.title = card.type;
    item.disabled = !editable();
    result.append(item);
  }
  if (!matching.length) {
    result.append(element('p', 'meta', state.connected ? 'No matching nodes.' : 'Connect ComfyUI to load nodes.'));
  } else if (matching.length > 150) {
    result.append(element('p', 'meta', 'Search to narrow ' + matching.length + ' results.'));
  }
}

function chooseInput(node, input) {
  if (!editable()) return;
  try {
    if (state.output) {
      const next = connect(state.graph, state.catalog, state.output.id, state.output.slot, node.id, input.name);
      state.selected = node.id;
      state.output = null;
      commit(next);
    } else {
      selectNode(node.id);
    }
  } catch (error) { report(error); }
}

function selectNode(id) {
  state.selected = id;
  if (id !== null) $('detail').classList.remove('closed');
  renderGraph();
  renderInspector();
}

function portKey(id, kind, value) {
  return JSON.stringify([id, kind, value]);
}

function makeNode(node) {
  const card = element('article', 'graph-node');
  card.classList.toggle('selected', state.selected === node.id);
  card.classList.toggle('executing', state.currentRun?.nodeId === node.id);
  card.dataset.nodeId = node.id;
  card.style.left = node.x + 'px';
  card.style.top = node.y + 'px';
  card.style.width = Math.max(177, Math.min(360, node.width || 208)) + 'px';
  const title = button(node.title || node.type, (event) => {
    if (event.detail === 0) selectNode(node.id);
  }, 'node-title');
  title.append(element('span', 'node-id', '#' + node.id));
  title.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    state.selected = node.id;
    for (const item of $('nodes').children) item.classList.toggle('selected', item === card);
    renderInspector();
    if (!editable()) return;
    drag = { kind: 'node', id: node.id, x: node.x, y: node.y, startX: event.clientX, startY: event.clientY, card };
    viewport.setPointerCapture(event.pointerId);
  });
  card.append(title);
  const ports = element('div', 'ports');
  for (const input of getNodeInputs(node, state.catalog)) {
    const connected = state.graph.links.some((link) => link.to === node.id && link.input === input.name);
    if (input.widget && !state.output && !connected) continue;
    const port = button(input.name, () => chooseInput(node, input), 'port');
    port.title = input.type + ' input';
    port.classList.toggle('linked', connected);
    portElements.set(portKey(node.id, 'in', input.name), port);
    ports.append(port);
  }
  for (const output of getNodeOutputs(node, state.catalog)) {
    const port = button(output.name, () => {
      if (!editable()) return;
      const current = state.output;
      state.output = current?.id === node.id && current.slot === output.slot ? null : { id: node.id, slot: output.slot };
      selectNode(node.id);
    }, 'port output');
    port.title = output.type + ' output';
    port.classList.toggle('active', state.output?.id === node.id && state.output.slot === output.slot);
    portElements.set(portKey(node.id, 'out', output.slot), port);
    ports.append(port);
  }
  if (ports.childElementCount) card.append(ports);
  return card;
}

function renderGraph() {
  const nodes = $('nodes');
  portElements = new Map();
  nodes.replaceChildren(...state.graph.nodes.map(makeNode));
  $('empty').hidden = state.graph.nodes.length > 0;
  drawEdges();
  updateControls();
}

function drawEdges() {
  const root = surface.getBoundingClientRect();
  const point = (port, node, outgoing) => {
    if (!port) return { x: node.x + (outgoing ? 200 : 0), y: node.y + 17 };
    const rect = port.getBoundingClientRect();
    return {
      x: ((outgoing ? rect.right - 5 : rect.left + 5) - root.left) / camera.zoom,
      y: (rect.top + rect.height / 2 - root.top) / camera.zoom,
    };
  };
  const byId = new Map(state.graph.nodes.map((node) => [node.id, node]));
  const paths = [];
  for (const link of state.graph.links) {
    const source = byId.get(link.from);
    const target = byId.get(link.to);
    if (!source || !target) continue;
    const a = point(portElements.get(portKey(link.from, 'out', link.output)), source, true);
    const b = point(portElements.get(portKey(link.to, 'in', link.input)), target, false);
    const bend = Math.max(35, Math.abs(b.x - a.x) * .46);
    const path = document.createElementNS(svgNamespace, 'path');
    path.setAttribute('class', 'wire');
    path.setAttribute('d', `M ${a.x} ${a.y} C ${a.x + bend} ${a.y}, ${b.x - bend} ${b.y}, ${b.x} ${b.y}`);
    paths.push(path);
  }
  $('wires').replaceChildren(...paths);
}

function canvasPoint(x, y) {
  return { x: (x - camera.x) / camera.zoom, y: (y - camera.y) / camera.zoom };
}

function showCamera() {
  surface.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`;
  viewport.style.backgroundSize = 18 * camera.zoom + 'px ' + 18 * camera.zoom + 'px';
  viewport.style.backgroundPosition = camera.x + 'px ' + camera.y + 'px';
  $('zoom-value').textContent = Math.round(camera.zoom * 100) + '%';
}

function zoomAt(factor, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
  const old = canvasPoint(x, y);
  camera.zoom = Math.min(2, Math.max(.22, camera.zoom * factor));
  camera.x = x - old.x * camera.zoom;
  camera.y = y - old.y * camera.zoom;
  showCamera();
}

function fit() {
  const nodes = state.graph.nodes;
  if (!nodes.length || viewport.clientWidth < 50) return;
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + Math.max(208, n.width || 0)));
  const maxY = Math.max(...nodes.map((n, index) => n.y + ($('nodes').children[index]?.offsetHeight || 110)));
  camera.zoom = Math.min(1, Math.max(.12, Math.min((viewport.clientWidth - 36) / (maxX - minX), (viewport.clientHeight - 55) / (maxY - minY))));
  camera.x = 18 - minX * camera.zoom;
  camera.y = 18 - minY * camera.zoom;
  showCamera();
}

function widgetControl(node, input) {
  const value = Object.hasOwn(node.widgets, input.name) ? node.widgets[input.name] : input.defaultValue;
  let control;
  if (input.choices?.length) {
    control = element('select');
    const choices = input.choices.includes(value) || value === undefined ? input.choices : [value, ...input.choices];
    for (const [index, choice] of choices.entries()) {
      const option = element('option', '', String(choice));
      option.value = String(index);
      option.selected = Object.is(value, choice);
      control.append(option);
    }
    control.addEventListener('change', () => commit(setWidget(state.graph, node.id, input.name, choices[Number(control.value)])));
  } else {
    control = element(input.options.multiline ? 'textarea' : 'input');
    if (input.type === 'BOOLEAN') {
      control.type = 'checkbox';
      control.checked = Boolean(value);
    } else if (input.type === 'FLOAT' || input.type === 'INT') {
      control.type = 'number';
      control.step = input.type === 'INT' ? '1' : 'any';
      if (Number.isFinite(input.options.min)) control.min = String(input.options.min);
      if (Number.isFinite(input.options.max)) control.max = String(input.options.max);
      control.value = value ?? '';
    } else {
      control.value = value ?? '';
    }
    control.addEventListener('change', () => {
      if (!control.reportValidity()) return;
      let next = control.value;
      if (control.type === 'checkbox') next = control.checked;
      if (control.type === 'number') {
        if (!Number.isFinite(control.valueAsNumber)) return;
        next = control.valueAsNumber;
      }
      commit(setWidget(state.graph, node.id, input.name, next));
    });
  }
  control.disabled = !editable();
  const label = element('label', 'field');
  label.append(element('span', '', input.name), control);
  return label;
}

function renderInspector() {
  const inspector = $('inspector');
  inspector.replaceChildren();
  const node = getNode(state.selected);
  if (!node) {
    inspector.append(element('p', 'meta', 'Select a node to edit its inputs.'));
    return;
  }
  inspector.append(element('h2', '', node.title || node.type), element('p', 'meta', node.type + ' · #' + node.id));
  const def = state.catalog[node.type];
  if (!def) inspector.append(element('p', 'meta', 'This node is unavailable on the connected engine.'));
  for (const input of getNodeInputs(node, state.catalog)) {
    const link = state.graph.links.find((edge) => edge.to === node.id && edge.input === input.name);
    if (link) {
      const row = element('div', 'field');
      row.append(element('span', 'meta', input.name + ' ← #' + link.from));
      const unlink = button('Disconnect ' + input.name, () => commit(disconnect(state.graph, node.id, input.name)));
      unlink.disabled = !editable();
      row.append(unlink);
      inspector.append(row);
    } else if (input.widget) {
      inspector.append(widgetControl(node, input));
    } else {
      inspector.append(element('p', 'meta', input.name + ' · ' + input.type + (input.required ? ' · required' : '')));
    }
    if (input.options?.image_upload && editable()) {
      inspector.append(button('Upload image', () => {
        uploadTarget = { id: node.id, name: input.name };
        $('image-file').click();
      }));
    }
  }
  const remove = button('Delete node', () => {
    state.selected = null;
    if (state.output?.id === node.id) state.output = null;
    commit(removeNode(state.graph, node.id));
  });
  remove.disabled = !editable();
  inspector.append(remove);
}

function showDetails(view) {
  state.detailView = view;
  for (const [name, tab] of [['inspector', 'inspector'], ['jobs', 'jobs'], ['assets', 'assets']]) {
    $(name).hidden = view !== name;
    $(tab + '-tab').setAttribute('aria-pressed', String(view === name));
  }
  if (view === 'jobs') {
    renderQueue();
    refreshQueue({ reportErrors: true });
    refreshProgress();
  } else if (view === 'assets') {
    renderAssets();
    if (!state.library) refreshLibrary();
  }
}

function renderAssets() {
  const target = $('assets');
  target.replaceChildren();
  if (!state.connected) {
    target.append(element('p', 'meta', 'Connect ComfyUI to browse local models.'));
    return;
  }
  target.append(button('Refresh library', refreshLibrary));
  if (!state.library) return;
  const { folders, templates, embeddings } = state.library;
  target.append(element('h3', '', 'Model folders'));
  if (folders.length) {
    const select = element('select');
    const hint = element('option', '', 'Choose a folder');
    hint.value = '';
    select.setAttribute('aria-label', 'Model folder');
    select.append(hint);
    for (const folder of folders) {
      const option = element('option', '', folder);
      option.value = folder;
      option.selected = state.models?.folder === folder;
      select.append(option);
    }
    select.addEventListener('change', () => {
      if (select.value) loadModels(select.value);
    });
    target.append(select);
    if (state.models) {
      const { items, total, nextOffset, folder } = state.models;
      target.append(element('p', 'meta', total + ' files'));
      const list = element('ul', 'assets-list');
      for (const name of items) list.append(element('li', '', name));
      target.append(list);
      if (nextOffset != null) {
        const more = button('Load more', () => loadModels(folder, nextOffset));
        more.disabled = state.fetchingModels;
        target.append(more);
      }
    }
  } else target.append(element('p', 'meta', 'No model folders reported.'));
  target.append(element('p', 'meta', embeddings + ' embeddings reported'));
  target.append(element('h3', '', 'Installed node templates'));
  if (!templates.length) target.append(element('p', 'meta', 'No templates reported by this engine.'));
  else {
    const list = element('ul', 'assets-list');
    for (const { module, name } of templates) {
      const item = element('li');
      const open = button(name, () => openTemplate(module, name), 'list-button');
      open.title = module + ' / ' + name;
      open.disabled = !editable();
      item.append(open);
      list.append(item);
    }
    target.append(list);
  }
}

async function openTemplate(module, name) {
  if (!editable()) return;
  const url = state.url;
  try {
    const transfer = await rpc('template', { module, name }, url);
    const bytes = await receive(transfer, url);
    loadDocument(new TextDecoder().decode(bytes), { write: true });
    notice('Opened ' + name);
  } catch (error) { report(error); }
}

async function refreshLibrary() {
  if (!state.connected) return;
  const url = state.url;
  try {
    const library = await rpc('library', {}, url);
    if (url !== state.url) return;
    state.library = library;
    renderAssets();
  } catch (error) { report(error); }
}

async function loadModels(folder, offset = 0) {
  const url = state.url;
  const request = ++state.libraryRequest;
  const previous = state.models?.folder === folder && offset ? state.models.items : [];
  state.fetchingModels = true;
  try {
    const models = await rpc('models', { folder, offset }, url);
    if (request !== state.libraryRequest) return;
    state.models = { ...models, folder, items: [...previous, ...models.items] };
  } catch (error) { report(error); }
  finally {
    if (request === state.libraryRequest) {
      state.fetchingModels = false;
      renderAssets();
    }
  }
}

async function refreshProgress() {
  if (!state.connected || state.updatingProgress) return;
  const url = state.url;
  state.updatingProgress = true;
  try {
    const { cursor, sessionId } = state.progress;
    const progress = await rpc('progress', { clientId, cursor, ...(sessionId ? { sessionId } : {}) }, url);
    if (state.url !== url) return;
    state.progress = progress;
    let shouldRefresh = false;
    for (const event of progress.events) {
      if (!event.promptId || event.promptId !== state.currentRun?.id) continue;
      if (['execution_error', 'execution_interrupted', 'execution_success'].includes(event.kind) ||
          (event.kind === 'executing' && !event.nodeId)) {
        state.currentRun = null;
        shouldRefresh = true;
      } else if (event.kind === 'progress' || event.kind === 'executing') {
        state.currentRun = { id: event.promptId, nodeId: event.nodeId, value: event.value, max: event.max };
      }
    }
    for (const card of $('nodes').children) {
      card.classList.toggle('executing', card.dataset.nodeId === state.currentRun?.nodeId);
    }
    renderQueue();
    if (shouldRefresh) refreshQueue();
  } catch {
    if (url === state.url) state.progress.connection = 'disconnected';
  } finally {
    state.updatingProgress = false;
  }
}

function renderQueue() {
  const key = JSON.stringify([state.queue, state.connected, state.progress.connection, state.currentRun]);
  if (key === queueRenderKey) return;
  queueRenderKey = key;
  const target = $('jobs');
  target.replaceChildren(button('Refresh runs', () => refreshQueue({ reportErrors: true })));
  if (state.connected) {
    target.append(element('p', 'meta', state.progress.connection === 'connected' ? 'Live events connected' : 'Queue refresh active'));
  }
  const run = state.currentRun;
  if (run?.max > 0 && run.value >= 0) {
    const meter = element('progress');
    meter.max = run.max;
    meter.value = Math.min(run.max, run.value);
    meter.setAttribute('aria-label', 'Current node progress');
    target.append(meter, element('p', 'meta', 'Node #' + run.nodeId + ' · ' + run.value + '/' + run.max));
  }
  const groups = [
    ['Running', state.queue.running], ['Queued', state.queue.pending], ['History', state.queue.history],
  ];
  for (const [title, jobs] of groups) {
    target.append(element('h3', '', title));
    if (!jobs.length) target.append(element('p', 'meta', 'No runs.'));
    for (const job of jobs) {
      const row = element('div', 'job');
      const number = job.number == null ? '' : '#' + job.number + ' · ';
      row.append(element('p', 'meta', number + job.id.slice(0, 12) + (job.status ? ' · ' + job.status : '')));
      if (job.message) row.append(element('p', 'error-detail', job.message));
      if (title === 'Running') {
        row.append(button('Interrupt', () => changeQueue('interrupt', { promptId: job.id })));
      } else if (title === 'Queued') {
        row.append(button('Remove from queue', () => changeQueue('delete', { ids: [job.id] })));
      }
      for (const file of job.media ?? []) {
        row.append(button(file.filename, () => openMedia(file), 'list-button'));
      }
      target.append(row);
    }
  }
}

async function refreshQueue({ reportErrors = false } = {}) {
  if (!state.connected || state.updatingQueue) return;
  const url = state.url;
  state.updatingQueue = true;
  try {
    const queue = await rpc('queue', {}, url);
    if (url !== state.url) return;
    state.queue = queue;
    renderQueue();
  } catch (error) {
    if (reportErrors) report(error);
  } finally {
    state.updatingQueue = false;
  }
}

async function changeQueue(action, params) {
  try {
    await rpc(action, params);
    await refreshQueue({ reportErrors: true });
  } catch (error) { report(error); }
}

async function runWorkflow() {
  if (state.running || !state.connected) return;
  state.running = true;
  updateControls();
  try {
    const payload = { prompt: compilePrompt(state.graph, state.catalog), clientId, workflow: workflow() };
    await refreshProgress();
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const result = bytes.length < 60 * 1024
      ? await rpc('submit', payload)
      : await sendTransfer('submitStart', 'submitFinish', bytes, {});
    if (result.prompt_id) state.currentRun = { id: result.prompt_id };
    notice('Workflow queued' + (result.number == null ? '.' : ' as #' + result.number + '.'));
    $('detail').classList.add('open');
    $('detail').classList.remove('closed');
    showDetails('jobs');
  } catch (error) { report(error); }
  finally {
    state.running = false;
    updateControls();
  }
}

const mediaTypes = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska',
  'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/flac', 'audio/ogg', 'audio/mp4',
]);

async function openMedia(file) {
  const generation = ++state.previewToken;
  const url = state.url;
  $('media-name').textContent = file.filename;
  $('media-content').replaceChildren(element('p', 'meta', 'Loading output…'));
  $('save-media').disabled = true;
  if (!$('media-dialog').open) $('media-dialog').showModal();
  try {
    const transfer = await rpc('media', { file }, url);
    const bytes = await receive(transfer, url);
    if (generation !== state.previewToken) return;
    const contentType = transfer.contentType.split(';')[0];
    if (state.item?.objectUrl) URL.revokeObjectURL(state.item.objectUrl);
    state.item = { file, bytes, contentType };
    const kind = mediaTypes.has(contentType) ? contentType.split('/')[0] : null;
    if (kind) {
      const media = element(kind === 'image' ? 'img' : kind);
      if (kind === 'image') media.alt = file.filename;
      else media.controls = true;
      const objectUrl = URL.createObjectURL(new Blob([bytes], { type: contentType }));
      state.item.objectUrl = objectUrl;
      let retried = false;
      media.addEventListener('error', async () => {
        if (state.item?.objectUrl !== objectUrl) return;
        if (!retried && kind === 'video' && bytes.length <= 8 * 1024 * 1024) {
          retried = true;
          const reader = new FileReader();
          reader.addEventListener('load', () => {
            if (state.item?.objectUrl === objectUrl) media.src = reader.result;
          });
          reader.readAsDataURL(new Blob([bytes], { type: contentType }));
          return;
        }
        $('media-content').replaceChildren(element('p', 'meta', 'This file cannot be played in the Orca webview. Save it to open locally.'));
      });
      $('media-content').replaceChildren(media);
      media.src = objectUrl;
    } else {
      $('media-content').replaceChildren(element('p', 'meta', 'Preview unavailable for this file type.'));
    }
    $('save-media').disabled = false;
  } catch (error) {
    if (generation === state.previewToken) $('media-content').replaceChildren(element('p', 'error-detail', error.message));
  }
}

async function saveAs(suggestedName, mimeType, data) {
  if (!host?.files) throw new Error('Saving files requires the Orca desktop app.');
  await host.files.saveAs({ suggestedName, mimeType, data });
}

let uploadTarget;
$('image-file').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  const target = uploadTarget;
  event.target.value = '';
  if (!file || !target) return;
  try {
    if (file.size > 32 * 1024 * 1024) throw new Error('Choose an image no larger than 32 MiB.');
    const result = await sendTransfer('uploadStart', 'uploadFinish', new Uint8Array(await file.arrayBuffer()), { filename: file.name });
    if (!getNode(target.id)) {
      notice('Image uploaded. Its node was removed before the upload finished.');
      return;
    }
    const value = result.subfolder ? result.subfolder + '/' + result.name : result.name;
    const def = state.catalog[getNode(target.id).type];
    const input = getInputs(def).find((entry) => entry.name === target.name);
    if (input?.choices && !input.choices.includes(value)) {
      input.choices.push(value);
      if (Array.isArray(input.options.options) && input.options.options !== input.choices) input.options.options.push(value);
    }
    commit(setWidget(state.graph, target.id, target.name, value));
    notice('Image uploaded.');
  } catch (error) { report(error); }
});

viewport.addEventListener('pointerdown', (event) => {
  if (event.target.closest('.graph-node') || (event.button !== 0 && event.button !== 1)) return;
  state.output = null;
  selectNode(null);
  drag = { kind: 'pan', x: camera.x, y: camera.y, startX: event.clientX, startY: event.clientY };
  viewport.classList.add('dragging');
  viewport.setPointerCapture(event.pointerId);
});
viewport.addEventListener('pointermove', (event) => {
  if (!drag) return;
  const dx = event.clientX - drag.startX;
  const dy = event.clientY - drag.startY;
  if (drag.kind === 'pan') {
    camera.x = drag.x + dx;
    camera.y = drag.y + dy;
    showCamera();
  } else {
    drag.next = { x: Math.round(drag.x + dx / camera.zoom), y: Math.round(drag.y + dy / camera.zoom) };
    drag.card.style.left = drag.next.x + 'px';
    drag.card.style.top = drag.next.y + 'px';
    drawEdges();
  }
});
viewport.addEventListener('pointerup', () => {
  if (drag?.kind === 'node' && drag.next) commit(moveNode(state.graph, drag.id, drag.next));
  drag = null;
  viewport.classList.remove('dragging');
});
viewport.addEventListener('pointercancel', () => {
  drag = null;
  viewport.classList.remove('dragging');
  renderGraph();
});
viewport.addEventListener('wheel', (event) => {
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  zoomAt(event.deltaY > 0 ? .91 : 1.1, event.clientX - rect.left, event.clientY - rect.top);
}, { passive: false });
document.addEventListener('keydown', (event) => {
  if (event.target.closest('input, textarea, select') || $('media-dialog').open) return;
  if (event.key === 'Escape') {
    state.output = null;
    selectNode(null);
  }
  if (event.key === 'Delete' && state.selected && editable()) {
    const id = state.selected;
    state.selected = null;
    state.output = null;
    commit(removeNode(state.graph, id));
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) restore(editHistory.redo, editHistory.undo);
    else restore(editHistory.undo, editHistory.redo);
  }
});

$('connection').addEventListener('click', () => {
  $('engine-form').hidden = !$('engine-form').hidden;
  if (!$('engine-form').hidden) $('endpoint').focus();
});
$('engine-form').addEventListener('submit', (event) => {
  event.preventDefault();
  connectEngine($('endpoint').value.trim());
});
$('search').addEventListener('input', renderLibrary);
$('starter').addEventListener('click', () => {
  try {
    loadDocument(starterPrompt, { write: true });
    notice('Starter workflow ready. Run it to verify image output.');
  } catch (error) { report(error); }
});
$('run').addEventListener('click', runWorkflow);
$('import-button').addEventListener('click', () => $('workflow-file').click());
$('workflow-file').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || !editable()) return;
  try {
    const isPng = file.type === 'image/png' || file.name.toLowerCase().endsWith('.png');
    const limit = isPng ? 32 : 8;
    if (file.size > limit * 1024 * 1024) throw new Error('Choose a file no larger than ' + limit + ' MiB.');
    const json = isPng ? await readPngWorkflow(await file.arrayBuffer()) : await file.text();
    loadDocument(json, { write: true });
    notice('Workflow imported.');
  } catch (error) { report(error); }
});
$('export').addEventListener('click', () => {
  $('export-menu').open = false;
  if (state.invalidDocument) return;
  try {
    saveAs('workflow.horizon.json', 'application/json', JSON.stringify(workflow(), null, 2) + '\n').catch(report);
  } catch (error) { report(error); }
});
$('export-api').addEventListener('click', () => {
  $('export-menu').open = false;
  try {
    const text = JSON.stringify(compilePrompt(state.graph, state.catalog), null, 2) + '\n';
    saveAs('prompt.api.json', 'application/json', text).catch(report);
  } catch (error) { report(error); }
});
$('close-media').addEventListener('click', () => $('media-dialog').close());
$('media-dialog').addEventListener('close', () => {
  state.previewToken++;
  if (state.item?.objectUrl) URL.revokeObjectURL(state.item.objectUrl);
  state.item = null;
  $('media-content').replaceChildren();
});
$('save-media').addEventListener('click', () => {
  const item = state.item;
  if (item) saveAs(item.file.filename.split(/[\\/]/).at(-1), item.contentType, item.bytes).catch(report);
});
$('jobs-tab').addEventListener('click', () => showDetails('jobs'));
$('inspector-tab').addEventListener('click', () => showDetails('inspector'));
$('assets-tab').addEventListener('click', () => showDetails('assets'));
$('zoom-out').addEventListener('click', () => zoomAt(1 / 1.2));
$('zoom-in').addEventListener('click', () => zoomAt(1.2));
$('fit').addEventListener('click', fit);
for (const [id, other, control] of [
  ['library', 'detail', 'toggle-library'],
  ['detail', 'library', 'toggle-inspector'],
]) {
  $(control).addEventListener('click', () => {
    $(id).classList.toggle('open');
    $(id).classList.toggle('closed');
    $(other).classList.remove('open');
  });
}
setInterval(() => {
  if (state.detailView === 'jobs' || state.queue.running.length || state.queue.pending.length || state.currentRun) refreshQueue();
}, 2500);
setInterval(() => {
  if (state.detailView === 'jobs' || state.currentRun) refreshProgress();
}, 1200);

function openEditorDocument(text) {
  try { loadDocument(text?.trim() || { nodes: [], links: [], version: 0.4 }); }
  catch (error) {
    state.invalidDocument = true;
    state.graph = createGraph();
    state.pendingDocument = null;
    state.selected = null;
    report(error);
    updateControls();
    renderGraph();
    renderInspector();
  }
}

async function initialize() {
  showCamera();
  renderLibrary();
  renderGraph();
  renderInspector();
  renderQueue();
  if (!host) return;
  if (document.body.dataset.surface === 'editor') {
    if (!host.document) throw new Error('The workflow editor requires Orca desktop.');
    state.session = await host.document.session();
    state.session.onReplace(openEditorDocument);
    openEditorDocument(state.session.value);
  } else {
    const draft = await host.storage.get('draft');
    if (draft) loadDocument(draft);
  }
  const url = await host.storage.get('endpoint');
  if (typeof url === 'string') {
    $('endpoint').value = url;
    await connectEngine(url);
  }
}
initialize().catch(report);
