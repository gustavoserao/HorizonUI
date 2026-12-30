export const layout = `
  <header class="toolbar">
    <div class="identity"><span class="mark" aria-hidden="true">H</span><h1>HorizonUI</h1></div>
    <button id="connection" class="quiet" type="button"><span class="lamp"></span><span id="connection-label">Connect engine</span></button>
    <span class="spacer"></span>
    <button id="import-button" type="button">Import</button>
    <input id="workflow-file" type="file" accept=".json,.png,application/json,image/png" hidden>
    <input id="image-file" type="file" accept="image/*" hidden>
    <details id="export-menu">
      <summary>Export</summary>
      <div class="menu">
        <button id="export" type="button">Workflow JSON</button>
        <button id="export-api" type="button">API prompt JSON</button>
      </div>
    </details>
    <button id="run" class="primary" type="button" disabled>Run workflow</button>
  </header>
  <form id="engine-form" hidden>
    <label for="endpoint">Local ComfyUI URL</label>
    <input id="endpoint" type="url" value="http://127.0.0.1:8188" required>
    <button type="submit">Connect</button>
  </form>
  <div id="notice" role="status" aria-live="polite" hidden></div>
  <main class="workspace">
    <aside id="library" class="region" aria-label="Node library">
      <h2>Node library</h2>
      <input id="search" type="search" placeholder="Find a node" aria-label="Find a node">
      <div id="node-list" class="scroll"></div>
    </aside>
    <section class="graph-region" aria-label="Workflow canvas">
      <div id="viewport" tabindex="0" aria-label="Node canvas. Drag the background to pan and use the mouse wheel to zoom.">
        <div id="surface">
          <svg id="wires" aria-hidden="true" overflow="visible"></svg>
          <div id="nodes"></div>
        </div>
      </div>
      <div id="empty" class="empty">
        <div class="empty-symbol" aria-hidden="true">◇</div>
        <strong>Your workflow starts here</strong>
        <p>Connect a local engine, then add a node or import a ComfyUI workflow.</p>
        <button id="starter" type="button" disabled>Open starter workflow</button>
      </div>
      <div class="canvas-actions">
        <button id="toggle-library" type="button" aria-controls="library">Nodes</button>
        <button id="zoom-out" type="button" aria-label="Zoom out">−</button>
        <span id="zoom-value">100%</span>
        <button id="zoom-in" type="button" aria-label="Zoom in">+</button>
        <button id="fit" type="button">Fit</button>
        <button id="toggle-inspector" type="button" aria-controls="detail">Details</button>
      </div>
    </section>
    <aside id="detail" class="region" aria-label="Workflow details">
      <div class="tabs" role="group" aria-label="Detail views">
        <button id="inspector-tab" type="button" aria-pressed="true">Inspector</button>
        <button id="jobs-tab" type="button" aria-pressed="false">Runs</button>
        <button id="assets-tab" type="button" aria-pressed="false">Library</button>
      </div>
      <div id="inspector" class="scroll"></div>
      <div id="jobs" class="scroll" hidden></div>
      <div id="assets" class="scroll" hidden></div>
    </aside>
  </main>
  <footer><span id="summary">0 nodes · 0 links</span><span id="hint"></span></footer>
  <dialog id="media-dialog">
    <header><strong id="media-name">Output</strong><button id="close-media" type="button">Close</button></header>
    <div id="media-content"></div>
    <footer><button id="save-media" type="button">Save file</button></footer>
  </dialog>
`;
