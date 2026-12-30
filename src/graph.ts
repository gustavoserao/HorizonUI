export type NodeId = string | number;
export type SlotType = string | string[] | number;
export type WidgetValues = Record<string, unknown>;

export interface Position {
  x: number;
  y: number;
}

export interface InputOptions extends Record<string, unknown> {
  default?: unknown;
  min?: number;
  max?: number;
  options?: unknown[];
  hidden?: boolean;
  forceInput?: boolean;
  defaultInput?: boolean;
  control_after_generate?: boolean;
  multiline?: boolean;
  image_upload?: boolean;
  video_upload?: boolean;
  tooltip?: string;
}

export type InputDescriptor = [string | unknown[], InputOptions?];
export type InputDescriptors = Record<string, InputDescriptor>;

export interface InputGroups {
  required?: InputDescriptors;
  optional?: InputDescriptors;
  hidden?: Record<string, unknown>;
}

export interface NodeDefinition extends Record<string, unknown> {
  name?: string;
  display_name?: string;
  category?: string;
  description?: string;
  input?: InputGroups;
  input_order?: Partial<Record<keyof InputGroups, string[]>>;
  output?: SlotType[];
  output_name?: string[];
  output_node?: boolean;
}

export type Catalog = Record<string, NodeDefinition>;

export interface DynamicComboOption {
  key: string;
  inputs?: InputGroups;
  input_order?: NodeDefinition["input_order"];
}

export interface GraphInput {
  name: string;
  type: SlotType;
  declaredType: string;
  options: InputOptions;
  choices?: unknown[];
  required: boolean;
  widget: boolean;
  defaultValue?: unknown;
  dynamic: boolean;
}

export interface GraphOutput {
  name: string;
  type: SlotType;
  slot: number;
}

interface SavedPort extends Record<string, unknown> {
  name: string;
  type?: SlotType;
  widget?: { name: string };
  link?: NodeId | null;
  links?: NodeId[] | null;
}

interface SavedWorkflowNode extends Record<string, unknown> {
  id: NodeId;
  type: string;
  title?: string;
  pos?: ArrayLike<number>;
  size?: ArrayLike<number>;
  inputs?: SavedPort[];
  outputs?: SavedPort[];
  widgets_values?: WidgetValues | unknown[];
  widgets_names?: string[];
  mode?: number;
}

export type LegacyWorkflowLink = [NodeId, NodeId, NodeId, NodeId, NodeId, SlotType, ...unknown[]];

export interface SavedWorkflowLink extends Record<string, unknown> {
  id: NodeId;
  origin_id: NodeId;
  origin_slot: NodeId;
  target_id: NodeId;
  target_slot: NodeId;
  type: SlotType;
}

interface WorkflowState extends Record<string, unknown> {
  lastNodeId?: number;
  lastLinkId?: number;
  lastGroupid?: number;
  lastRerouteId?: number;
}

type WorkflowMetadata = Record<string, unknown> & {
  last_node_id?: NodeId;
  last_link_id?: NodeId;
  version?: number;
  state?: WorkflowState;
};

export interface WorkflowDocument extends WorkflowMetadata {
  version: number;
  nodes: SavedWorkflowNode[];
  links: (LegacyWorkflowLink | SavedWorkflowLink)[];
}

export interface ApiPromptNode extends Record<string, unknown> {
  class_type: string;
  inputs: WidgetValues;
  _meta?: Record<string, unknown> & { title?: string };
}

export type ApiPrompt = Record<string, ApiPromptNode>;

export interface GraphNode extends Position {
  id: string;
  type: string;
  title: string;
  width: number;
  height: number;
  widgets: WidgetValues;
  source?: SavedWorkflowNode;
  sourceWidgetsLoaded?: boolean;
  editedWidgets?: string[];
  api?: ApiPromptNode;
}

export interface GraphLink {
  id: NodeId;
  from: string;
  output: number;
  to: string;
  input: string;
  inputSlot: number;
  type?: SlotType;
  source?: Record<string, unknown> | unknown[];
}

export interface Graph {
  nodes: GraphNode[];
  links: GraphLink[];
  nextNodeId: number;
  nextLinkId: number;
  source?: WorkflowMetadata;
}

