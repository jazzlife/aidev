import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { LLMProvider } from '@/shared/types.js';
import { normalizeProjectPath } from '@/shared/utils.js';

/**
 * Engine CLIs an agent runs from a chat turn (docs/aidev/ORCHESTRATION-PLAN.md §18.2-2) — `agy -p` from a Bash tool,
 * `codex exec` … — leave real conversations that the session synchronizers would list as new top-level chats, under a
 * project of their own for whatever folder the agent made. Every chat turn's engine process gets a PATH whose first
 * entry holds small recording wrappers for those CLIs, and the chat's id in AIDEV_PARENT_SESSION: a wrapper writes one
 * line (time, chat, engine, folder) and then runs the real CLI unchanged. A synchronizer finding a new conversation asks
 * here whether one of those lines explains it, and files it under that chat if so.
 *
 * The runtime's own engine processes are started straight from this server — their parent is this process, and the
 * wrappers record nothing for them (AIDEV_RUNTIME_PID). A CLI the user runs in the web terminal has no
 * AIDEV_PARENT_SESSION and stays a top-level chat, as before. Nothing here can stop a CLI from running: a wrapper that
 * cannot write its line (a sandbox, a full disk) still runs the real CLI.
 */

const LOG_PATH = path.join(os.tmpdir(), 'aidev-cli-launches.log');
const SHIM_DIR = path.join(os.tmpdir(), 'aidev-cli-shims');
/** The CLIs wrapped, and the provider whose conversations each leaves. */
const ENGINE_COMMANDS: Record<string, LLMProvider> = { agy: 'gemini', codex: 'codex', claude: 'claude', opencode: 'opencode' };
/** A conversation is a launch's when it appears up to this long after it (CLI start-up, a slow first write) … */
const MATCH_AFTER_MS = 10 * 60_000;
/** … or this long before it (the wrapper writes whole seconds). */
const MATCH_BEFORE_MS = 5_000;
/** Lines older than this are never read again; the log is cut back when it grows past LOG_MAX_BYTES. */
const LOG_KEEP_MS = 24 * 3600_000;
const LOG_MAX_BYTES = 256 * 1024;

type Launch = { at: number; parentSessionId: string; provider: LLMProvider; cwd: string };

let shimsReady: boolean | null = null;
let cache: { mtimeMs: number; size: number; launches: Launch[] } | null = null;

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The real CLI on this server's PATH (never a wrapper), or null when it is not installed. Used by the wrappers below
 * and by claude-models.provider, whose cached menu belongs to the installed CLI version.
 */
export function findExecutable(command: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || path.resolve(dir) === SHIM_DIR) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** Pure part (exported for tests): one wrapper script — record the launch when an agent runs it, then the real CLI. */
export function shimScript(command: string, realPath: string, logPath: string): string {
  return [
    '#!/bin/sh',
    '# aidev: files the conversation this CLI starts under the chat whose agent ran it (ORCHESTRATION-PLAN §18.2-2)',
    'if [ -n "$AIDEV_PARENT_SESSION" ] && [ "$PPID" != "$AIDEV_RUNTIME_PID" ]; then',
    `  { printf '%s\\t%s\\t%s\\t%s\\n' "$(date +%s)" "$AIDEV_PARENT_SESSION" ${shellQuote(command)} "$PWD" >> ${shellQuote(logPath)}; } 2>/dev/null || true`,
    'fi',
    `exec ${shellQuote(realPath)} "$@"`,
    '',
  ].join('\n');
}

/** Writes the wrappers once per server start; false (and no wrapping) when none could be written. */
function ensureShims(): boolean {
  if (shimsReady !== null) return shimsReady;
  if (process.platform === 'win32') return (shimsReady = false);
  try {
    fs.mkdirSync(SHIM_DIR, { recursive: true });
    let written = 0;
    for (const command of Object.keys(ENGINE_COMMANDS)) {
      const realPath = findExecutable(command);
      const shimPath = path.join(SHIM_DIR, command);
      if (!realPath) {
        fs.rmSync(shimPath, { force: true });
        continue;
      }
      fs.writeFileSync(shimPath, shimScript(command, realPath, LOG_PATH), { mode: 0o755 });
      fs.chmodSync(shimPath, 0o755);
      written += 1;
    }
    shimsReady = written > 0;
  } catch (error) {
    console.warn(`[agent-cli] wrappers unavailable: ${error instanceof Error ? error.message : String(error)}`);
    shimsReady = false;
  }
  return shimsReady;
}

