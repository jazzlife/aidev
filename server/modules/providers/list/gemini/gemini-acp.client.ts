import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

/**
 * JSON-RPC client for `agy acp` — the Agent Client Protocol server of the
 * Antigravity CLI, which is how Gemini (on the user's Google subscription)
 * runs inside this app.
 *
 * One client owns one child process. The protocol is newline-delimited
 * JSON-RPC 2.0 over stdio in both directions: this side sends requests
 * (`initialize`, `session/new`, `session/prompt` …) and receives replies plus
 * `session/update` notifications; the agent also sends requests of its own
 * (`session/request_permission`) that this side must answer.
 */

/** Binary name or path of the Antigravity CLI; the runtime image installs it as `agy`. */
const AGY_COMMAND = process.env.AGY_BIN || 'agy';

/** How long a control request (initialize, session/new …) may take; `session/prompt` waits for the turn. */
const CONTROL_REQUEST_TIMEOUT_MS = 60_000;

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type PendingRequest = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
};

/** An error the agent returned for a request, with its JSON-RPC code kept for callers that branch on it. */
export class AcpRequestError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(method: string, error: { code?: number; message?: string; data?: unknown }) {
    super(error.message || `agy acp rejected "${method}"`);
    this.name = 'AcpRequestError';
    this.code = error.code;
    this.data = error.data;
  }
}

/**
 * Environment for every `agy` process this server starts. The runtime image pins
 * the CLI version, so its background self-update is switched off: an update
 * swapping the binary under a running turn, or a newer protocol than the one
 * this client was written against, is worse than staying on the pinned build.
 * Used by the runtime, history and auth adapters of the Gemini provider.
 */
export function buildAgyEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    // Linux (the runtime containers) has no OS keyring: agy keeps the sign-in in its own file instead, and every agy
    // process here must agree on where — the in-app login writes it, the turns and the status probe read it
    ...(process.platform === 'linux' ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? '1' } : {}),
    ...extra,
  };
}

/** The `agy` command, for the Gemini adapters that run its one-shot subcommands (`models`, `usage`, `-p /logout`). */
export function getAgyCommand(): string {
  return AGY_COMMAND;
}


/**
 * Every process below `rootPid`, read from `ps` (POSIX only). agy runs commands in
 * a pty and leaves the ones it moved to the background running when it exits, so
 * a closed turn would otherwise leave a `sleep`, a dev server or a watcher behind
 * in the runtime for good.
 */
function listDescendants(rootPid: number): Promise<number[]> {
  if (process.platform === 'win32') {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid='], { timeout: 5_000 }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      const children = new Map<number, number[]>();
      for (const line of stdout.split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (Number.isFinite(pid) && Number.isFinite(ppid)) {
          children.set(ppid, [...(children.get(ppid) ?? []), pid]);
        }
      }
      const found: number[] = [];
      const queue = [...(children.get(rootPid) ?? [])];
      while (queue.length) {
        const pid = queue.shift() as number;
        found.push(pid);
        queue.push(...(children.get(pid) ?? []));
      }
      resolve(found);
    });
  });
}

type AcpClientOptions = {
  cwd: string;
  /** Extra CLI flags after `acp`, e.g. `--dangerously-skip-permissions`. */
  args?: string[];
  /** Extra environment on top of buildAgyEnv (a chat turn's CLI wrappers). */
  env?: Record<string, string>;
};

