import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { editPlanSchema, editingPrompt, parseEditPlan, validateBrief } from './edit-assistant.ts';
import type { EditPlan, Provider } from './edit-assistant.ts';

const outputLimit = 512 * 1024;
const timeoutMs = 100_000;

export function assistantCommand(provider: Provider, schemaFile: string, resultFile: string) {
  if (provider === 'claude') return {
    binary: 'claude',
    args: [
      '-p', '--output-format', 'json', '--json-schema', JSON.stringify(editPlanSchema),
      '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands',
      '--no-session-persistence', '--max-turns', '2',
    ],
  };
  return {
    binary: 'codex',
    args: [
      '-a', 'never', '--disable', 'shell_tool', '--disable', 'unified_exec',
      '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
      '-c', 'web_search="disabled"', '--disable', 'view_image', '--disable', 'image_generation',
      '--disable', 'apps', '--disable', 'hooks', '--disable', 'host_skills_read', '--enable', 'omit_skill_descriptions',
      'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config',
      '--ignore-rules', '--ephemeral', '--output-schema', schemaFile, '-o', resultFile, '-',
    ],
  };
}

function childEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: [process.env.PATH, join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local'),
      '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(delimiter),
  };
}

function run(command: ReturnType<typeof assistantCommand>, prompt: string, cwd: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('The assistant request was cancelled.'));
      return;
    }
    const child = spawn(command.binary, command.args, {
      cwd, env: childEnvironment(), shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let diagnostics = '';
    let size = 0;
    let failure: string | undefined;
    const timer = setTimeout(() => stop('The assistant took too long. Try a shorter edit brief.'), timeoutMs);
    function stop(message: string) {
      failure ??= message;
      child.kill('SIGKILL');
    }
    const aborted = () => stop('The assistant request was cancelled.');
    signal?.addEventListener('abort', aborted, { once: true });
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > outputLimit) stop('The assistant response exceeded the editing limit.');
      else chunks.push(data);
    });
    child.stderr.on('data', (data: Buffer) => {
      if (diagnostics.length < 8192) diagnostics += data.toString('utf8').slice(0, 8192 - diagnostics.length);
    });
    child.stdin.on('error', () => {});
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure = error.code === 'ENOENT'
        ? 'Install and sign in to the ' + (command.binary === 'claude' ? 'Claude Code' : 'Codex') + ' CLI on the Orca host.'
        : 'The assistant could not start on the Orca host.';
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (failure) reject(new Error(failure));
      else if (code !== 0) {
        const output = Buffer.concat(chunks).toString('utf8') + '\n' + diagnostics;
        const auth = /not logged in|not authenticated|unauthorized|please (run )?.{0,20}login|invalid api key|401 unauthorized/i.test(output);
        const usage = /unexpected argument|unknown option|unknown configuration field|unrecognized option/i.test(output);
        reject(new Error(auth ? 'Sign in to the selected CLI on the Orca host, then try again.'
          : usage ? 'Update the selected CLI to a version that supports structured output and restricted tools.'
            : 'The selected assistant did not complete the edit plan. Check its availability and account limits.'));
      } else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(prompt);
  });
}

export function readClaudePlan(output: string): EditPlan {
  const response = JSON.parse(output) as {
    structured_output?: unknown; result?: string; is_error?: boolean;
  };
  if (response.is_error) throw new Error('Claude could not produce an edit plan.');
  if (response.structured_output) return parseEditPlan(response.structured_output);
  if (response.result) return parseEditPlan(JSON.parse(response.result));
  throw new Error('Claude returned no structured edit plan.');
}

export function createAssistantHandler(execute = run) {
  let active: AbortController | undefined;
  async function handle(input: unknown, context?: { signal?: AbortSignal }): Promise<EditPlan> {
    const brief = validateBrief(input);
    if (active) throw new Error('An assistant request is already in progress.');
    const request = new AbortController();
    active = request;
    const signal = context?.signal ? AbortSignal.any([request.signal, context.signal]) : request.signal;
    let folder: string | undefined;
    try {
      folder = await mkdtemp(join(tmpdir(), 'horizon-edit-'));
      const schema = join(folder, 'schema.json');
      const result = join(folder, 'plan.json');
      if (brief.provider === 'gpt') await writeFile(schema, JSON.stringify(editPlanSchema), { mode: 0o600 });
      const output = await execute(assistantCommand(brief.provider, schema, result), editingPrompt(brief), folder, signal);
      if (brief.provider === 'claude') return readClaudePlan(output);
      let planText: string;
      try {
        planText = await readFile(result, 'utf8');
      } catch {
        throw new Error('GPT returned no structured edit plan.');
      }
      if (Buffer.byteLength(planText) > outputLimit) throw new Error('The assistant response exceeded the editing limit.');
      return parseEditPlan(JSON.parse(planText));
    } finally {
      if (active === request) active = undefined;
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }
  return Object.assign(handle, { dispose: () => active?.abort() });
}
