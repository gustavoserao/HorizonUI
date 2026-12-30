# HorizonUI

HorizonUI is an Orca plugin for building and running ComfyUI workflows. It uses the node catalog,
models, and execution engine from ComfyUI. It provides its own graph editor as an Orca sidebar
and as a full editor for `.horizon.json` files.

## Install locally

1. Start a local ComfyUI server. HorizonUI defaults to `http://127.0.0.1:8188`.
2. In Orca 1.4.328 or later, open **Settings → Plugins → Development folders** and add this
   repository. The CLI alternative is `orca plugin dev load . --json` from its root.
3. Review the worker permission and approve it in Orca. HorizonUI uses the worker to reach the
   loopback server and uses its own Orca storage for the server URL and the sidebar draft.
4. Open **HorizonUI** in the right sidebar, select **Connect engine** if needed, and connect to the local
   server. A different loopback port can be entered in the connection form.

Use **Open starter workflow** to queue a small test image without downloading a model. To work
in a full editor tab, create a **HorizonUI Workflow** from Orca's new-tab menu or open
[examples/starter.horizon.json](examples/starter.horizon.json).
[examples/color-video.horizon.json](examples/color-video.horizon.json) creates sample MP4 and WebM video files.

## Workflow

Search the node catalog to add nodes. Select an output socket and then a compatible input to
connect them. The inspector exposes widget values, upload controls for supported image inputs,
and link removal. Drag nodes to move them. Drag the canvas background to pan and use the wheel
or toolbar to zoom. Use Cmd/Ctrl+Z to undo and Shift+Cmd/Ctrl+Z to redo.

Import ComfyUI workflow JSON, API prompt JSON, or a PNG that carries ComfyUI workflow metadata. Export either format from the **Export** menu.
Use **Run workflow** to submit to the local engine. **Runs** shows queue entries, recent history,
and output previews. Video playback depends on the format supported by Orca's desktop webview.
**Library** lists the server's model folders and example workflow templates supplied by installed nodes.

## Compatibility

HorizonUI 0.1 targets local workflow editing and execution. Model-backed image and video jobs
require the matching ComfyUI models and nodes. The project separates the tested surface from work
remaining on custom frontend extensions, subgraphs, model and package management, Comfy Hub,
Comfy Cloud, and desktop builds. [Compatibility and release roadmap](docs/compatibility.md)

HorizonUI can reach HTTP loopback origins with a configured port. The Orca plugin approval grants
its Node worker the authority of the signed-in OS account. The implementation uses that worker
for the ComfyUI API. ComfyUI and its installed nodes retain their own behavior and permissions.

## Develop

Use Node.js 22 or later for the local checks. Runtime code and tests have zero npm dependencies.

```sh
npm test
orca plugin validate . --json
orca plugin check . --json
npm run smoke
npm run smoke -- --execute
```

The default smoke verifies the catalog and queue against a running ComfyUI server. Add
`--execute` to queue one model-free workflow, check its completion in history, and verify the
returned 64 × 64 PNG. ComfyUI writes that preview to its own temporary output area.

- `panel/` contains the native editor and sidebar view.
- `src/` contains the graph, file import, ComfyUI client and Orca worker.
- `tests/` contains unit tests for wire formats, graph behavior and the worker bridge.
- `examples/` contains workflows that are safe to run without a model.
- `docs/` contains the compatibility matrix and publication gates.

For release packaging, validate against the target Orca version, update the matching versions in
`orca-plugin.json` and `package.json`, then tag the release in the publishing repository after
review. [Orca's plugin authoring guide](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)

HorizonUI is an independent project. [ComfyUI](https://github.com/Comfy-Org/ComfyUI) and
[Orca](https://github.com/stablyai/orca) are separate projects.
