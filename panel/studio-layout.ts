export const studioLayout = `
<section id="studio" class="studio" aria-label="Video editor">
  <div class="studio-head">
    <div class="project-heading"><span class="project-label">PROJECT</span><input id="project-title" aria-label="Project name" maxlength="100"></div>
    <div class="project-actions">
      <button id="new-project" type="button" title="New project">New</button>
      <button id="open-project" type="button">Open</button>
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
</section>
`;
