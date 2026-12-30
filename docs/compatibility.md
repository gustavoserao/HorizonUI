# Compatibility and release roadmap

HorizonUI opens video projects and workflows in Orca’s main editor, backed by the local ComfyUI server for generation.
Its UI calls an Orca worker through a bounded JSON bridge. The worker connects to the public ComfyUI
HTTP and WebSocket APIs over loopback. Workflow JSON, temporary transfers, and model listings stay
local to the running plugin and engine. The connection URL and sidebar draft are persisted through
Orca's plugin storage. A full editor tab stores changes in the opened workflow file.

## 0.4 capability matrix

| Area | 0.1 support | Remaining acceptance criteria |
|---|---|---|
| AI editing | GPT via Codex and Claude via Claude Code. Uses a prompt, selected skill, optional Markdown and timeline metadata to propose reversible edits | Add direct visual and audio analysis, local transcription and further planning operations. |
| Editing | Video and still-image sequence, trimming, split, reorder, local audio with gain and placement, timed titles, preview and project JSON | Add overlapping visual tracks, transitions, keyframes, color tools, proxies and portable media packages. |
| Video export | Frame-timed WebM for image-only timelines without audio and real-time recorder for video and audio, up to 180 seconds and the 64 MiB Orca file limit | Add a frame-timed export path for mixed video and audio, and verify codec coverage across platforms. |
| Image creation | Checkpoint-based prompt form and node workflows, with transfer from generation output into the editor | Test the prompt form on installed SD and SDXL checkpoints and add model-specific recipes. |
| Graph | Searchable live node catalog, connections, scalar widgets, clipboard-free JSON workflows, pan and zoom, layout, undo and redo | Benchmark a 200-node graph and exercise keyboard editing with screen readers and different layouts. |
| Workflow formats | ComfyUI 0.4 and 1.0 workflow JSON, API prompt JSON, and workflow or prompt metadata in PNG | Add corpus fixtures for graphs with opaque custom widget data and test real files from different frontend versions. |
| Execution | Prompt validation, queue submission, recent history, pending removal, interruption, WebSocket progress and HTTP polling | Validate long-running workloads, reconnect during a queued job, and return historical runs to the canvas. |
| Media | Images uploaded through supported node controls. Server output is downloaded through Orca for preview or save, with a 32 MiB per-file transfer limit | Validate more containers, codecs, and mask workflows. Add large-output streaming. |
| Local assets | Model folder and file listing, installed-node template browsing, and opening installed-node template JSON | Add workflow dependency reports and optional model and package management. |
| Backend | Existing loopback HTTP ComfyUI server with its configured models and packages | Validate current Windows and Linux distributions, multiple local builds, and engine versions beyond the tested local server. |

## Parity gates

| Feature | Acceptance criteria |
|---|---|
| Image-to-video workflows | Open a reproducible Wan 2.2 workflow, supply an image, verify every required node and model, run it, and play the generated file in Orca. Record engine version, model identifiers and device. |
| Graph semantics | Add subgraph editing and compilation, per-node seed behavior, and corpus-tested imports for modifier nodes and complex widgets. |
| Comfy Hub and Cloud | Browse hosted content, select a workflow, and run an eligible job from Orca. Store credentials via approved secret storage and disclose paid execution before submission. |
| Node and model management | List missing nodes and models, resolve compatible versions and licenses, and verify a workflow after an explicit install or update. |
| Desktop builds | Start a selected ComfyUI build, show its health and dependencies, save a snapshot and restore it with a documented recovery flow. |
| Frontend extension support | Define a compatible, reviewed mechanism for JavaScript extension behavior and render the resulting custom widgets in representative workflows. |
| Live previews and formats | Add binary previews, workflow metadata from other asset formats, larger outputs and full media export verification. |
| Distribution | Verify upgrade and reinstall from a tagged GitHub repository on the supported Orca and OS matrix. Select repository ownership and license before a public release. |

## Validation on macOS arm64

| Check | Result |
|---|---|
| Orca 1.4.328 manifest and custom editor checks | Pass |
| Orca native editor and ComfyUI 0.50.0, MPS | The editor loaded the model-free example, submitted it and displayed the resulting PNG. |
| Supported media | The local engine generated model-free H.264 MP4 and VP9 WebM files. The WebM preview loaded in Orca. MP4 playback was unavailable in the tested webview, with the original file available through Save file. |
| AI editing in Orca | Both providers returned valid ripple-cut and title plans on synthetic footage. The native GPT dialog applied a cut from 8 to 6 seconds with a title, and a single undo restored the original. |
| Video editing in Orca | Split a clip in the native timeline and sent a PNG from ComfyUI history to the video track. Exported and verified the built-in demo as 1280 × 720 WebM with 192 frames over 8 seconds. Mixed-media export remains to be validated. |
| Live events and library | The local WebSocket connected. The library request returned 29 model folders. |
| Wan 2.2 image-to-video | The local engine exposed the node. The required diffusion and text encoder models were absent, so the complete workflow remains unverified. |
| Other Orca or ComfyUI versions and OS combinations | Unverified |

## References

- [Orca plugin authoring](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)
- [ComfyUI HTTP and WebSocket routes](https://docs.comfy.org/development/comfyui-server/comms_routes)
- [ComfyUI WebSocket messages](https://docs.comfy.org/development/comfyui-server/comms_messages)
- [ComfyUI workflow JSON documentation](https://docs.comfy.org/specs/workflow_json)
- [Comfy Hub](https://comfy.org/hub/)
- [Wan 2.2 image-to-video walkthrough](https://www.youtube.com/watch?v=9uvvkvzUZUQ)
