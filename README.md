# HorizonUI

HorizonUI is a TypeScript studio for Orca. **Edit** brings together a media bin, video preview
and an editing timeline. **Generate** uses the local ComfyUI engine for image and video workflows.
A rendered image or video can be sent from the generation history to the editing timeline.

## Start

1. Use Orca 1.4.328 or later. In **Settings → Plugins → Development folders**, add this repository.
   The CLI equivalent is `orca plugin dev load . --json`.
2. Review the worker permission, then choose **+ → HorizonUI Studio** in Orca. The studio opens in the main editor area.
3. Import your media or open the [*Beyond the horizon* example](examples/beyond-the-horizon.horizon-edit.json). Start a local ComfyUI
   server when you want to use **Generate**. The default is `http://127.0.0.1:8188`.

## Edit

- Import video, still images and audio from the **Media** panel. Use **+** on an asset to add it to
  the visual or audio track. Formats depend on the Orca desktop player.
- Select a clip on the timeline to trim its in and out points, reorder it or remove it.
  Move the playhead and choose **Split** to cut a selected clip at that point.
- Add timed titles, place audio clips and adjust gain. Play or scrub the result in the monitor.
  Choose landscape, portrait or square framing.
- Orca saves the open studio document as `.horizon-edit.json`. **Save a copy** writes a separate
  project JSON. Reopen either file in the main editor and relink external media when prompted.
  **Recover draft** imports any editing draft saved by the earlier sidebar version.
  Project JSON contains edit decisions and media references.
- **Export video** renders image-only timelines without audio to a frame-timed WebM where
  WebCodecs is available. Timelines with video or audio use the desktop recorder in real time,
  with MP4 or WebM depending on codec support. Keep the editor visible during real-time export.
  After rendering, use **Save video** to pick a destination. Exports are limited to 180 seconds and
  the host's 64 MiB save limit.

## Edit with GPT or Claude

Open **AI edit** from the timeline studio. Choose **GPT · Codex** or **Claude**, select an
editing skill, and describe the changes. Optionally paste timestamped notes or a transcript,
or load a local `SKILL.md` containing up to 6,000 characters of editing instructions. Try the
[short-form editing skill](examples/skills/shorts-from-transcript/SKILL.md).

- The Orca host must have the selected CLI installed and signed in. GPT uses Codex CLI and Claude
  uses Claude Code. HorizonUI uses those local sessions and stores no provider keys.
- The selected assistant receives the prompt, skill text, optional notes, timeline timings and
  existing titles. Media bytes, file paths and filenames stay in the editor. The CLI runs in an
  isolated working folder with shell and agent tools disabled for planning.
- **Propose edits** returns a reviewable list. **Apply edits** updates the timeline as one
  undoable change. A changed timeline invalidates an outstanding proposal.
- A plan can trim, split, remove or reorder clips, cut a time range across tracks, insert
  timed titles, change aspect ratio or adjust audio gain. Use timestamped notes for
  decisions that require knowing what was said or what appears on screen.

Example prompt: “Remove the first two seconds and add the title ‘Beyond the horizon’ for the
first second of the resulting edit.”

## Generate

- Open **Text to image** to select a local checkpoint, describe an image and build the workflow.
  A model compatible with the standard checkpoint-loader workflow is required.
- Build graphs with nodes discovered from ComfyUI. Import workflow JSON, API prompt JSON or
  ComfyUI metadata in PNG. Export the workflow or the API prompt from the **Export** menu.
- Use **Run workflow** or **Generate image**. **Runs** lists recent execution history and output
  previews. Choose **Add to timeline** on a supported output to use it in **Edit**.
- Open a `.horizon.json` workflow in a full Orca editor tab. Try the model-free
  [image workflow](examples/starter.horizon.json) or the [video workflow](examples/color-video.horizon.json).

HorizonUI's worker connects to ComfyUI over loopback and uses its own storage for the connection
URL and workflow draft. It contacts the selected model provider only when an edit plan is requested. ComfyUI and its installed nodes execute with their own permissions.
The current capability matrix and remaining work are in the [roadmap](docs/compatibility.md).

## Develop

Use Node.js 22.18.0 or later. The plugin ships TypeScript source, which Orca loads directly.
There are zero npm runtime dependencies.

```sh
npm ci
npm run typecheck
npm test
orca plugin validate . --json
orca plugin check . --json
npm run smoke
npm run smoke -- --execute
```

The smoke command reads the local catalog and queue. The execute variant additionally submits
one model-free workflow and verifies its temporary PNG. The worker, graph, media metadata and
timeline model are in `src/`. Orca views and the player are in `panel/`.

For release packaging, validate on the target Orca version, update the versions in
`orca-plugin.json` and `package.json`, and tag the reviewed commit in the publishing repository.
[Orca plugin authoring guide](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)

HorizonUI is an independent project. [ComfyUI](https://github.com/Comfy-Org/ComfyUI) and
[Orca](https://github.com/stablyai/orca) are separate projects.
