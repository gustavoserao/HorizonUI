import { editingSkills, parseEditPlan, previewEdits, summarizeEdit } from '../src/edit-assistant.ts';
import type { EditBrief, EditOperation, Provider, Skill } from '../src/edit-assistant.ts';
import { duration } from '../src/timeline.ts';
import type { Project } from '../src/timeline.ts';

type Snapshot = { project: Project; revision: number; time: number };
type Options = {
  current: () => Snapshot;
  ask: (brief: EditBrief, signal: AbortSignal) => Promise<unknown>;
  apply: (project: Project, revision: number) => void;
};

function get<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing assistant control ' + id);
  return element as T;
}

function stepLabel(step: EditOperation): string {
  const seconds = (n: number) => Number(n.toFixed(3)) + ' s';
  switch (step.action) {
    case 'ripple-cut': return 'Ripple cut from ' + seconds(step.start) + ' to ' + seconds(step.end);
    case 'trim': return 'Trim ' + step.clip + ' to source ' + seconds(step.start) + '–' + seconds(step.end);
    case 'split': return 'Split ' + step.clip + ' at ' + seconds(step.start) + ' from its start';
    case 'remove-clip': return 'Remove ' + step.clip;
    case 'move-earlier': return 'Move ' + step.clip + ' one position earlier';
    case 'move-later': return 'Move ' + step.clip + ' one position later';
    case 'title': return 'Title “' + step.text + '” from ' + seconds(step.start) + ' to ' + seconds(step.end);
    case 'aspect': return 'Set aspect ratio to ' + step.text;
    case 'audio-gain': return 'Set ' + step.clip + ' gain to ' + step.start;
  }
}

function list(id: string, values: string[]) {
  const target = get(id);
  target.replaceChildren(...values.map((value) => {
    const li = document.createElement('li');
    li.textContent = value;
    return li;
  }));
  target.hidden = values.length === 0;
}

export function mountEditAssistant({ current, ask, apply }: Options): void {
  const dialog = get<HTMLDialogElement>('edit-assistant');
  const form = get<HTMLFormElement>('assistant-form');
  const submit = get<HTMLButtonElement>('assistant-submit');
  const applyButton = get<HTMLButtonElement>('assistant-apply');
  const provider = get<HTMLSelectElement>('assistant-provider');
  const skill = get<HTMLSelectElement>('assistant-skill');
  const skillFile = get<HTMLInputElement>('assistant-skill-file');
  let customSkill = '';
  let active: AbortController | null = null;
  let proposal: { project: Project; revision: number } | null = null;
  for (const [id, value] of Object.entries(editingSkills)) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = value.name;
    skill.append(option);
  }

  function reset() {
    proposal = null;
    applyButton.disabled = true;
    get('assistant-summary').textContent = '';
    list('assistant-steps', []);
    list('assistant-limitations', []);
  }

  function status(message: string, error = false) {
    const element = get('assistant-status');
    element.dataset.error = String(error);
    element.textContent = message;
  }

  get('ai-edit').addEventListener('click', () => { if (!dialog.open) dialog.showModal(); });
  get('assistant-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    active?.abort();
    active = null;
    submit.disabled = false;
    status('');
    reset();
  });

  get('assistant-add-skill').addEventListener('click', () => skillFile.click());
  get<HTMLButtonElement>('assistant-clear-skill').addEventListener('click', () => {
    customSkill = '';
    get('assistant-skill-name').textContent = '';
    get('assistant-clear-skill').hidden = true;
  });
  skillFile.addEventListener('change', async () => {
    const file = skillFile.files?.[0];
    skillFile.value = '';
    if (!file) return;
    try {
      if (file.size > 24_000) throw new Error('Choose a Markdown skill no larger than 24 KB.');
      const content = (await file.text()).trim();
      if (!content || content.length > 6000) throw new Error('Use a skill between 1 and 6,000 characters.');
      customSkill = content;
      get('assistant-skill-name').textContent = file.name;
      get('assistant-clear-skill').hidden = false;
      status('');
    } catch (error) { status(error instanceof Error ? error.message : String(error), true); }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (active) return;
    reset();
    const request = new AbortController();
    active = request;
    submit.disabled = true;
    try {
      const { project, revision, time } = current();
      if (!duration(project)) throw new Error('Add a clip to the timeline first.');
      const brief: EditBrief = {
        provider: provider.value as Provider, skill: skill.value as Skill,
        prompt: get<HTMLTextAreaElement>('assistant-prompt').value,
        notes: get<HTMLTextAreaElement>('assistant-notes').value, skillText: customSkill,
        timeline: summarizeEdit(project, time),
      };
      if (new TextEncoder().encode(JSON.stringify(brief)).length > 60 * 1024) {
        throw new Error('Shorten the prompt, notes or the timeline title text before requesting edits.');
      }
      status('Preparing an edit plan with ' + (brief.provider === 'claude' ? 'Claude' : 'GPT') + '…');
      const plan = parseEditPlan(await ask(brief, request.signal));
      if (active !== request) return;
      get('assistant-summary').textContent = plan.summary;
      list('assistant-steps', plan.operations.map(stepLabel));
      list('assistant-limitations', plan.limitations);
      if (!plan.operations.length) {
        status('The assistant did not propose any timeline changes.');
        return;
      }
      const candidate = previewEdits(project, plan);
      if (current().revision !== revision) throw new Error('The timeline changed while the plan was generated. Request a new plan.');
      proposal = { project: candidate, revision };
      applyButton.disabled = false;
      status(duration(project).toFixed(2) + ' s → ' + duration(candidate).toFixed(2) + ' s');
    } catch (error) {
      if (active === request) status(error instanceof Error ? error.message : String(error), true);
    } finally {
      if (active === request) {
        active = null;
        submit.disabled = false;
      }
    }
  });

  applyButton.addEventListener('click', () => {
    if (!proposal) return;
    try {
      apply(proposal.project, proposal.revision);
      dialog.close();
    } catch (error) {
      status(error instanceof Error ? error.message : String(error), true);
      proposal = null;
      applyButton.disabled = true;
    }
  });
}