const scalarTypes = new Set(["BOOLEAN", "FLOAT", "INT", "STRING", "COMBO"]);
const dynamicCombo = "COMFY_DYNAMICCOMBO_V3";
const generationControls = new Set(["fixed", "increment", "decrement", "randomize"]);
const frontEndNodes = new Set(["Note", "MarkdownNote", "PrimitiveNode", "Reroute"]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function own<Value>(object: Record<string, Value> | undefined, key: string): Value | undefined {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

function definitionFor(catalog: Catalog, type: string): NodeDefinition | undefined {
  return own(catalog, type);
}

function geometry(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nodeId(value: unknown): value is NodeId {
  return typeof value === "number" && Number.isSafeInteger(value) ||
    typeof value === "string" && value.length > 0;
}

function slotIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function savedSlot(value: unknown): unknown {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
}

function defaultWidget(type: string, choices: unknown[] | undefined, options: InputOptions): unknown {
  if (Object.hasOwn(options, "default")) return options.default;
  if (choices) return choices[0];
  if (type === "STRING") return "";
  if (type === "BOOLEAN") return false;
  if (type === "INT" || type === "FLOAT") return Math.max(0, options.min ?? 0);
}

function walkInputs(definition: NodeDefinition | undefined, read: (input: GraphInput) => unknown,
    includeHidden = false, prefix = ""): GraphInput[] {
  const result: GraphInput[] = [];
  for (const kind of ["required", "optional"] as const) {
    const descriptors = definition?.input?.[kind] ?? {};
    const order = definition?.input_order?.[kind] ?? [];
    for (const name of new Set([...order, ...Object.keys(descriptors)])) {
      const descriptor = own(descriptors, name);
      if (!Array.isArray(descriptor)) continue;
      const [declaredType, rawOptions] = descriptor;
      const options = record(rawOptions) ? rawOptions : {};
      if (options.hidden && !includeHidden) continue;
      const branches = declaredType === dynamicCombo && Array.isArray(options.options)
        ? options.options.filter((option): option is DynamicComboOption => record(option) && typeof option.key === "string")
        : undefined;
      const choices = Array.isArray(declaredType) ? declaredType :
        (branches?.map((branch) => branch.key) ??
          (declaredType === "COMBO" && Array.isArray(options.options) ? options.options : undefined));
      const type = typeof declaredType === "string" && !choices ? declaredType : "COMBO";
      const widget = scalarTypes.has(type) && !options.forceInput && !options.defaultInput;
      const input = { name: prefix + name, type, declaredType: typeof declaredType === "string" ? declaredType : "COMBO",
        options, choices, required: kind === "required",
        widget, defaultValue: defaultWidget(type, choices, options), dynamic: branches !== undefined };
      result.push(input);
      const value = read(input);
      const selection = branches?.find((branch) => branch.key === (value ?? input.defaultValue));
      if (selection) {
        result.push(...walkInputs({ input: selection.inputs, input_order: selection.input_order },
          read, includeHidden, input.name + "."));
      }
    }
  }
  return result;
}

export function getInputs(definition: NodeDefinition | undefined, widgets: WidgetValues = {}): GraphInput[] {
  return walkInputs(definition, (input) => own(widgets, input.name));
}

export function getOutputs(definition: NodeDefinition | undefined): GraphOutput[] {
  return (definition?.output ?? []).map((type, slot) => ({
    name: definition?.output_name?.[slot] ?? String(type),
    type,
    slot,
  }));
}

function readSavedWidgets(source: Partial<SavedWorkflowNode>, definition: NodeDefinition | undefined):
    { widgets: WidgetValues; controls: Map<string, string>; tail: unknown[] } {
  const values = source.widgets_values;
  const controls = new Map<string, string>();
  if (record(values)) return { widgets: { ...values }, controls, tail: [] };
  if (!Array.isArray(values)) return { widgets: {}, controls, tail: [] };
  const names = source.widgets_names;
  if (Array.isArray(names) && names.length === values.length) {
    const widgets = Object.fromEntries(names.flatMap((name, index): [string, unknown][] =>
      typeof name === "string" ? [[name, values[index]]] : []));
    return { widgets, controls, tail: [] };
  }

  const entries: [string, unknown][] = [];
  let index = 0;
  walkInputs(definition, (input) => {
    const saved = Array.isArray(source.inputs) ? source.inputs.find((slot) => slot?.name === input.name) : undefined;
    if (input.options.hidden && !saved?.widget) return;
    if ((!input.widget && !saved?.widget) || index >= values.length) return;
    const value = values[index++];
    entries.push([input.name, value]);
    const control = values[index];
    if (input.options.control_after_generate && typeof control === "string" && generationControls.has(control)) {
      controls.set(input.name, control);
      index++;
    }
    return value;
  }, true);
  return { widgets: Object.fromEntries(entries), controls, tail: values.slice(index) };
}

function saveVideoUsesDynamicCodec(definition: NodeDefinition | undefined): boolean {
  return definition?.name === "SaveVideo" && own(definition.input?.optional, "codec")?.[1]?.hidden === true;
}

function widgetValues(node: GraphNode, definition: NodeDefinition | undefined): WidgetValues {
  const edited = node.editedWidgets ?? [];
  const saved = node.sourceWidgetsLoaded ? {} : readSavedWidgets(node.source ?? {}, definition).widgets;
  const entries = Object.entries(saved).filter(([name]) => !edited.some((parent) => name.startsWith(parent + ".")));
  const widgets = { ...Object.fromEntries(entries), ...node.widgets };
  if (!saveVideoUsesDynamicCodec(definition)) return widgets;

  // Older SaveVideo workflows stored the codec alongside the selected format.
  for (const [name, value] of Object.entries(widgets)) {
    if (name !== "codec" && !name.startsWith("codec.")) continue;
    const modernName = "format." + name;
    const wasEdited = edited.some((parent) => modernName === parent || modernName.startsWith(parent + "."));
    if (!wasEdited && own(widgets, modernName) == null) widgets[modernName] = value;
  }
  return widgets;
}

export function createGraph(): Graph {
  return { nodes: [], links: [], nextNodeId: 1, nextLinkId: 1 };
}

function nextAvailable(start: number, used: ReadonlySet<string>): number {
  let id = Number.isSafeInteger(start) && start > 0 ? start : 1;
  while (used.has(String(id))) id = id >= Number.MAX_SAFE_INTEGER ? 1 : id + 1;
  return id;
}

function graphNode(graph: Graph, id: NodeId): GraphNode {
  const node = graph.nodes.find((candidate) => candidate.id === String(id));
  if (!node) throw new Error(`Node "${id}" does not exist.`);
  return node;
}

export function addNode(graph: Graph, catalog: Catalog, type: string, position: Partial<Position> = {}): Graph {
  const definition = definitionFor(catalog, type);
  if (!definition) throw new Error(`Node type "${type}" is unavailable on the connected engine.`);
  const id = nextAvailable(graph.nextNodeId, new Set(graph.nodes.map((node) => node.id)));
  const inputs = getInputs(definition);
  const node: GraphNode = {
    id: String(id),
    type,
    title: definition.display_name ?? definition.name ?? type,
    x: geometry(position.x, 60),
    y: geometry(position.y, 60),
    width: 232,
    height: 140,
    widgets: Object.fromEntries(inputs.flatMap((input): [string, unknown][] =>
      input.widget && input.defaultValue !== undefined ? [[input.name, structuredClone(input.defaultValue)]] : [])),
  };
  return { ...graph, nodes: [...graph.nodes, node], nextNodeId: id + 1 };
}

function updateNode(graph: Graph, id: NodeId, update: (node: GraphNode) => GraphNode): Graph {
  const node = graphNode(graph, id);
  return { ...graph, nodes: graph.nodes.map((candidate) => candidate === node ? update(node) : candidate) };
}

export function moveNode(graph: Graph, id: NodeId, position: Position): Graph {
  return updateNode(graph, id, (node) => ({
    ...node,
    x: geometry(position.x, node.x),
    y: geometry(position.y, node.y),
  }));
}

export function setWidget(graph: Graph, id: NodeId, name: string, value: unknown): Graph {
  return updateNode(graph, id, (node) => {
    if (own(node.widgets, name) === value) return node;
    const remaining = Object.entries(node.widgets).filter(([key]) => !key.startsWith(name + "."));
    return {
      ...node,
      widgets: { ...Object.fromEntries(remaining), [name]: value },
      editedWidgets: [...new Set([...(node.editedWidgets ?? []), name])],
    };
  });
}

export function removeNode(graph: Graph, id: NodeId): Graph {
  const node = graphNode(graph, id);
  return {
    ...graph,
    nodes: graph.nodes.filter((candidate) => candidate !== node),
    links: graph.links.filter((link) => link.from !== node.id && link.to !== node.id),
  };
}

export function disconnect(graph: Graph, toId: NodeId, inputName: string): Graph {
  return { ...graph, links: graph.links.filter((link) => link.to !== String(toId) || link.input !== inputName) };
}

function matchingTypes(output?: SlotType, input?: SlotType): boolean {
  if (!output || !input || output === "*" || input === "*") return true;
  const accepts = new Set(String(input).split(",").map((type) => type.trim()));
  return String(output).split(",").some((type) => accepts.has(type.trim()));
}

function savedPorts(node: GraphNode, kind: "inputs" | "outputs"): SavedPort[] {
  const ports = node.source?.[kind];
  return Array.isArray(ports) ? ports : [];
}

export function getNodeInputs(node: GraphNode, catalog: Catalog): GraphInput[] {
  const definition = definitionFor(catalog, node.type);
  const widgets = widgetValues(node, definition);
  const all = walkInputs(definition, (input) => own(widgets, input.name), true);
  const hidden = all.filter((input) => input.options.hidden).map((input) => input.name);
  const inputs = all.filter((input) => !hidden.some((name) => input.name === name || input.name.startsWith(name + ".")));
  const names = new Set(inputs.map((input) => input.name));
  const dynamicRoots = inputs.filter((input) => input.dynamic).map((input) => input.name);
  const available = savedPorts(node, "inputs").filter((input) => !names.has(input.name) &&
    !hidden.some((name) => input.name === name || input.name.startsWith(name + ".")) &&
    !dynamicRoots.some((name) => input.name.startsWith(name + ".")));
  return [...inputs, ...available.map((port): GraphInput => ({
    ...port, type: port.type ?? "*", declaredType: String(port.type ?? "*"),
    widget: Boolean(port.widget), required: false, options: {}, dynamic: false,
    defaultValue: own(widgets, port.name),
  }))];
}

export function getNodeOutputs(node: GraphNode, catalog: Catalog): GraphOutput[] {
  const outputs = getOutputs(definitionFor(catalog, node.type));
  return [...outputs, ...savedPorts(node, "outputs").slice(outputs.length)
    .map((output, index) => ({ ...output, type: output.type ?? "*", slot: outputs.length + index }))];
}

function nodeInput(node: GraphNode, catalog: Catalog, name: string): GraphInput | undefined {
  return getNodeInputs(node, catalog).find((input) => input.name === name);
}

function nodeOutput(node: GraphNode, catalog: Catalog, slot: number): GraphOutput | undefined {
  return getNodeOutputs(node, catalog)[slot];
}

function checkConnection(graph: Graph, catalog: Catalog, link: Omit<GraphLink, "inputSlot">): void {
  const origin = graphNode(graph, link.from);
  const target = graphNode(graph, link.to);
  const output = nodeOutput(origin, catalog, link.output);
  const input = nodeInput(target, catalog, link.input);
  if (!output && definitionFor(catalog, origin.type)) {
    throw new Error(`${origin.title} has no output at slot ${link.output}.`);
  }
  if (!input && definitionFor(catalog, target.type) && !Object.hasOwn(target.widgets, link.input)) {
    const definition = definitionFor(catalog, target.type);
    if (!definition?.input?.hidden?.[link.input] && !target.api) {
      throw new Error(`${target.title} has no input named "${link.input}".`);
    }
  }
  if (!matchingTypes(output?.type, input?.type)) {
    throw new Error(`Cannot connect ${origin.title} (${output?.type}) to ${target.title}.${link.input} (${input?.type}).`);
  }
}

function createsCycle(links: GraphLink[], from: string, to: string): boolean {
  const forward = new Map<string, string[]>();
  for (const link of links) {
    const neighbors = forward.get(link.from) ?? [];
    neighbors.push(link.to);
    forward.set(link.from, neighbors);
  }
  const visited = new Set<string>();
  const remaining = [to];
  for (let node = remaining.pop(); node !== undefined; node = remaining.pop()) {
    if (node === from) return true;
    if (visited.has(node)) continue;
    visited.add(node);
    remaining.push(...forward.get(node) ?? []);
  }
  return false;
}

function makeInputPorts(node: GraphNode, catalog: Catalog, links: Omit<GraphLink, "inputSlot">[]): SavedPort[] {
  const definition = definitionFor(catalog, node.type);
  const widgets = widgetValues(node, definition);
  const inputs = getInputs(definition, widgets);
  const current = new Set(inputs.map((input) => input.name));
  const dynamicRoots = inputs.filter((input) => input.dynamic).map((input) => input.name);
  const ports = savedPorts(node, "inputs")
    .filter((input) => current.has(input.name) || !dynamicRoots.some((root) => input.name.startsWith(root + ".")))
    .map((input) => ({ ...input }));
  const names = new Set(ports.map((input) => input.name));
  const used = new Set(links.map((link) => link.input));
  for (const input of inputs) {
    if (names.has(input.name) || (input.widget && !used.has(input.name) && !input.dynamic &&
        !dynamicRoots.some((root) => input.name.startsWith(root + ".")))) continue;
    ports.push({
      name: input.name,
      type: input.dynamic ? input.declaredType : input.type,
      ...(input.widget ? { widget: { name: input.name } } : {}),
    });
    names.add(input.name);
  }
  for (const link of links) {
    if (names.has(link.input)) continue;
    ports.push({ name: link.input, type: link.type ?? "*" });
    names.add(link.input);
  }
  return ports;
}

export function connect(graph: Graph, catalog: Catalog, fromId: NodeId, outputIndex: number,
    toId: NodeId, inputName: string): Graph {
  const from = graphNode(graph, fromId);
  const to = graphNode(graph, toId);
  if (!slotIndex(outputIndex)) throw new Error("Select a valid output slot.");
  if (typeof inputName !== "string") throw new Error("Select a valid input.");
  if (!nodeOutput(from, catalog, outputIndex) || !nodeInput(to, catalog, inputName)) {
    throw new Error("The selected input or output no longer exists.");
  }

  const graphWithoutLink = disconnect(graph, to.id, inputName);
  const { links } = graphWithoutLink;
  const id = nextAvailable(graph.nextLinkId, new Set(graph.links.map((link) => String(link.id))));
  const link = { id, from: from.id, output: outputIndex, to: to.id, input: inputName };
  checkConnection(graph, catalog, link);
  if (createsCycle(links, from.id, to.id)) throw new Error("This connection would create a cycle.");
  const incoming = links.filter((entry) => entry.to === to.id);
  const inputSlot = makeInputPorts(to, catalog, [...incoming, link]).findIndex((input) => input.name === inputName);
  const type = nodeOutput(from, catalog, outputIndex)?.type ?? "COMBO";
  return { ...graph, links: [...links, { ...link, inputSlot, type }], nextLinkId: id + 1 };
}

function readWorkflowLink(value: unknown): { id: unknown; from: string; output: unknown; to: string;
  inputSlot: unknown; type: unknown; source: Record<string, unknown> | unknown[] } {
  if (Array.isArray(value)) {
    const [id, from, output, to, inputSlot, type] = value;
    return { id, from: String(from), output: savedSlot(output), to: String(to), inputSlot: savedSlot(inputSlot),
      type, source: value };
  }
  if (record(value)) {
    const { id, origin_id, origin_slot, target_id, target_slot, type } = value;
    return { id, from: String(origin_id), output: savedSlot(origin_slot), to: String(target_id),
      inputSlot: savedSlot(target_slot), type, source: value };
  }
  throw new Error("The workflow contains an invalid link.");
}

function makeCounters(nodes: GraphNode[], links: GraphLink[], source?: WorkflowMetadata) {
  const nodeStart = source?.last_node_id ?? source?.state?.lastNodeId;
  const linkStart = source?.last_link_id ?? source?.state?.lastLinkId;
  const nextId = (start: NodeId | undefined, entries: { id: NodeId }[]) => {
    let max = 0;
    for (const value of [start, ...entries.map((entry) => entry.id)]) {
      const number = Number(value);
      if (Number.isSafeInteger(number) && String(number) === String(value)) max = Math.max(max, number);
    }
    return nextAvailable(max + 1, new Set(entries.map((entry) => String(entry.id))));
  };
  return { nextNodeId: nextId(nodeStart, nodes), nextLinkId: nextId(linkStart, links) };
}

function checkDistinctIds(kind: string, values: { id: NodeId }[]): void {
  const seen = new Set();
  for (const { id } of values) {
    if (seen.has(String(id))) throw new Error(`The workflow contains duplicate ${kind} ID "${id}".`);
    seen.add(String(id));
  }
}

function importSavedWorkflow(source: WorkflowMetadata & { nodes: unknown[] }, catalog: Catalog): Graph {
  const nodes = source.nodes.map((saved, index): GraphNode => {
    if (!record(saved) || !nodeId(saved.id) || typeof saved.type !== "string" || !saved.type) {
      throw new Error(`Workflow node ${index + 1} has no valid ID or type.`);
    }
    for (const kind of ["inputs", "outputs"] as const) {
      const ports = saved[kind];
      if (ports != null && (!Array.isArray(ports) ||
          ports.some((port: unknown) => !record(port) || typeof port.name !== "string"))) {
        throw new Error(`Workflow node "${saved.id}" has invalid ${kind}.`);
      }
    }
    const stored = saved as SavedWorkflowNode;
    const definition = definitionFor(catalog, stored.type);
    const node: GraphNode = {
      id: String(stored.id), type: stored.type,
      title: typeof stored.title === "string" ? stored.title : definition?.display_name ?? stored.type,
      x: geometry(stored.pos?.[0], 60 + (index % 4) * 290),
      y: geometry(stored.pos?.[1], 60 + Math.floor(index / 4) * 220),
      width: geometry(stored.size?.[0], 232), height: geometry(stored.size?.[1], 140),
      widgets: readSavedWidgets(stored, definition).widgets, source: stored, sourceWidgetsLoaded: Boolean(definition),
    };
    return { ...node, widgets: widgetValues(node, definition) };
  });
  checkDistinctIds("node", nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (source.links != null && !Array.isArray(source.links)) throw new Error("Workflow links must be an array.");
  const links = (source.links ?? []).map((value: unknown): GraphLink => {
    const link = readWorkflowLink(value);
    const target = byId.get(link.to);
    if (!nodeId(link.id) || !byId.has(link.from) || !target ||
        !slotIndex(link.output) || !slotIndex(link.inputSlot)) {
      throw new Error(`Workflow link "${link.id}" references a missing node or an invalid slot.`);
    }
    const input = savedPorts(target, "inputs")[link.inputSlot];
    if (!input || typeof input.name !== "string") {
      throw new Error(`Workflow link "${link.id}" references unavailable input slot ${link.inputSlot} on ${target.title}.`);
    }
    const { id, from, output, to, inputSlot, source } = link;
    return { id, from, output, to, inputSlot, type: link.type as SlotType | undefined, source, input: input.name };
  });
  checkDistinctIds("link", links);
  return { nodes, links, ...makeCounters(nodes, links, source), source };
}

function linkValue(value: unknown): value is [string, number] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && slotIndex(value[1]);
}

function importApiPrompt(prompt: Record<string, unknown>, catalog: Catalog): Graph {
  const options = Object.entries(prompt);
  if (!options.length || options.some(([id, node]) => !nodeId(id) || !record(node) ||
      typeof node.class_type !== "string" || !node.class_type || !record(node.inputs))) {
    throw new Error("Choose a ComfyUI workflow JSON or a ComfyUI API prompt.");
  }
  const links: GraphLink[] = [];
  const nodes = options.map(([id, raw], index): GraphNode => {
    const api = raw as ApiPromptNode;
    const definition = definitionFor(catalog, api.class_type);
    const node = {
      id, api, type: api.class_type,
      title: typeof api._meta?.title === "string" ? api._meta.title : definition?.display_name ?? api.class_type,
      x: 60 + (index % 4) * 290,
      y: 60 + Math.floor(index / 4) * 220,
      width: 232, height: 140,
    };
    const widgets: [string, unknown][] = [];
    const inputs: string[] = [];
    const ports = new Map(getInputs(definition, api.inputs).map((port) => [port.name, port]));
    for (const [name, value] of Object.entries(api.inputs)) {
      const input = ports.get(name);
      if (linkValue(value) && (Object.hasOwn(prompt, value[0]) || (input && !input.widget))) {
        const [from, output] = value;
        if (!Object.hasOwn(prompt, from)) throw new Error(`API prompt input "${name}" references missing node "${from}".`);
        inputs.push(name);
        links.push({ id: links.length + 1, from, output, to: id, input: name, inputSlot: inputs.length - 1 });
      } else {
        widgets.push([name, value]);
      }
    }
    const populated = { ...node, widgets: Object.fromEntries(widgets) };
    return { ...populated, widgets: widgetValues(populated, definition) };
  });
  return { nodes, links, ...makeCounters(nodes, links) };
}

export function importWorkflow(jsonOrObject: unknown, catalog: Catalog = {}): Graph {
  const source: unknown = typeof jsonOrObject === "string" ? JSON.parse(jsonOrObject.replace(/^\uFEFF/, "")) :
    structuredClone(jsonOrObject);
  if (!record(source)) throw new Error("Workflow JSON must contain an object.");
  if (Array.isArray(source.nodes)) return importSavedWorkflow({ ...source, nodes: source.nodes }, catalog);
  const prompt = record(source.prompt) && !source.prompt.class_type ? source.prompt : source;
  return importApiPrompt(prompt, catalog);
}

function exportWidgets(node: GraphNode, catalog: Catalog): WidgetValues | unknown[] {
  const saved = node.source?.widgets_values;
  const definition = definitionFor(catalog, node.type);
  const widgets = widgetValues(node, definition);
  const selected = getInputs(definition, widgets);
  const defaults = Object.fromEntries(selected.flatMap((input): [string, unknown][] =>
    input.widget && input.defaultValue !== undefined ? [[input.name, input.defaultValue]] : []));
  if (record(saved)) return { ...defaults, ...widgets };
  const names = node.source?.widgets_names;
  if (Array.isArray(saved) && Array.isArray(names) && names.length === saved.length) {
    return saved.map((value, index) => own(widgets, names[index]) ?? value);
  }
  const inputDefinitions = walkInputs(definition, (input) => own(widgets, input.name), true);
  if (!inputDefinitions.length && Array.isArray(saved)) return saved;
  if (!inputDefinitions.length) return widgets;
  const values: unknown[] = [];
  const { controls, tail } = readSavedWidgets(node.source ?? {}, definition);
  for (const input of inputDefinitions) {
    const port = savedPorts(node, "inputs").find((item) => item.name === input.name);
    if (input.options.hidden && !port?.widget) continue;
    if (!input.widget && !port?.widget) continue;
    values.push(own(widgets, input.name) ?? input.defaultValue ?? null);
    if (input.options.control_after_generate) {
      const control = controls.get(input.name);
      if (control || !Array.isArray(saved)) values.push(control ?? "fixed");
    }
  }
  return [...values, ...tail];
}

function exportedNodeId(node: GraphNode): NodeId {
  if (node.source) return node.source.id;
  const numeric = Number(node.id);
  return Number.isSafeInteger(numeric) && String(numeric) === node.id ? numeric : node.id;
}

export function exportWorkflow(graph: Graph, catalog: Catalog = {}): WorkflowDocument {
  const original: WorkflowMetadata = graph.source ?? {};
  const version = original.version ?? 0.4;
  const versionOne = version === 1;
  const ids = new Map(graph.nodes.map((node) => [node.id, exportedNodeId(node)]));
  const inputSlots = new Map<string, number>();
  const nodes = graph.nodes.map((node, index): SavedWorkflowNode => {
    const source: Partial<SavedWorkflowNode> = node.source ?? {};
    const incoming = graph.links.filter((link) => link.to === node.id);
    const outgoing = graph.links.filter((link) => link.from === node.id);
    const inputs = makeInputPorts(node, catalog, incoming).map((input, slot) => {
      const link = incoming.find((entry) => entry.input === input.name);
      if (link) inputSlots.set(String(link.id), slot);
      return { ...input, link: link?.id ?? null };
    });
    const sourceOutputs = savedPorts(node, "outputs");
    const definitionOutputs = getOutputs(definitionFor(catalog, node.type));
    const outputCount = Math.max(sourceOutputs.length, definitionOutputs.length,
      ...outgoing.map((link) => link.output + 1));
    const outputs = Array.from({ length: outputCount }, (_, slot) => {
      const definition = definitionOutputs[slot];
      const existing = sourceOutputs[slot];
      const links = outgoing.filter((link) => link.output === slot);
      return { ...existing, name: existing?.name ?? definition?.name ?? String(slot),
        type: existing?.type ?? definition?.type ?? links[0]?.type ?? "*",
        links: links.length ? links.map((link) => link.id) : null };
    });
    return {
      ...source,
      id: exportedNodeId(node),
      type: node.type,
      title: node.title,
      pos: [node.x, node.y],
      size: [node.width, node.height],
      flags: source.flags ?? {},
      order: source.order ?? index,
      mode: source.mode ?? 0,
      properties: source.properties ?? { "Node name for S&R": node.type },
      inputs,
      outputs,
      widgets_values: exportWidgets(node, catalog),
    };
  });
  const links = graph.links.map((link): LegacyWorkflowLink | SavedWorkflowLink => {
    const from = ids.get(link.from) ?? link.from;
    const to = ids.get(link.to) ?? link.to;
    const inputSlot = inputSlots.get(String(link.id)) ?? link.inputSlot;
    const type = link.type ?? "*";
    return versionOne
      ? { ...(record(link.source) ? link.source : {}), id: link.id, origin_id: from, origin_slot: link.output,
        target_id: to, target_slot: inputSlot, type }
      : [link.id, from, link.output, to, inputSlot, type,
        ...(Array.isArray(link.source) ? link.source.slice(6) : [])];
  });
  const lastNodeId = Math.max(graph.nextNodeId - 1, 0);
  const lastLinkId = Math.max(graph.nextLinkId - 1, 0);
  const fields = { ...original, version, nodes, links };
  if (versionOne) {
    return { ...fields, state: { lastGroupid: 0, lastRerouteId: 0, ...original.state, lastNodeId, lastLinkId } };
  }
  return { ...fields, last_node_id: lastNodeId, last_link_id: lastLinkId,
    groups: original.groups ?? [], config: original.config ?? {}, extra: original.extra ?? {} };
}

function validateWidget(node: GraphNode, schema: GraphInput | undefined, value: unknown): void {
  if (!schema || value === undefined) return;
  const { type, choices, options, name } = schema;
  const prefix = `${node.title}.${name}`;
  if (type === "FLOAT" || type === "INT") {
    if (typeof value !== "number" || !Number.isFinite(value) || (type === "INT" && !Number.isInteger(value))) {
      throw new Error(`${prefix} needs ${type === "INT" ? "an integer" : "a number"}.`);
    }
    if ((options.min !== undefined && Number.isFinite(options.min) && value < options.min) ||
        (options.max !== undefined && Number.isFinite(options.max) && value > options.max)) {
      throw new Error(`${prefix} is outside the engine's accepted range.`);
    }
  }
  if (type === "BOOLEAN" && typeof value !== "boolean") throw new Error(`${prefix} needs a boolean.`);
  if (type === "STRING" && typeof value !== "string") throw new Error(`${prefix} needs text.`);
  if (choices?.length && !choices.includes(value) && !options.remote) {
    throw new Error(`${prefix} value "${value}" is unavailable on the connected engine.`);
  }
}

function resolveFrontEndValue(node: GraphNode): unknown {
  const stored = node.source?.widgets_values;
  if (Array.isArray(stored) && stored.length) return stored[0];
  const [value] = Object.values(node.widgets);
  if (value === undefined) throw new Error(`Set a value on ${node.title} before running this workflow.`);
  return value;
}

function resolveBypass(graph: Graph, catalog: Catalog, node: GraphNode,
    outputIndex: number, incoming: GraphLink[]): GraphLink {
  const output = nodeOutput(node, catalog, outputIndex);
  const candidates = incoming.filter((link) =>
    matchingTypes(link.type ?? nodeOutput(graphNode(graph, link.from), catalog, link.output)?.type, output?.type));
  const sameName = candidates.find((link) => link.input === output?.name);
  if (sameName) return sameName;
  if (candidates.length === 1) return candidates[0];
  throw new Error(`Cannot map output "${output?.name ?? outputIndex}" on bypassed node ${node.title} to one input.`);
}

export function compilePrompt(graph: Graph, catalog: Catalog = {}): ApiPrompt {
  if (!graph.nodes.length) throw new Error("Add a node before running the workflow.");
  const incoming = new Map<string, GraphLink[]>();
  for (const link of graph.links) {
    const links = incoming.get(link.to) ?? [];
    links.push(link);
    incoming.set(link.to, links);
  }
  const entries = new Map<string, ApiPromptNode>();
  const visiting = new Set<string>();
  const runnable = (node: GraphNode) => !frontEndNodes.has(node.type) && ![2, 4].includes(node.source?.mode ?? 0);
  const executable = graph.nodes.filter(runnable);
  const outputs = executable.filter((node) => definitionFor(catalog, node.type)?.output_node);

  function visitLink(link: GraphLink, traversed = new Set<string>()):
      { literal: unknown } | { connection: [string, number] } {
    checkConnection(graph, catalog, link);
    const origin = graphNode(graph, link.from);
    if (traversed.has(origin.id)) throw new Error(`Workflow contains a cycle at ${origin.title}.`);
    const path = new Set(traversed).add(origin.id);
    if (origin.type === "PrimitiveNode") return { literal: resolveFrontEndValue(origin) };
    if (origin.source?.mode === 2) {
      throw new Error(`${origin.title} is muted but still feeds another node.`);
    }
    const origins = incoming.get(origin.id) ?? [];
    if (origin.type === "Reroute") {
      if (origins.length !== 1) throw new Error(`Connect one input to ${origin.title} before running the workflow.`);
      return visitLink(origins[0], path);
    }
    if (origin.source?.mode === 4) {
      return visitLink(resolveBypass(graph, catalog, origin, link.output, origins), path);
    }
    visitNode(origin);
    return { connection: [origin.id, link.output] };
  }

  function visitNode(node: GraphNode): void {
    if (entries.has(node.id)) return;
    if (visiting.has(node.id)) throw new Error(`Workflow contains a cycle at ${node.title}.`);
    const definition = definitionFor(catalog, node.type);
    if (!definition) throw new Error(`Node "${node.title}" (${node.type}) is unavailable on the connected engine.`);
    const widgets = widgetValues(node, definition);
    const inputs = getInputs(definition, widgets);
    const knownInputs = new Map(inputs.map((input) => [input.name, input]));
    const dynamicRoots = inputs.filter((input) => input.dynamic).map((input) => input.name);
    const modernSaveVideo = saveVideoUsesDynamicCodec(definition);
    const isActive = (name: string) => knownInputs.has(name) ||
      (!dynamicRoots.some((root) => name.startsWith(root + ".")) &&
      !(modernSaveVideo && (name === "codec" || name.startsWith("codec."))));
    const values = new Map(Object.entries(widgets).filter(([name]) => isActive(name)));
    const linked = new Set();
    visiting.add(node.id);
    for (const link of incoming.get(node.id) ?? []) {
      if (!isActive(link.input)) continue;
      if (linked.has(link.input)) throw new Error(`${node.title}.${link.input} has more than one incoming link.`);
      linked.add(link.input);
      const resolved = visitLink(link);
      if ("connection" in resolved) values.set(link.input, resolved.connection);
      else {
        validateWidget(node, knownInputs.get(link.input), resolved.literal);
        values.set(link.input, resolved.literal);
      }
    }
    for (const input of inputs) {
      if (!values.has(input.name) && input.widget && input.defaultValue !== undefined &&
          (!node.api || input.required || input.dynamic)) {
        values.set(input.name, input.defaultValue);
      }
      const value = values.get(input.name);
      if (input.required && (value === undefined || value === null)) {
        throw new Error(`Provide a value for ${node.title}.${input.name}.`);
      }
      if (!linked.has(input.name)) validateWidget(node, input, value);
    }
    entries.set(node.id, { ...node.api, class_type: node.type, inputs: Object.fromEntries(values),
      _meta: { ...node.api?._meta, title: node.title } });
    visiting.delete(node.id);
  }

  for (const node of outputs.length ? outputs : executable) visitNode(node);
  if (!entries.size) throw new Error("The workflow has no executable nodes.");
  return Object.fromEntries(entries);
}
