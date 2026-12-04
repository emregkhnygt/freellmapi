import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_PROMPT_CHARS = 20_000;
const MAX_OUTPUT_CHARS = 40_000;

type CodexMode = 'read_only' | 'workspace_write';

interface RpcMessage {
  id?: number;
  method?: string;
  result?: any;
  error?: { message?: string };
  params?: any;
}

function configuredWorkspace(): string {
  const value = process.env.MCP_CODEX_WORKSPACE?.trim();
  if (!value) throw new Error('Codex bridge is not configured: MCP_CODEX_WORKSPACE is missing');
  return value;
}

async function resolveWorkspace(): Promise<string> {
  const configured = configuredWorkspace();
  if (!isAbsolute(configured)) throw new Error('MCP_CODEX_WORKSPACE must be an absolute path');
  const workspace = await realpath(configured);
  const info = await stat(workspace);
  if (!info.isDirectory()) throw new Error('MCP_CODEX_WORKSPACE must point to a directory');
  return workspace;
}

function codexChildEnvironment(): NodeJS.ProcessEnv {
  // Do not forward FreeLLMAPI provider keys or server secrets to the Codex agent.
  const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'TERM', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CODEX_HOME'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

function timeoutMs(): number {
  const parsed = Number(process.env.MCP_CODEX_TIMEOUT_MS);
  return Number.isInteger(parsed) && parsed >= 5_000 && parsed <= MAX_TIMEOUT_MS
    ? parsed
    : DEFAULT_TIMEOUT_MS;
}

export function codexBridgeStatus(): unknown {
  const workspaceConfigured = Boolean(process.env.MCP_CODEX_WORKSPACE?.trim());
  return {
    configured: workspaceConfigured,
    workspace_configured: workspaceConfigured,
    workspace_write_enabled: process.env.MCP_CODEX_ALLOW_WORKSPACE_WRITE === '1',
    executable: process.env.CODEX_CLI_PATH?.trim() || 'codex',
    default_mode: 'read_only',
    max_timeout_ms: MAX_TIMEOUT_MS,
  };
}

export async function runCodexTask(args: Record<string, unknown>): Promise<unknown> {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`prompt must contain 1-${MAX_PROMPT_CHARS} characters`);
  }
  const mode: CodexMode = args.mode === 'workspace_write' ? 'workspace_write' : 'read_only';
  if (args.mode !== undefined && args.mode !== 'read_only' && args.mode !== 'workspace_write') {
    throw new Error('mode must be read_only or workspace_write');
  }
  if (mode === 'workspace_write' && process.env.MCP_CODEX_ALLOW_WORKSPACE_WRITE !== '1') {
    throw new Error('workspace_write is disabled; set MCP_CODEX_ALLOW_WORKSPACE_WRITE=1 after reviewing the security boundary');
  }

  const cwd = await resolveWorkspace();
  const command = process.env.CODEX_CLI_PATH?.trim() || 'codex';
  const timeout = timeoutMs();

  return new Promise((resolve, reject) => {
    const child = spawn(command, ['app-server'], {
      cwd,
      env: codexChildEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let nextId = 1;
    let stdoutBuffer = '';
    let stderrTail = '';
    let output = '';
    let settled = false;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

    const finish = (error?: Error, result?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      for (const item of pending.values()) item.reject(error ?? new Error('Codex App Server closed'));
      pending.clear();
      if (error) reject(error);
      else resolve(result);
    };

    const timer = setTimeout(() => finish(new Error(`Codex task timed out after ${timeout}ms`)), timeout);

    const send = (method: string, params?: Record<string, unknown>) => {
      const id = nextId++;
      const message: Record<string, unknown> = { id, method };
      if (params) message.params = params;
      return new Promise<any>((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        child.stdin.write(`${JSON.stringify(message)}\n`);
      });
    };

    const notify = (method: string, params?: Record<string, unknown>) => {
      const message: Record<string, unknown> = { method };
      if (params) message.params = params;
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    const onMessage = (message: RpcMessage) => {
      if (message.id !== undefined) {
        const request = pending.get(message.id);
        if (request) {
          pending.delete(message.id);
          if (message.error) request.reject(new Error(sanitizeProviderErrorMessage(message.error.message || 'Codex App Server request failed')));
          else request.resolve(message.result);
        }
        return;
      }
      if (message.method === 'item/agentMessage/delta') {
        const delta = message.params?.delta;
        if (typeof delta === 'string') output = (output + delta).slice(-MAX_OUTPUT_CHARS);
      } else if (message.method === 'item/completed') {
        const item = message.params?.item;
        if (item?.type === 'agentMessage' && typeof item.text === 'string' && !output) {
          output = item.text.slice(0, MAX_OUTPUT_CHARS);
        }
      } else if (message.method === 'turn/completed') {
        const status = message.params?.turn?.status || 'completed';
        const turnError = message.params?.turn?.error?.message;
        const result = {
          status,
          mode,
          workspace: cwd,
          output: output.trim(),
          error: typeof turnError === 'string' ? sanitizeProviderErrorMessage(turnError) : null,
          turn_id: message.params?.turn?.id || null,
        };

        // A completed notification can describe a failed, cancelled, or
        // interrupted turn. Never report those outcomes as a successful MCP call.
        if (status !== 'completed' || turnError) {
          const detail = typeof turnError === 'string' && turnError.trim()
            ? sanitizeProviderErrorMessage(turnError)
            : `Codex task ended with status: ${status}`;
          finish(new Error(detail));
        } else {
          finish(undefined, result);
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line) {
          try { void onMessage(JSON.parse(line) as RpcMessage); }
          catch { /* Ignore non-JSON diagnostic lines; JSON-RPC replies are handled below. */ }
        }
        newline = stdoutBuffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4_000);
    });
    child.on('error', error => finish(new Error(`Could not start Codex App Server: ${sanitizeProviderErrorMessage(error.message)}`)));
    child.on('exit', code => {
      if (!settled) {
        const detail = sanitizeProviderErrorMessage(stderrTail.trim());
        finish(new Error(`Codex App Server exited before completing the task (code ${code ?? 'unknown'})${detail ? `: ${detail}` : ''}`));
      }
    });

    void (async () => {
      try {
        await send('initialize', {
          clientInfo: { name: 'freellmapi', title: 'FreeLLMAPI Codex bridge', version: '0.1.0' },
          capabilities: {},
        });
        notify('initialized', {});
        const thread = await send('thread/start', {
          cwd,
          approvalPolicy: 'never',
          sandbox: mode === 'workspace_write' ? 'workspace-write' : 'read-only',
          ephemeral: true,
          persistExtendedHistory: false,
          experimentalRawEvents: false,
        });
        const threadId = thread?.thread?.id;
        if (typeof threadId !== 'string' || !threadId) throw new Error('Codex App Server did not return a thread id');
        const turn = await send('turn/start', {
          threadId,
          cwd,
          approvalPolicy: 'never',
          sandboxPolicy: { type: mode === 'workspace_write' ? 'workspaceWrite' : 'readOnly' },
          input: [{ type: 'text', text: prompt }],
        });
        if (!turn?.turn?.id) throw new Error('Codex App Server did not return a turn id');
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Codex App Server request failed'));
      }
    })();
  });
}
