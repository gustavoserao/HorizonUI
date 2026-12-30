export const studioLayout = `
<section id="studio" class="studio" aria-label="Video editor">
  <div class="studio-head">
    <div class="project-heading"><span class="project-label">PROJECT</span><input id="project-title" aria-label="Project name" maxlength="100"></div>
    <div class="project-actions">
      <button id="ai-edit" class="assistant-trigger" type="button">AI edit</button>
      <button id="new-project" type="button" title="New project">New</button>
      <button id="open-project" type="button">Open</button>
      <button id="recover-project" type="button" hidden>Recover draft</button>
      <button id="save-project" type="button">Save</button>
      <button id="export-video" class="primary" type="button">Export video</button>
    </div>
    <input id="project-file" type="file" accept=".json,application/json" hidden>
  </div>
  <div id="studio-notice" class="studio-notice" role="status" hidden></div>
  <div class="studio-main">
    <aside class="studio-region studio-media">
      <header><h2>Media</h2><button id="import-media" type="button" aria-label="Import media">＋</button></header>
      <input id="media-file" type="file" accept="video/*,image/*,audio/*,.mkv,.webm,.mp4,.mov,.wav,.mp3" multiple hidden>
      <div id="media-list" class="media-list" aria-label="Project media"></div>
    </aside>
    <section class="studio-monitor" aria-label="Video preview">
      <div class="monitor-bar">
        <h2>Preview</h2>
        <select id="aspect" aria-label="Aspect ratio"><option>16:9</option><option>9:16</option><option>1:1</option></select>
      </div>
      <div class="monitor-screen"><canvas id="video-canvas" width="1280" height="720" aria-label="Timeline preview"></canvas></div>
      <div class="transport">
        <span id="play-time" class="timecode">00:00:00</span>
        <div><button id="jump-start" type="button" aria-label="Go to start">|◀</button>
        <button id="play" class="play-button" type="button" aria-label="Play">▶</button>
        <button id="jump-end" type="button" aria-label="Go to end">▶|</button></div>
        <span id="total-time" class="timecode">00:00:00</span>
      </div>
    </section>
    <aside class="studio-region studio-inspector">
      <header><h2>Inspector</h2></header><div id="clip-inspector"></div>
    </aside>
  </div>
  <section class="timeline" aria-label="Editing timeline">
    <header><h2>Timeline</h2><span class="spacer"></span><button id="undo-edit" type="button" aria-label="Undo edit">↶</button><button id="redo-edit" type="button" aria-label="Redo edit">↷</button><button id="split-clip" type="button">Split</button><button id="add-title" type="button">＋ Title</button></header>
    <div class="timeline-body">
      <div class="track-labels"><span></span><span>V 1</span><span>T 1</span><span>A 1</span></div>
      <div id="timeline-tracks">
        <div id="ruler" class="timeline-ruler" aria-hidden="true"></div>
        <div id="video-track" class="track video-track" aria-label="Video track"></div>
        <div id="title-track" class="track title-track" aria-label="Title track"></div>
        <div id="audio-track" class="track audio-track" aria-label="Audio track"></div>
        <input id="scrub" type="range" min="0" max="1" step="0.01" value="0" aria-label="Timeline playhead">
        <div id="playhead" aria-hidden="true"></div>
      </div>
    </div>
  </section>
  <dialog id="edit-assistant">
    <header><h2>Edit with AI</h2><button id="assistant-close" type="button">Close</button></header>
    <form id="assistant-form">
      <div class="assistant-options">
        <label>Assistant<select id="assistant-provider"><option value="gpt">GPT · Codex</option><option value="claude">Claude</option></select></label>
        <label>Editing skill<select id="assistant-skill"></select></label>
      </div>
      <div class="assistant-skill"><button id="assistant-add-skill" type="button">Load SKILL.md</button>
        <input id="assistant-skill-file" type="file" accept=".md,text/markdown,text/plain" hidden>
        <span id="assistant-skill-name"></span><button id="assistant-clear-skill" type="button" hidden>Remove</button>
      </div>
      <label>What should change?<textarea id="assistant-prompt" maxlength="4000" rows="3" placeholder="Remove the first two seconds and add an opening title." required></textarea></label>
      <label>Timestamped notes or transcript <span class="meta">optional</span>
        <textarea id="assistant-notes" maxlength="6000" rows="2" placeholder="00:00–00:02 · test shot, cut it"></textarea>
      </label>
      <p class="meta">The selected assistant receives your prompt, notes, skill text, clip timings and title text.</p>
      <button id="assistant-submit" class="primary" type="submit">Propose edits</button>
    </form>
    <div class="assistant-result">
      <p id="assistant-status" role="status" aria-live="polite"></p>
      <p id="assistant-summary"></p>
      <ol id="assistant-steps" hidden></ol>
      <ul id="assistant-limitations" hidden></ul>
    </div>
    <footer><button id="assistant-apply" type="button" disabled>Apply edits</button></footer>
  </dialog>
</section>
`;