/**
 * The environment a chat turn's engine process runs with on top of its own, so the CLIs its agent runs are recorded
 * against this chat. Empty when there is no chat id or the wrappers are unavailable (nothing changes then).
 * Used by provider-runtime.service (every chat turn) and, through the providers barrel, by aidev-tools
 * (delegate-task.service: a sub-agent's CLIs belong to the chat that delegated it).
 */
export function agentCliEnv(appSessionId: string | null | undefined): Record<string, string> {
  if (!appSessionId || !ensureShims()) return {};
  return {
    PATH: `${SHIM_DIR}${path.delimiter}${process.env.PATH ?? ''}`,
    AIDEV_PARENT_SESSION: appSessionId,
    AIDEV_RUNTIME_PID: String(process.pid),
  };
}

/** Pure part (exported for tests): the log lines still worth matching, oldest first. */
export function parseLaunchLog(text: string, now: number): Launch[] {
  const launches: Launch[] = [];
  for (const line of text.split('\n')) {
    const [seconds, parentSessionId, command, ...cwdParts] = line.split('\t');
    const provider = ENGINE_COMMANDS[command ?? ''];
    const at = Number(seconds) * 1000;
    const cwd = cwdParts.join('\t').trim();
    if (!provider || !parentSessionId || !cwd || !Number.isFinite(at) || now - at > LOG_KEEP_MS) continue;
    launches.push({ at, parentSessionId, provider, cwd: normalizeProjectPath(cwd) });
  }
  return launches;
}

function readLaunches(): Launch[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(LOG_PATH);
  } catch {
    return [];
  }
  if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.launches;
  try {
    const text = fs.readFileSync(LOG_PATH, 'utf8');
    const launches = parseLaunchLog(text, Date.now());
    if (stat.size > LOG_MAX_BYTES) {
      // keep only what can still match; a line a wrapper appends meanwhile is lost at worst (its chat stays top-level)
      fs.writeFileSync(LOG_PATH, text.split('\n').slice(-500).join('\n'));
    }
    cache = { mtimeMs: stat.mtimeMs, size: stat.size, launches };
    return launches;
  } catch {
    return [];
  }
}

/** Pure part (exported for tests): the chat whose agent started this conversation, from the launches recorded. */
export function matchLaunch(launches: Launch[], provider: LLMProvider, projectPath: string, createdMs: number): string | null {
  const cwd = normalizeProjectPath(projectPath);
  let best: Launch | null = null;
  for (const launch of launches) {
    if (launch.provider !== provider || launch.cwd !== cwd) continue;
    if (createdMs < launch.at - MATCH_BEFORE_MS || createdMs > launch.at + MATCH_AFTER_MS) continue;
    if (!best || launch.at > best.at) best = launch;
  }
  return best?.parentSessionId ?? null;
}

/**
 * The chat a conversation found on disk belongs to, when an agent of that chat ran the CLI that started it; null
 * otherwise. `createdAt` falls back to `updatedAt` where the filesystem keeps no birth time.
 * Used by the Claude, Codex, Gemini and OpenCode session synchronizers.
 */
export function findAgentCliParent(provider: LLMProvider, projectPath: string, createdAt?: string, updatedAt?: string): string | null {
  const created = Date.parse(createdAt ?? '');
  const createdMs = Number.isFinite(created) && created > Date.UTC(2000, 0, 1) ? created : Date.parse(updatedAt ?? '');
  if (!Number.isFinite(createdMs)) return null;
  const launches = readLaunches();
  return launches.length ? matchLaunch(launches, provider, projectPath, createdMs) : null;
}
