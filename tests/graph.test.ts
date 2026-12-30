import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addNode, compilePrompt, connect, createGraph, disconnect, exportWorkflow,
  getInputs, getNodeInputs, getOutputs, importWorkflow, moveNode, removeNode, setWidget,
  type Catalog, type DynamicComboOption, type InputDescriptor, type InputDescriptors, type InputOptions,
} from "../src/graph.ts";

const catalog: Catalog = {
  Source: {
    display_name: "Source image",
    input: { required: { resolution: ["INT", { default: 64, min: 16, max: 1024 }] } },
    output: ["IMAGE"], output_name: ["image"],
  },
  Process: {
    input: {
      required: {
        image: ["IMAGE"],
        strength: ["FLOAT", { default: 0.5, min: 0, max: 1 }],
        seed: ["INT", { default: 0, control_after_generate: true }],
        sampler: [["fast", "slow"], {}],
      },
      optional: { flag: ["BOOLEAN", { default: false }] },
    },
    input_order: { required: ["image", "seed", "strength", "sampler"] },
    output: ["IMAGE"],
  },
  Save: {
    output_node: true,
    input: { required: { image: ["IMAGE"], label: ["STRING", { default: "Horizon" }] } },
    output: [],
  },
  Mask: { input: { required: { image: ["IMAGE"] } }, output: ["MASK"] },
};

function sampleGraph() {
  let graph = createGraph();
  for (const type of ["Source", "Process", "Save"]) graph = addNode(graph, catalog, type);
  graph = connect(graph, catalog, "1", 0, "2", "image");
  return connect(graph, catalog, "2", 0, "3", "image");
}

test("maps catalog ports and runs immutable graph edits through API compilation", () => {
  assert.deepEqual(getInputs(catalog.Process).map(({ name }) => name),
    ["image", "seed", "strength", "sampler", "flag"]);
  assert.deepEqual(getOutputs(catalog.Source), [{ name: "image", type: "IMAGE", slot: 0 }]);
  const original = sampleGraph();
  let graph = moveNode(original, "1", { x: 12, y: -40 });
  assert.equal(original.nodes[0].x, 60);
  assert.equal(graph.nodes[0].y, -40);
  graph = setWidget(graph, "2", "seed", 123);
  assert.equal(original.nodes[1].widgets.seed, 0);
  assert.deepEqual(compilePrompt(graph, catalog)["2"].inputs, {
    image: ["1", 0], seed: 123, strength: 0.5, sampler: "fast", flag: false,
  });
  assert.throws(() => compilePrompt(disconnect(graph, "3", "image"), catalog), /Save.image/);
  assert.equal(removeNode(graph, "2").links.length, 0);
});

test("rejects incompatible connections, cycles, and invalid widget values", () => {
  let graph = sampleGraph();
  graph = addNode(graph, catalog, "Mask");
  assert.throws(() => connect(graph, catalog, "4", 0, "2", "image"), /MASK.*IMAGE/);
  assert.throws(() => connect(graph, catalog, "2", 0, "2", "image"), /cycle/);
  assert.throws(() => compilePrompt(setWidget(graph, "2", "strength", 2), catalog), /accepted range/);
  assert.throws(() => compilePrompt(setWidget(graph, "2", "sampler", "missing"), catalog), /unavailable/);
});

test("round-trips a legacy workflow and keeps frontend widget controls and metadata", () => {
  const serialized = exportWorkflow(sampleGraph(), catalog);
  serialized.groups = [{ title: "Pipeline", bounding: [10, 10, 40, 40] }];
  serialized.extra = { metadata: { team: "internal" } };
  serialized.nodes[1].widgets_values = [574, "randomize", 0.6, "slow", false, "custom-control"];
  const graph = importWorkflow(serialized, catalog);
  const edited = setWidget(graph, "2", "strength", 0.7);
  const result = exportWorkflow(edited, catalog);
  assert.deepEqual(result.groups, serialized.groups);
  assert.deepEqual(result.extra, serialized.extra);
  assert.deepEqual(result.links, serialized.links);
  assert.deepEqual(result.nodes[1].widgets_values, [574, "randomize", 0.7, "slow", false, "custom-control"]);
  assert.deepEqual(compilePrompt(edited, catalog)["2"].inputs, {
    image: ["1", 0], seed: 574, strength: 0.7, sampler: "slow", flag: false,
  });
});