/**
 * A running `agy acp` process. Used by the Gemini runtime (one per turn) and the
 * Gemini history reader (one per `session/load`).
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private exitReason: string | null = null;
  private stderrTail = '';
  private notificationHandler: (method: string, params: unknown) => void = () => {};
  private requestHandler: (method: string, params: unknown) => Promise<unknown> = async (method) => {
    throw Object.assign(new Error(`Method not handled: ${method}`), { code: -32601 });
  };
  /** Resolves once the child has exited, whatever the cause. */
  readonly exited: Promise<void>;

  constructor(options: AcpClientOptions) {
    this.child = spawn(AGY_COMMAND, ['acp', ...(options.args ?? [])], {
      cwd: options.cwd,
      env: buildAgyEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let markExited = () => {};
    this.exited = new Promise<void>((resolve) => { markExited = resolve; });

    // agy logs to its own files; stderr is only kept to explain a process that dies.
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-2000);
    });

    const reader = readline.createInterface({ input: this.child.stdout });
    reader.on('line', (line) => this.handleLine(line));

    this.child.on('error', (error) => {
      this.failAll(error.message);
      markExited();
    });
    this.child.on('exit', (code, signal) => {
      reader.close();
      this.failAll(`agy acp exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})${this.lastStderrLine()}`);
      markExited();
    });
    // A child that dies mid-write raises EPIPE on the stream rather than at the
    // call site; without listeners that is an unhandled 'error' event.
    this.child.stdin.on('error', (error) => this.failAll(error.message));
    this.child.stdout.on('error', (error) => this.failAll(error.message));
    this.child.stderr.on('error', () => {});
  }

  /** Receives every `session/update` (and any other) notification from the agent. */
  onNotification(handler: (method: string, params: unknown) => void): void {
    this.notificationHandler = handler;
  }

  /** Answers requests the agent sends (`session/request_permission`). A throw becomes a JSON-RPC error. */
  onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  /** True once the process has exited or failed to start. */
  get isClosed(): boolean {
    return this.exitReason !== null;
  }

  /**
   * Sends one request and resolves with its result. `timeoutMs: 0` waits for as
   * long as the agent takes — used for `session/prompt`, whose reply only comes
   * when the whole turn is over.
   */
  request<T = unknown>(method: string, params: unknown, timeoutMs = CONTROL_REQUEST_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.exitReason) {
        reject(new Error(this.exitReason));
        return;
      }
      const id = this.nextId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`agy acp did not answer "${method}" within ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Sends a notification (no reply), e.g. `session/cancel`. */
  notify(method: string, params: unknown): void {
    if (!this.exitReason) {
      this.write({ jsonrpc: '2.0', method, params });
    }
  }

  /**
   * Ends the process: stdin is closed first so agy can flush the conversation
   * it is writing, then SIGTERM, and SIGKILL if it is still alive after
   * `graceMs`. Resolves once it has exited.
   */
  async close(graceMs = 3_000): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    // Taken before agy exits: its orphans are re-parented and can no longer be found from its pid.
    const descendants = this.child.pid ? await listDescendants(this.child.pid) : [];
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    const term = setTimeout(() => this.child.kill('SIGTERM'), Math.min(500, graceMs));
    const kill = setTimeout(() => this.child.kill('SIGKILL'), graceMs);
    await this.exited;
    clearTimeout(term);
    clearTimeout(kill);
    for (const pid of descendants) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
  }

  private write(message: JsonRpcMessage): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.failAll(error instanceof Error ? error.message : String(error));
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    // Reply to one of our requests.
    if (message.id !== undefined && !message.method) {
      const pending = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!pending) {
        return;
      }
      this.pending.delete(message.id as number);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new AcpRequestError(pending.method, message.error));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (!message.method) {
      return;
    }

    // A request from the agent: answer it, success or error, so it never hangs.
    if (message.id !== undefined) {
      const requestId = message.id;
      this.requestHandler(message.method, message.params).then(
        (result) => this.write({ jsonrpc: '2.0', id: requestId, result: result ?? null }),
        (error: unknown) => this.write({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      );
      return;
    }

    try {
      this.notificationHandler(message.method, message.params);
    } catch (error) {
      console.error('[Gemini] Notification handler failed:', error);
    }
  }

  private failAll(reason: string): void {
    if (!this.exitReason) {
      this.exitReason = reason;
    }
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(this.exitReason));
    }
    this.pending.clear();
  }

  private lastStderrLine(): string {
    const line = this.stderrTail.trim().split('\n').slice(-1)[0];
    return line ? ` — ${line}` : '';
  }
}

/** The `initialize` request every ACP session starts with; no client-side fs/terminal is offered, agy uses its own tools. */
export async function initializeAcp(client: AcpClient): Promise<Record<string, unknown>> {
  return client.request<Record<string, unknown>>('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
}

/** Outcome of one `agy` subcommand run by {@link runAgy}. */
export type AgyRunResult = { code: number | null; stdout: string; stderr: string };

/**
 * Runs a one-shot `agy` subcommand (`models`, `usage --json`, `-p /logout`) and
 * collects its output. Never rejects: a missing binary or a timeout comes back
 * as a null exit code. Used by the Gemini auth, models and usage adapters.
 */
export function runAgy(args: string[], timeoutMs = 20_000): Promise<AgyRunResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(AGY_COMMAND, args, { env: buildAgyEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr || error.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