test("preserves version 1 state, object links and opaque node fields", () => {
  const saved = exportWorkflow(sampleGraph(), catalog);
  saved.version = 1;
  delete saved.last_node_id;
  delete saved.last_link_id;
  saved.state = { lastNodeId: 23, lastLinkId: 10, lastGroupid: 4, lastRerouteId: 2 };
  saved.reroutes = [{ id: 2, pos: [15, 22], linkIds: [1] }];
  saved.links = saved.links.map((link) => {
    if (!Array.isArray(link)) throw new Error("Expected a legacy link tuple in this fixture.");
    const [id, origin_id, origin_slot, target_id, target_slot, type] = link;
    return { id, origin_id, origin_slot, target_id, target_slot, type, parentId: 2 };
  });
  saved.nodes[0].opaque = { keep: true };
  const restored = exportWorkflow(importWorkflow(JSON.stringify(saved), catalog), catalog);
  assert.deepEqual(restored.state, saved.state);
  assert.deepEqual(restored.links, saved.links);
  assert.deepEqual(restored.reroutes, saved.reroutes);
  assert.deepEqual(restored.nodes[0].opaque, { keep: true });
});

test("reimports an API prompt, keeps metadata and drops unreachable draft nodes", () => {
  const prompt = compilePrompt(sampleGraph(), catalog);
  prompt["3"]._meta = { ...prompt["3"]._meta, color: "teal" };
  prompt["draft"] = { class_type: "MissingExtension", inputs: {} };
  const graph = importWorkflow({ prompt }, catalog);
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.links.length, 2);
  const compiled = compilePrompt(graph, catalog);
  assert.equal(compiled["3"]._meta?.color, "teal");
  assert.equal(compiled.draft, undefined);
  assert.deepEqual(compiled["2"].inputs, prompt["2"].inputs);
});

test("imports without a catalog and resolves positional widgets once the engine connects", () => {
  const saved = exportWorkflow(sampleGraph(), catalog);
  saved.nodes[1].widgets_values = [12, "fixed", 0.75, "slow", true];
  const graph = importWorkflow(saved);
  assert.deepEqual(graph.nodes[1].widgets, {});
  assert.deepEqual(compilePrompt(graph, catalog)["2"].inputs, {
    image: ["1", 0], seed: 12, strength: 0.75, sampler: "slow", flag: true,
  });
});

test("translates bypass and reroutes in compatible saved workflows", () => {
  const saved = exportWorkflow(sampleGraph(), catalog);
  saved.nodes[1].mode = 4;
  saved.nodes.push({
    id: 4, type: "Reroute", pos: [100, 100], inputs: [{ name: "", type: "*", link: 3 }],
    outputs: [{ name: "", type: "IMAGE", links: [2] }],
  });
  const rerouteLink = saved.links[1];
  assert.ok(Array.isArray(rerouteLink));
  rerouteLink[1] = 4;
  saved.links.push([3, 2, 0, 4, 0, "IMAGE"]);

  const graph = importWorkflow(saved, catalog);
  assert.deepEqual(compilePrompt(graph, catalog)["3"].inputs.image, ["1", 0]);
  assert.equal(compilePrompt(graph, catalog)["2"], undefined);
  assert.equal(compilePrompt(graph, catalog)["4"], undefined);
});

test("turns frontend primitive links into literal values in the API prompt", () => {
  const saved = exportWorkflow(sampleGraph(), catalog);
  assert.ok(saved.nodes[2].inputs);
  saved.nodes[2].inputs.push({ name: "label", type: "STRING", link: 3, widget: { name: "label" } });
  saved.nodes.push({
    id: 4, type: "PrimitiveNode", widgets_values: ["From a primitive"],
    outputs: [{ name: "value", type: "STRING", links: [3] }],
  });
  saved.links.push([3, 4, "0", 3, "1", "STRING"]);
  const graph = importWorkflow(saved, catalog);
  assert.equal(compilePrompt(graph, catalog)["3"].inputs.label, "From a primitive");
  assert.equal(compilePrompt(graph, catalog)["4"], undefined);
});

test("rejects malformed saved workflows and missing API link origins", () => {
  assert.throws(() => importWorkflow({ nodes: [{ id: 1, type: "Source" }, { id: "1", type: "Save" }] }, catalog),
    /duplicate node ID/);
  assert.throws(() => importWorkflow({ a: { class_type: "Save", inputs: { image: ["missing", 0] } } }, catalog),
    /missing node "missing"/);
});

const dynamic = (options: DynamicComboOption[], extra: InputOptions = {}): InputDescriptor =>
  ["COMFY_DYNAMICCOMBO_V3", { ...extra, options }];
const option = (key: string, required: InputDescriptors = {}, optional: InputDescriptors = {}): DynamicComboOption =>
  ({ key, inputs: { required, optional } });
const commonCodecs = [
  option("auto"),
  option("h264", {}, { encoding: dynamic([
    option("auto"),
    option("re-encode", { crf: ["FLOAT", { default: 18, min: 0, max: 51 }] }),
  ]) }),
];
const videoCatalog: Catalog = {
  CreateVideo: { output: ["VIDEO"], input: { required: {} } },
  SaveVideo: {
    name: "SaveVideo", output_node: true, output: ["VIDEO"],
    input: {
      required: {
        video: ["VIDEO"],
        filename_prefix: ["STRING", { default: "video/HorizonUI" }],
        format: dynamic([
          option("mp4", { codec: dynamic(commonCodecs) }),
          option("mov", { codec: dynamic([option("prores")]) }),
        ]),
      },
      optional: { codec: dynamic(commonCodecs, { hidden: true }) },
    },
  },
};

function videoGraph() {
  let graph = addNode(createGraph(), videoCatalog, "CreateVideo");
  graph = addNode(graph, videoCatalog, "SaveVideo");
  return connect(graph, videoCatalog, "1", 0, "2", "video");
}

test("chooses nested dynamic widget branches and emits dotted ComfyUI V3 inputs", () => {
  let graph = videoGraph();
  assert.deepEqual(getNodeInputs(graph.nodes[1], videoCatalog).map((input) => input.name),
    ["video", "filename_prefix", "format", "format.codec"]);
  graph = setWidget(graph, "2", "format.codec", "h264");
  graph = setWidget(graph, "2", "format.codec.encoding", "re-encode");
  graph = setWidget(graph, "2", "format.codec.encoding.crf", 23);
  assert.deepEqual(compilePrompt(graph, videoCatalog)["2"].inputs, {
    video: ["1", 0], filename_prefix: "video/HorizonUI", format: "mp4",
    "format.codec": "h264", "format.codec.encoding": "re-encode", "format.codec.encoding.crf": 23,
  });
  const saved = exportWorkflow(graph, videoCatalog);
  assert.deepEqual(saved.nodes[1].widgets_values, ["video/HorizonUI", "mp4", "h264", "re-encode", 23]);
  graph = importWorkflow(saved, videoCatalog);
  assert.equal(compilePrompt(graph, videoCatalog)["2"].inputs["format.codec.encoding.crf"], 23);
  graph = setWidget(graph, "2", "format", "mov");
  assert.deepEqual(getNodeInputs(graph.nodes[1], videoCatalog).at(-1)?.choices, ["prores"]);
  assert.deepEqual(compilePrompt(graph, videoCatalog)["2"].inputs, {
    video: ["1", 0], filename_prefix: "video/HorizonUI", format: "mov", "format.codec": "prores",
  });
});

test("normalizes a legacy API video codec without exposing the hidden duplicate", () => {
  const graph = importWorkflow({
    1: { class_type: "CreateVideo", inputs: {} },
    2: { class_type: "SaveVideo", inputs: {
      video: ["1", 0], filename_prefix: "video/Legacy", format: "mp4", codec: "h264",
      "codec.encoding": "re-encode", "codec.encoding.crf": 22,
    } },
  }, videoCatalog);
  assert.equal(graph.nodes[1].widgets["format.codec"], "h264");
  assert.equal(getNodeInputs(graph.nodes[1], videoCatalog).some((input) => input.name === "codec"), false);
  const { inputs } = compilePrompt(graph, videoCatalog)["2"];
  assert.equal(inputs["format.codec.encoding.crf"], 22);
  assert.equal(inputs.codec, undefined);
});
