import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { Database as SqliteDatabase } from 'better-sqlite3';
import spawn from 'cross-spawn';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { parseFrontMatter } from '@/shared/frontmatter.js';
import type {
  AnyRecord,
  ApiSuccessShape,
  AppErrorOptions,
  NormalizedMessage,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderSkillSource,
  OpenCodeRunError,
  ProviderModelLimit,
  ProviderUsageLimit,
  SubagentActivity,
  WorkspacePathValidationResult,
} from '@/shared/types.js';

//----------------- ENVIRONMENT UTILITIES ------------
/**
 * Indicates whether the backend is running in hosted Platform mode rather than
 * self-hosted OSS mode. The server bootstrap, Agent, Auth, and Browser Use
 * modules use this shared flag to keep environment-dependent behavior aligned.
 * Environment variables must be loaded before this module is evaluated.
 */
export const IS_PLATFORM = process.env.VITE_IS_PLATFORM === 'true';

// ---------------------------
//----------------- CODEX SANDBOX UTILITIES ------------
let codexUserNamespacesBlocked: boolean | null = null;

/**
 * Config overrides every `new Codex(...)` on this host must carry so its sandbox can run commands.
 * Codex sandboxes Linux commands with bubblewrap, which needs unprivileged user namespaces; the
 * server's runtime container has none (the host kernel sets apparmor_restrict_unprivileged_userns=1),
 * so every sandboxed command — read-only included — failed with "bwrap: No permissions to create a
 * new namespace". Codex's Landlock sandbox needs no namespaces and enforces the same policy. Used by
 * the Codex runtime provider and every aidev-tools side turn (verifier, curator, designer, judge,
 * knowledge check). Empty elsewhere; the procfs probe runs once per process.
 */
export function codexSandboxConfig(): Record<string, unknown> {
  if (codexUserNamespacesBlocked === null) {
    const read = (file: string) => {
      try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
    };
    codexUserNamespacesBlocked = process.platform === 'linux' && (
      read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1'
      || read('/proc/sys/kernel/unprivileged_userns_clone') === '0'
      || read('/proc/sys/user/max_user_namespaces') === '0'
    );
  }
  return codexUserNamespacesBlocked && !codexCliSandboxless() ? { features: { use_legacy_landlock: true } } : {};
}

/**
 * True where the current Codex CLI cannot start its sandbox on this host. Codex 0.177 dropped the Landlock-only
 * mode codexSandboxConfig relies on ("filesystem-restricted execution requires bubblewrap") and bubblewrap cannot
 * start in the server's runtime containers, so every read-only or workspace-write command fails there. The smoke
 * check that switched codex/current found that and wrote `none` to codex/<version>/sandbox
 * (deploy/aidev/runtime/agents-update.sh). There the runtime container is the isolation (user decisions 2026-10-13
 * for chats, 2026-12-13 for every Codex turn): see codexSandboxMode. Read on every call, so a switch applies at once.
 */
function codexCliSandboxless(): boolean {
  const cli = codexCliPath();
  if (!cli) return false;
  try { return fs.readFileSync(path.join(path.dirname(cli), 'sandbox'), 'utf8').trim() === 'none'; } catch { return false; }
}

/**
 * The sandbox a Codex turn that asks for `mode` runs on this host: `mode` itself, or danger-full-access where the
 * current CLI cannot start a sandbox here (codexCliSandboxless). Used by every read-only side turn (designer, judge,
 * curator, knowledge check, delegate_task's read access, the app-server judge).
 */
export function codexSandboxMode<M extends 'read-only' | 'workspace-write' | 'danger-full-access'>(mode: M): M | 'danger-full-access' {
  return codexCliSandboxless() ? 'danger-full-access' : mode;
}

/**
 * The sandbox a Codex side turn that runs checks may use on this host. Codex 0.153's Landlock fallback (see
 * codexSandboxConfig) panics on `workspace-write` — "permission profiles requiring direct runtime enforcement are
 * incompatible with --use-legacy-landlock", exit 101 — so where Landlock stands in, such a turn runs `read-only`
 * (it can still read files and run commands that do not write); danger-full-access where the CLI cannot start a sandbox
 * at all (codexCliSandboxless). Used by the run verifier, and by the Codex runtime provider and delegate_task to tell
 * such a host (anything but workspace-write: their workspace-write turns run without Codex's sandbox there).
 */
export function codexCheckSandboxMode(): 'workspace-write' | 'read-only' | 'danger-full-access' {
  if (codexCliSandboxless()) return 'danger-full-access';
  return Object.keys(codexSandboxConfig()).length ? 'read-only' : 'workspace-write';
}

// ---------------------------
//----------------- AGENT CLI UTILITIES ------------
/**
 * The Codex CLI the platform keeps at its newest release (docs/aidev/AGENT-AUTO-UPDATE.md): runtime-manager runs
 * deploy/aidev/runtime/agents-update.sh, which installs each release under /srv/app/agents/codex/<version> and points
 * codex/current at the one that passed its smoke check (AIDEV_AGENTS_DIR overrides the directory). Null where there
 * is none — a development machine, a runtime before the first update — and the caller keeps the CLI in node_modules,
 * whose model list stops at the release the app was built with (0.153 never lists gpt-6.3-astra). Checked on every
 * call, so a switch applies from the next launch. Claude and agy need no such lookup: the runtime's PATH starts with
 * /srv/app/agents/bin (runtime/entrypoint.mjs). Used by codexCliOptions and the two app-server clients (providers'
 * codex-app-server.client, aidev-tools' codex-judge.client).
 */
export function codexCliPath(): string | null {
  const cli = path.join(process.env.AIDEV_AGENTS_DIR ?? '/srv/app/agents', 'codex', 'current', 'cli');
  return fs.existsSync(cli) ? cli : null;
}

/**
 * The `new Codex({...})` options that start the newest CLI (codexCliPath), or none. Used by the Codex runtime provider
 * and every aidev-tools Codex turn (delegate_task, verifier, curator, designer, judge, knowledge check).
 */
export function codexCliOptions(): { codexPathOverride?: string } {
  const cli = codexCliPath();
  return cli ? { codexPathOverride: cli } : {};
}

// ---------------------------
//----------------- CODEX SIGN-IN FAILURES ------------
const CODEX_AUTH_FAILURE = /upgrade to plus|refresh token was rejected|failed to refresh token|not logged in|401 unauthorized|login is restricted to workspace/i;
let codexAuthFailure: { at: number; message: string } | null = null;

/**
 * Whether a Codex turn's error means the sign-in itself no longer works — the subscription lapsed (the account fell
 * back to a plan without Codex: "You've hit your usage limit. Upgrade to Plus to continue using Codex"), or the
 * login was rejected (a refresh token refused, signed out, a 401). Unlike a usage limit with a reset time, such a
 * refusal repeats on every turn until someone signs in again.
 */
export function isCodexAuthFailure(message: string): boolean {
  return CODEX_AUTH_FAILURE.test(message);
}

/**
 * Remembers a Codex turn's error when it is a sign-in failure (isCodexAuthFailure), so the Codex auth probe reports
 * "not signed in" and the gateway stops routing and verifying on Codex. Called with the error of every Codex turn —
 * the runtime provider and each aidev-tools side turn; other errors are ignored. In memory only, like the Claude one.
 */
export function noteCodexTurnError(error: unknown): void {
  // an Error, or the SDK's plain `{ message }` of a `turn.failed` event
  const message = typeof (error as { message?: unknown } | null)?.message === 'string' ? (error as { message: string }).message : String(error ?? '');
  if (isCodexAuthFailure(message)) codexAuthFailure = { at: Date.now(), message: message.slice(0, 300) };
}

/**
 * The recorded Codex sign-in failure, or null. A new sign-in clears it: Codex rewrites auth.json (CODEX_HOME or
 * ~/.codex) when it signs in, so an auth.json newer than the failure means the failure is old. Used by the Codex
 * auth probe and the run verifier; `clearCodexAuthFailure` resets it on sign-out.
 */
export function currentCodexAuthFailure(): { at: number; message: string } | null {
  if (!codexAuthFailure) return null;
  try {
    const authFile = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
    if (fs.statSync(authFile).mtimeMs > codexAuthFailure.at) codexAuthFailure = null;
  } catch {
    // no auth.json: signed out anyway, the failure stays until a new sign-in
  }
  return codexAuthFailure;
}

/** Forgets a recorded Codex sign-in failure: Codex sign-out (the next sign-in starts clean). */
export function clearCodexAuthFailure(): void {
  codexAuthFailure = null;
}

// ---------------------------
//----------------- NORMALIZED MESSAGE HELPER INPUT TYPES ------------
/**
 * Input payload accepted by `createNormalizedMessage`.
 *
 * Callers provide provider-specific fields plus the required `kind/provider`
 * pair; this helper fills missing envelope fields (`id`, `sessionId`,
 * `timestamp`) in a consistent way.
 */
type NormalizedMessageInput =
  {
    kind: NormalizedMessage['kind'];
    provider: NormalizedMessage['provider'];
    id?: string | null;
    sessionId?: string | null;
    timestamp?: string | null;
  } & Record<string, unknown>;

// ---------------------------
//----------------- HTTP HANDLER UTILITIES ------------
/**
 * Wraps arbitrary data in the standard API success envelope.
 *
 * Use this helper in route handlers to keep successful JSON responses consistent
 * across endpoints.
 */
export function createApiSuccessResponse<TData>(
  data: TData,
): ApiSuccessShape<TData> {
  return {
    success: true,
    data,
  };
}

/**
 * Converts an async Express handler into a standard `RequestHandler` and routes
 * rejected promises to Express error middleware.
 *
 * Use this to avoid repeating `try/catch(next)` in every async route.
 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    void Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// ---------------------------
//----------------- SHARED ERROR UTILITIES ------------
/**
 * Shared application error with HTTP status and machine-readable code metadata.
 *
 * Throw this from service/route layers when the caller should receive a
 * controlled error response rather than a generic 500.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = options.code ?? 'INTERNAL_ERROR';
    this.statusCode = options.statusCode ?? 500;
    this.details = options.details;
  }
}

// ---------------------------
//----------------- WORKSPACE PATH VALIDATION UTILITIES ------------
/**
 * Root directory that all workspace/project paths must stay under.
 *
 * This is resolved from `WORKSPACES_ROOT` when configured; otherwise it falls
 * back to the current user's home directory.
 */
export const WORKSPACES_ROOT = process.env.WORKSPACES_ROOT || os.homedir();

/**
 * Where projects live by convention and what the apps print as `~`: `PROJECTS_HOME`
 * when configured, else `<WORKSPACES_ROOT>/workspaces` when that folder exists (the
 * platform runtime keeps projects there), else `WORKSPACES_ROOT` itself. The folder
 * browser starts here and a typed `~/x` expands against it; path *validation* still
 * uses `WORKSPACES_ROOT`, so projects outside this folder keep working.
 */
export const PROJECTS_HOME = (() => {
  if (process.env.PROJECTS_HOME) return process.env.PROJECTS_HOME;
  const conventional = path.join(WORKSPACES_ROOT, 'workspaces');
  try {
    return fs.statSync(conventional).isDirectory() ? conventional : WORKSPACES_ROOT;
  } catch {
    return WORKSPACES_ROOT;
  }
})();

/**
 * System-critical paths that must never be used as workspace roots.
 *
 * The validation helper blocks these values directly and also blocks paths
 * nested under them (with explicit allow-list exceptions where necessary).
 */
export const FORBIDDEN_WORKSPACE_PATHS = [
  // Unix
  '/',
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/dev',
  '/proc',
  '/sys',
  '/var',
  '/boot',
  '/root',
  '/lib',
  '/lib64',
  '/opt',
  '/tmp',
  '/run',
  // Windows
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\System Volume Information',
  'C:\\$Recycle.Bin',
];

function stripWindowsLongPathPrefix(inputPath: string): string {
  if (inputPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${inputPath.slice('\\\\?\\UNC\\'.length)}`;
  }

  if (inputPath.startsWith('\\\\?\\')) {
    return inputPath.slice('\\\\?\\'.length);
  }

  return inputPath;
}

function shouldUseWindowsPathNormalization(inputPath: string): boolean {
  if (process.platform === 'win32') {
    return true;
  }

  return inputPath.startsWith('\\\\') || /^[a-zA-Z]:([\\/]|$)/.test(inputPath);
}

/**
 * Canonicalizes project/workspace paths for stable DB keys and comparisons.
 *
 * Normalization rules:
 * - trim whitespace
 * - strip Windows long-path prefixes (`\\?\` and `\\?\UNC\`)
 * - normalize path separators and dot segments
 * - trim trailing separators except for filesystem roots
 */
export function normalizeProjectPath(inputPath: string): string {
  if (typeof inputPath !== 'string') {
    return '';
  }

  const trimmed = inputPath.trim();
  if (!trimmed) {
    return '';
  }

  const withoutLongPrefix = stripWindowsLongPathPrefix(trimmed);
  const useWindowsPathRules = shouldUseWindowsPathNormalization(withoutLongPrefix);
  const normalized = useWindowsPathRules
    ? path.win32.normalize(withoutLongPrefix)
    : path.posix.normalize(withoutLongPrefix);

  if (!normalized) {
    return '';
  }

  const parser = useWindowsPathRules ? path.win32 : path.posix;
  const root = parser.parse(normalized).root;
  if (normalized === root) {
    return normalized;
  }

  return normalized.replace(/[\\/]+$/, '');
}

/**
 * Validates that a user-supplied workspace path is safe to use.
 *
 * Call this before any filesystem mutation that creates or registers projects.
 * The function resolves symlinks, enforces `WORKSPACES_ROOT` containment, and
 * blocks known system directories.
 */
export async function validateWorkspacePath(requestedPath: string): Promise<WorkspacePathValidationResult> {
  try {
    const normalizedRequestedPath = normalizeProjectPath(requestedPath);
    if (!normalizedRequestedPath) {
      return {
        valid: false,
        error: 'Workspace path is required',
      };
    }

    const absolutePath = path.resolve(normalizedRequestedPath);
    const normalizedPath = normalizeProjectPath(absolutePath);

    if (FORBIDDEN_WORKSPACE_PATHS.includes(normalizedPath) || normalizedPath === '/') {
      return {
        valid: false,
        error: 'Cannot use system-critical directories as workspace locations',
      };
    }

    for (const forbiddenPath of FORBIDDEN_WORKSPACE_PATHS) {
      const normalizedForbiddenPath = normalizeProjectPath(forbiddenPath);
      if (
        normalizedPath === normalizedForbiddenPath
        || normalizedPath.startsWith(`${normalizedForbiddenPath}${path.sep}`)
      ) {
        // Allow specific user-writable folders under /var.
        if (
          normalizedForbiddenPath === '/var'
          && (normalizedPath.startsWith('/var/tmp') || normalizedPath.startsWith('/var/folders'))
        ) {
          continue;
        }

        return {
          valid: false,
          error: `Cannot create workspace in system directory: ${forbiddenPath}`,
        };
      }
    }

    let resolvedPath = normalizeProjectPath(absolutePath);
    try {
      await access(absolutePath);
      resolvedPath = normalizeProjectPath(await realpath(absolutePath));
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }

      const parentPath = path.dirname(absolutePath);
      try {
        const parentRealPath = await realpath(parentPath);
        resolvedPath = normalizeProjectPath(path.join(parentRealPath, path.basename(absolutePath)));
      } catch (parentError) {
        const parentFileError = parentError as NodeJS.ErrnoException;
        if (parentFileError.code !== 'ENOENT') {
          throw parentFileError;
        }
      }
    }

    const resolvedWorkspaceRoot = normalizeProjectPath(await realpath(WORKSPACES_ROOT));
    if (
      !resolvedPath.startsWith(`${resolvedWorkspaceRoot}${path.sep}`)
      && resolvedPath !== resolvedWorkspaceRoot
    ) {
      return {
        valid: false,
        error: `Workspace path must be within the allowed workspace root: ${WORKSPACES_ROOT}`,
      };
    }

    try {
      await access(absolutePath);
      const pathStats = await lstat(absolutePath);
      if (pathStats.isSymbolicLink()) {
        const symlinkTarget = await readlink(absolutePath);
        const resolvedSymlinkPath = path.resolve(path.dirname(absolutePath), symlinkTarget);
        const realSymlinkPath = await realpath(resolvedSymlinkPath);
        if (
          !realSymlinkPath.startsWith(`${resolvedWorkspaceRoot}${path.sep}`)
          && realSymlinkPath !== resolvedWorkspaceRoot
        ) {
          return {
            valid: false,
            error: 'Symlink target is outside the allowed workspace root',
          };
        }
      }
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }
    }

    return {
      valid: true,
      resolvedPath,
    };
  } catch (error) {
    return {
      valid: false,
      error: `Path validation failed: ${(error as Error).message}`,
    };
  }
}

// ---------------------------
//----------------- NORMALIZED PROVIDER MESSAGE UTILITIES ------------
/**
 * Generates a stable unique id for normalized provider messages.
 */
export function generateMessageId(prefix = 'msg'): string {
  return `${prefix}_${randomUUID()}`;
}

/**
 * Creates a normalized provider message and fills the shared envelope fields.
 *
 * Provider adapters and live SDK handlers pass through provider-specific fields,
 * while this helper guarantees every emitted event has an id, session id,
 * timestamp, and provider marker.
 */
export function createNormalizedMessage(fields: NormalizedMessageInput): NormalizedMessage {
  return {
    ...fields,
    id: fields.id || generateMessageId(fields.kind),
    sessionId: fields.sessionId || '',
    timestamp: fields.timestamp || new Date().toISOString(),
    provider: fields.provider,
  };
}

/**
 * Build the unified terminal `complete` lifecycle message.
 *
 * Contract: every provider run ends with exactly one `complete` (the
 * abort-session handler emits it on behalf of cancelled runs, so aborted runs
 * must NOT emit their own). The frontend treats `complete` as the only
 * terminal signal and never needs provider-specific handling:
 *
 * - `sessionId`     — the id the client knows this run by ('' if never discovered)
 * - `actualSessionId` — canonical id after the run; equals `sessionId` unless
 *                       the provider rewrote it mid-run
 * - `exitCode`      — 0 on success; a missing/null code (e.g. killed process)
 *                     is reported as failure
 * - `success`       — exitCode === 0 and not aborted
 * - `aborted`       — run was cancelled by the user
 * - `superseded`    — the user cut in with a new message and that turn starts
 *                     right behind this frame, so clients keep the session
 *                     shown as busy instead of idle (set here with `aborted`;
 *                     the run registry also sets it on a run's own `complete`
 *                     that races the abort)
 */
export function createCompleteMessage(opts: {
  provider: NormalizedMessage['provider'];
  sessionId?: string | null;
  actualSessionId?: string | null;
  exitCode?: number | null;
  aborted?: boolean;
  superseded?: boolean;
  usageLimit?: ProviderUsageLimit | null;
  /** an orchestration turn paused on one model's own share (ORCHESTRATION-PLAN §7.4) */
  modelLimit?: ProviderModelLimit | null;
  /** the concrete model the turn ran, when the provider knows it */
  modelVersion?: string | null;
}): NormalizedMessage {
  const exitCode = typeof opts.exitCode === 'number' ? opts.exitCode : 1;
  const aborted = Boolean(opts.aborted);

  return createNormalizedMessage({
    kind: 'complete',
    provider: opts.provider,
    sessionId: opts.sessionId || null,
    actualSessionId: opts.actualSessionId || opts.sessionId || null,
    exitCode,
    success: exitCode === 0 && !aborted,
    aborted,
    ...(aborted && opts.superseded ? { superseded: true } : {}),
    ...(opts.usageLimit ? { usageLimit: opts.usageLimit } : {}),
    ...(opts.modelLimit ? { modelLimit: opts.modelLimit } : {}),
    ...(opts.modelVersion ? { modelVersion: opts.modelVersion } : {}),
  });
}

// ---------------------------
//----------------- TOOL OUTPUT SIZE UTILITIES ------------
/**
 * Cuts a tool output to `maxLength` characters and says how many it left out; a shorter one is returned as it is.
 *
 * The kept part is copied. V8's `slice` only points into the original, so a cut output held in the history cache kept
 * the whole of it in memory (2026-12-29: 669 MB for a page of 0.8 MB). Used by the transcript pass
 * (message-unification) and the subagent timeline below.
 */
export function truncateToolOutput(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  const kept = Buffer.from(value.slice(0, maxLength), 'utf8').toString('utf8');
  return `${kept}\n… ${value.length - maxLength} more characters`;
}

// ---------------------------
//----------------- SUBAGENT TIMELINE UTILITIES ------------
/**
 * Longest tool output kept on one subagent activity.
 *
 * A subagent's timeline is nested inside a collapsed panel, so it is a preview
 * of what the agent did, never the primary place its output is read. Sending
 * every child command's full output made the history payload of an
 * agent-heavy session grow by megabytes for content almost nobody expands.
 */
const MAX_SUBAGENT_ACTIVITY_CONTENT = 4000;

function truncateForPreview(value: string | undefined): string | undefined {
  return typeof value === 'string' ? truncateToolOutput(value, MAX_SUBAGENT_ACTIVITY_CONTENT) : value;
}

/**
 * Trims one subagent activity down to what its nested preview can show.
 *
 * Used by both provider session adapters so a Claude agent's timeline and a
 * Codex agent's timeline cost the same to transport.
 */
export function truncateSubagentActivity(activity: SubagentActivity): SubagentActivity {
  const truncatedContent = truncateForPreview(activity.content);
  const truncatedResult = activity.toolResult
    ? { ...activity.toolResult, content: truncateForPreview(activity.toolResult.content) }
    : activity.toolResult;

  if (truncatedContent === activity.content && truncatedResult === activity.toolResult) {
    return activity;
  }

  return { ...activity, content: truncatedContent, toolResult: truncatedResult };
}

// ---------------------------
//----------------- CONVERSATION HISTORY PAGINATION UTILITIES ------------
/**
 * Slices one page from the END of a chronologically ordered message list.
 *
 * This is the single pagination contract for conversation history across all
 * providers: `offset = 0` returns the most recent `limit` items, increasing
 * offsets walk backwards in time (for "scroll up to load older" UIs), and a
 * `null` limit returns everything. Items must already be sorted oldest-first;
 * the returned page preserves that order.
 *
 * Every provider history reader must use this helper instead of slicing
 * manually so `offset`/`limit` query params behave identically regardless of
 * which provider produced the session.
 */
export function sliceTailPage<T>(
  items: T[],
  limit: number | null,
  offset: number,
): { page: T[]; hasMore: boolean } {
  const total = items.length;
  const normalizedOffset = Math.max(0, offset);

  if (limit === null) {
    // A null limit returns the full list; offset still trims newest entries
    // so "everything before the page I already have" stays expressible.
    const end = Math.max(0, total - normalizedOffset);
    return {
      page: items.slice(0, end),
      hasMore: false,
    };
  }

  const end = Math.max(0, total - normalizedOffset);
  const start = Math.max(0, end - Math.max(0, limit));
  return {
    page: items.slice(start, end),
    hasMore: start > 0,
  };
}

// ---------------------------
//----------------- MCP CONFIG PARSING UTILITIES ------------
/**
 * Safely narrows an unknown value to a plain object record.
 *
 * This deliberately rejects arrays, `null`, and primitive values so callers can
 * treat the returned value as a JSON-style object map without repeating the same
 * defensive shape checks at every config read site.
 */
export const readObjectRecord = (value: any): AnyRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as AnyRecord;
};

/**
 * Reads an optional string from unknown input and normalizes empty or whitespace-only
 * values to `undefined`.
 *
 * This is useful when parsing config files where a field may be missing, present
 * with the wrong type, or present as an empty string that should be treated as
 * "not configured".
 */
export const readOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

/**
 * Reads an optional string array from unknown input.
 *
 * Non-array values are ignored, and any array entries that are not strings are
 * filtered out. This lets provider config readers consume loosely shaped JSON/TOML
 * data without failing on incidental invalid members.
 */
export const readStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((entry): entry is string => typeof entry === 'string');
};

/**
 * Reads an optional string-to-string map from unknown input.
 *
 * The function first ensures the source value is a plain object, then keeps only
 * keys whose values are strings. If no valid entries remain, it returns `undefined`
 * so callers can distinguish "no usable map" from an empty object that was
 * intentionally authored downstream.
 */
export const readStringRecord = (value: unknown): Record<string, string> | undefined => {
  const record = readObjectRecord(value);
  if (!record) {
    return undefined;
  }

  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') {
      normalized[key] = entry;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

// ---------------------------
//----------------- PROVIDER MODEL LOOKUP UTILITIES ------------
/**
 * Builds the standard "default current model" result used when a provider
 * cannot resolve a session-backed active model.
 *
 * Provider model adapters should call this after loading their supported model
 * catalog so the fallback stays aligned with the provider's current `DEFAULT`
 * selection instead of drifting to a hard-coded duplicate.
 */
export function buildDefaultProviderCurrentActiveModel(
  models: ProviderModelsDefinition,
): ProviderCurrentActiveModel {
  return {
    model: models.DEFAULT,
  };
}

/**
 * The model name to hand the Claude CLI for a platform model name. The platform's `best` (routing D4,
 * model floors, provider policy, the model picker) means the strongest model, Fable. Claude Code 2.1.276
 * resolved its own `best` alias to Fable, but newer versions (2.1.322, 2026-11-11) resolve it to the
 * account's default (Opus), so `best` is sent as `fable` — the CLI's alias for its latest Fable. Every
 * other name is passed through unchanged. Used by the Claude runtime and the aidev side turns
 * (verifier, designer, knowledge check, lesson curator), the code that hands a model to the SDK.
 */
export function claudeCliModel<T extends string | null | undefined>(model: T): T | 'fable' {
  return model === 'best' ? 'fable' : model;
}

/**
 * The environment the Claude CLI runs a conversation in: `base` plus the auto-compact window. Claude Code
 * 2.1.334+ compacts a 1M-context model's conversation at an "auto" window of about 400K (near 367K tokens);
 * the agent auto-update (2026-12-13) took the runtime past it, and conversations that used to run to ~967K
 * were compacted at ~368K. The whole window is kept, as before; a model with a smaller one is capped at its
 * own by the CLI, and a CLAUDE_CODE_AUTO_COMPACT_WINDOW already in `base` wins. Used by the Claude chat
 * runtime and the delegated Claude workers.
 */
export function claudeCliEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000', ...base };
}

/**
 * True for a Claude transcript row that records an API request rather than the conversation. Claude
 * Code 2.1.322 (2026-11-11) writes `api-request`, `api-request-shape` and `api-request-blob` rows into
 * the session JSONL next to the conversation; a blob carries a full `message` — every tool call again,
 * and tool results with an injected "Tool loaded." text — but has no `uuid`. Readers that take any row
 * with a `message` must skip these, or the chat shows each command twice and "Tool loaded." lines.
 * Used by the Claude session history reader and the session search.
 */
export function isClaudeApiRequestRow(row: { type?: unknown } | null | undefined): boolean {
  return typeof row?.type === 'string' && row.type.startsWith('api-request');
}

// ---------------------------
//----------------- WEBSOCKET PAYLOAD PARSING UTILITIES ------------
/**
 * Parses one websocket message payload into a plain JSON object record.
 *
 * Use this in realtime handlers that receive raw websocket payloads as `string`,
 * `Buffer`, `ArrayBuffer`, or chunk arrays. The helper converts supported
 * payload formats to UTF-8 text, parses JSON, and returns only object payloads.
 * Primitive/array/invalid payloads return `null` so callers can handle bad input
 * without throwing from deeply nested message handlers.
 */
export const parseIncomingJsonObject = (payload: unknown): AnyRecord | null => {
  let text: string | null = null;

  if (typeof payload === 'string') {
    text = payload;
  } else if (Buffer.isBuffer(payload)) {
    text = payload.toString('utf8');
  } else if (payload instanceof ArrayBuffer) {
    text = Buffer.from(payload).toString('utf8');
  } else if (Array.isArray(payload)) {
    const buffers = payload
      .map((entry) => {
        if (Buffer.isBuffer(entry)) {
          return entry;
        }

        if (entry instanceof ArrayBuffer) {
          return Buffer.from(entry);
        }

        if (ArrayBuffer.isView(entry)) {
          return Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
        }

        return null;
      })
      .filter((entry): entry is Buffer => entry !== null);

    if (buffers.length > 0) {
      text = Buffer.concat(buffers).toString('utf8');
    }
  }

  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    return readObjectRecord(parsed);
  } catch {
    return null;
  }
};

/**
 * Reads a JSON config file and guarantees a plain object result.
 *
 * Missing files are treated as an empty config object so provider-specific MCP
 * readers can operate against first-run environments without special-case file
 * existence checks. If the file exists but contains invalid JSON, the parse error
 * is preserved and rethrown.
 */
export const readJsonConfig = async (filePath: string): Promise<Record<string, unknown>> => {
  try {
    const content = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return readObjectRecord(parsed) ?? {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }

    throw error;
  }
};

/**
 * Writes a JSON config file with stable, human-readable formatting.
 *
 * The parent directory is created automatically so callers can persist config into
 * provider-specific folders without pre-creating the directory tree. Output always
 * ends with a trailing newline to keep the file diff-friendly.
 */
export const writeJsonConfig = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};

// ---------------------------
//----------------- PROVIDER SKILL FILE UTILITIES ------------
async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    const gitMarkerStats = await stat(path.join(dirPath, '.git'));
    return gitMarkerStats.isDirectory() || gitMarkerStats.isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the highest git worktree root visible from a starting directory.
 *
 * Provider skill systems such as Codex and OpenCode walk upward through parent
 * folders when resolving repository/project skills. Use this helper when a
 * provider needs the topmost `.git` marker instead of only the nearest one, so
 * monorepos and nested package folders discover shared root-level skills once.
 */
export async function findTopmostGitRoot(startPath: string): Promise<string | null> {
  let currentPath = path.resolve(startPath);
  let topmostGitRoot: string | null = null;

  while (true) {
    if (await hasGitMarker(currentPath)) {
      topmostGitRoot = currentPath;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return topmostGitRoot;
}

/**
 * Adds one provider skill source after normalizing and de-duplicating its root.
 *
 * Provider skill lookup rules often point at overlapping folders (for example a
 * workspace folder can also be the git root). Use this helper while building a
 * provider's `ProviderSkillSource[]` so the shared skills scanner reads each
 * physical root once and still preserves provider-specific scope/command data.
 */
export function addUniqueProviderSkillSource(
  sources: ProviderSkillSource[],
  seenRootDirs: Set<string>,
  source: ProviderSkillSource,
): void {
  const normalizedRootDir = path.resolve(source.rootDir);
  if (seenRootDirs.has(normalizedRootDir)) {
    return;
  }

  seenRootDirs.add(normalizedRootDir);
  sources.push({ ...source, rootDir: normalizedRootDir });
}

// ---------------------------
//----------------- PROVIDER SKILL MARKDOWN UTILITIES ------------
/**
 * Finds direct child skill markdown files under a provider skill root.
 *
 * Skill systems usually store one skill per child directory, so direct mode
 * scans only `<root>/<skill-name>/SKILL.md`. Recursive mode is reserved for
 * provider sources that can nest skills arbitrarily, and it returns every
 * descendant `SKILL.md`. Missing or unreadable roots return an empty list
 * because users may not have every provider installed or configured.
 */
export async function findProviderSkillMarkdownFiles(
  rootDir: string,
  options: { recursive?: boolean } = {},
): Promise<string[]> {
  const skillFiles: string[] = [];

  const collectRecursive = async (dirPath: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    try {
      const skillPath = path.join(dirPath, 'SKILL.md');
      const skillStats = await stat(skillPath);
      if (skillStats.isFile()) {
        skillFiles.push(skillPath);
      }
    } catch {
      // Directories without SKILL.md are expected while walking plugin trees.
    }

    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        await collectRecursive(path.join(dirPath, entry.name));
      }
    }
  };

  if (options.recursive) {
    await collectRecursive(rootDir);
    return skillFiles.sort((left, right) => left.localeCompare(right));
  }

  try {
    const entries = await readdir(rootDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }

      const skillPath = path.join(rootDir, entry.name, 'SKILL.md');
      try {
        const skillStats = await stat(skillPath);
        if (skillStats.isFile()) {
          skillFiles.push(skillPath);
        }
      } catch {
        // A partial skill directory should not block discovery of sibling skills.
      }
    }

    return skillFiles.sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Reads the `name` and `description` fields from a provider skill markdown file.
 *
 * The metadata is expected in markdown front matter. If a skill omits `name`, the
 * parent directory name is used as a stable fallback so providers can still
 * expose the skill. Missing descriptions are normalized to an empty string.
 */
export async function readProviderSkillMarkdownDefinition(
  skillPath: string,
): Promise<{ name: string; description: string }> {
  const content = await readFile(skillPath, 'utf8');
  return readProviderSkillMarkdownDefinitionFromContent(
    content,
    path.basename(path.dirname(skillPath)),
  );
}

/**
 * Reads the `name` and `description` fields from raw skill markdown content.
 *
 * This keeps filesystem discovery and newly uploaded skill creation aligned on
 * the same front matter parsing rules. `fallbackName` is used when the markdown
 * omits a `name` field so callers still get a stable, non-empty skill id.
 */
export function readProviderSkillMarkdownDefinitionFromContent(
  content: string,
  fallbackName: string,
): { name: string; description: string } {
  const parsed = parseFrontMatter(content);
  const data = readObjectRecord(parsed.data) ?? {};

  return {
    name: readOptionalString(data.name) ?? fallbackName,
    description: readOptionalString(data.description) ?? '',
  };
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER TITLE HELPERS ------------
/**
 * Produces a compact session title suitable for UI rendering and DB storage.
 *
 * Use this when converting provider-native names into a consistent title value.
 * The helper collapses repeated whitespace, trims the result, and truncates it
 * to 120 characters so every provider writes stable and bounded metadata.
 * If the normalized input is empty, it returns the supplied fallback title.
 */
export function normalizeSessionName(rawValue: string | undefined, fallback: string): string {
  const normalized = (rawValue ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return fallback;
  }

  return normalized.slice(0, 120);
}

// ---------------------------
//----------------- PROVIDER SESSION VALUE NORMALIZATION UTILITIES ------------
/**
 * Converts provider-native timestamps into ISO strings.
 *
 * Provider CLIs commonly persist epoch timestamps as milliseconds, seconds, or
 * already-formatted date strings. Use this helper when normalizing session
 * metadata or transcript events so every provider writes the same ISO timestamp
 * shape to API responses and database rows.
 */
export function normalizeProviderTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const millis = value < 1_000_000_000_000 ? value * 1000 : value;
    return new Date(millis).toISOString();
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return normalizeProviderTimestamp(parsed);
    }

    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  return new Date().toISOString();
}

/**
 * Parses a JSON string or narrows an existing object into a plain record.
 *
 * Use this when provider databases store structured JSON inside text columns.
 * Invalid JSON, arrays, and primitive values return `null` so callers can skip
 * malformed optional metadata without hiding the rest of a session transcript.
 */
export function readJsonRecord(value: unknown): AnyRecord | null {
  if (typeof value !== 'string') {
    return readObjectRecord(value);
  }

  try {
    return readObjectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

// ---------------------------
//----------------- OPENCODE TOKEN USAGE ------------
/**
 * The size of an OpenCode conversation as one step's `tokens` say it (measured on opencode 1.19.0, the same object in
 * a `step_finish` event's `part.tokens` and in an assistant row of the `message` table): what the model read in that
 * step (input + cache read + cache write) and what it wrote (output + reasoning). The newest step is the context now;
 * OpenCode's `session` totals add every step up and overstate it — two steps of one turn read as twice the context.
 * null when the object carries no tokens. Used by the OpenCode runtime (live runs) and the token-usage service (a
 * conversation opened later).
 */
export function openCodeContextTokens(tokens: unknown): { used: number; inputTokens: number; outputTokens: number; breakdown: { input: number; output: number } } | null {
  const record = tokens && typeof tokens === 'object' ? tokens as Record<string, unknown> : null;
  if (!record) return null;
  const cache = record.cache && typeof record.cache === 'object' ? record.cache as Record<string, unknown> : {};
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
  const inputTokens = count(record.input) + count(cache.read) + count(cache.write);
  const outputTokens = count(record.output) + count(record.reasoning);
  const used = inputTokens + outputTokens;
  return used > 0 ? { used, inputTokens, outputTokens, breakdown: { input: inputTokens, output: outputTokens } } : null;
}

/**
 * The context an OpenCode conversation stands at, read from its store: the newest assistant row of the `message`
 * table that carries tokens (each step of a turn is one such row). null when the table or such a row is missing — an
 * older OpenCode database, or a conversation that has not answered yet — and the caller falls back to the session
 * totals. `database` is an open handle on opencode.db. Used by the OpenCode runtime's
 * end-of-run fallback and the token-usage service.
 */
export function readOpenCodeLastStepTokens(
  database: SqliteDatabase,
  providerSessionId: string,
): ReturnType<typeof openCodeContextTokens> {
  let rows: unknown[] = [];
  try {
    rows = database.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 30').all(providerSessionId);
  } catch {
    return null;   // no such table in this OpenCode version
  }
  for (const row of rows) {
    try {
      const data = JSON.parse(String((row as { data?: unknown }).data ?? '')) as { role?: unknown; tokens?: unknown };
      const context = data.role === 'assistant' ? openCodeContextTokens(data.tokens) : null;
      if (context) return context;
    } catch {
      // a row this reader does not understand: the next one
    }
  }
  return null;
}

// ---------------------------
//----------------- OPENCODE SIDE TURNS ------------
/**
 * The session-title prefix of the platform's own headless OpenCode turns (verification, lesson curation, agent design,
 * knowledge checks). `opencode run` always writes a session, so the side-turn client titles its sessions with this
 * prefix and the OpenCode session synchronizer leaves such sessions out of the user's chat list.
 */
export const OPENCODE_SIDE_TURN_TITLE = 'aidev-side:';

// ---------------------------
//----------------- OPENCODE RUN ERRORS ------------
const OPENCODE_USAGE_LIMIT = /usage limit|rate limit|too many requests|quota|limit (?:reached|exceeded)|exceeded (?:your|the) (?:\w+ )?limit|out of credits|no credits remaining|insufficient (?:balance|credit)/i;
const OPENCODE_AUTH_FAILURE = /invalid credential|invalid api key|unauthori[sz]ed|not authenticated|authentication (?:failed|required)|login required|token (?:expired|is invalid)/i;
let openCodeAuthFailure: { at: number; message: string } | null = null;

/**
 * Reads the `error` of an OpenCode `error` event (or a plain message) into an OpenCodeRunError. A 429 or a limit /
 * quota message is a usage limit; a 401 or a credential message is a sign-in failure; the rest is 'other' — the free
 * tier's 403 ("can only be used from within OpenCode") and "Unexpected server error" (an unknown model) among them.
 * Used by the OpenCode sessions provider (the chat's error line) and the OpenCode runtime (limit hand-off, sign-in state).
 */
export function describeOpenCodeError(error: unknown): OpenCodeRunError {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : null;
  const data = record?.data && typeof record.data === 'object' ? record.data as Record<string, unknown> : null;
  const text = typeof error === 'string' ? error
    : typeof data?.message === 'string' ? data.message
      : typeof record?.message === 'string' ? record.message
        : typeof record?.name === 'string' ? record.name
          : typeof record?._tag === 'string' ? record._tag
            : 'Unknown OpenCode error';
  const statusCode = typeof data?.statusCode === 'number' ? data.statusCode : typeof record?.statusCode === 'number' ? record.statusCode : null;
  // OpenCode's own gateway names the limit in the response body and the wait in `retry-after` (seconds) — measured in
  // the opencode 1.19.0 bundle, which reads them the same way for its "Go limit reached" message
  const body = typeof data?.responseBody === 'string' ? data.responseBody : '';
  const headers = data?.responseHeaders && typeof data.responseHeaders === 'object' ? data.responseHeaders as Record<string, unknown> : {};
  const goLimit = body.includes('GoUsageLimitError');
  const freeLimit = body.includes('FreeUsageLimitError');
  let limitType: string | null = freeLimit ? 'free' : null;
  if (goLimit) {
    let limitName: unknown = null;
    try { limitName = (JSON.parse(body) as { metadata?: { limitName?: unknown } }).metadata?.limitName; } catch { /* not JSON: the window stays unnamed */ }
    limitType = typeof limitName === 'string' && limitName.trim() ? `go:${limitName.trim().slice(0, 40)}` : 'go';
  }
  const retryAfter = Number.parseFloat(String(headers['retry-after'] ?? ''));
  const resetsAt = (goLimit || freeLimit || statusCode === 429) && Number.isFinite(retryAfter) && retryAfter > 0 ? Date.now() + Math.ceil(retryAfter * 1000) : null;
  const kind: OpenCodeRunError['kind'] = goLimit || freeLimit || statusCode === 429 || OPENCODE_USAGE_LIMIT.test(text) ? 'usage_limit'
    : statusCode === 401 || OPENCODE_AUTH_FAILURE.test(text) ? 'auth' : 'other';
  return { message: `${text.slice(0, 600)}${statusCode ? ` (HTTP ${statusCode})` : ''}`, statusCode, kind, ...(limitType ? { limitType } : {}), ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * Remembers an OpenCode run's sign-in failure, so the OpenCode auth probe reports "not signed in" and the gateway stops
 * routing to it. Called by the OpenCode runtime with every error event; other kinds are ignored. In memory only.
 */
export function noteOpenCodeRunError(error: OpenCodeRunError): void {
  if (error.kind === 'auth') openCodeAuthFailure = { at: Date.now(), message: error.message.slice(0, 300) };
}

/**
 * The recorded OpenCode sign-in failure, or null. A new sign-in clears it: `opencode auth login` rewrites auth.json,
 * so an auth store newer than the failure means the failure is old. Used by the OpenCode auth probe.
 */
export function currentOpenCodeAuthFailure(): { at: number; message: string } | null {
  if (!openCodeAuthFailure) return null;
  try {
    if (fs.statSync(path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json')).mtimeMs > openCodeAuthFailure.at) openCodeAuthFailure = null;
  } catch {
    // no auth store: signed out anyway, the failure stays until a new sign-in
  }
  return openCodeAuthFailure;
}

/** Forgets a recorded OpenCode sign-in failure: OpenCode sign-out (the next sign-in starts clean). */
export function clearOpenCodeAuthFailure(): void {
  openCodeAuthFailure = null;
}

// ---------------------------
//----------------- OPENCODE SESSION STORAGE UTILITIES ------------
/**
 * Resolves the OpenCode SQLite session database path.
 *
 * OpenCode stores session, message, part, and project metadata in one shared
 * `opencode.db` file under its XDG data directory. Provider readers and
 * synchronizers should use this path for read-only access and should never store
 * it as a deletable transcript path for an individual app session row.
 */
export function getOpenCodeDatabasePath(): string {
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

/**
 * Decodes an OpenCode text payload that was persisted as a JSON string literal.
 *
 * OpenCode can store the first user prompt (and other text parts) as `"hello"`
 * instead of `hello`. Used by both the OpenCode session reader (transcript
 * history) and the OpenCode synchronizer (session titling) so a session name or
 * message body never surfaces with surrounding quote characters. Only fully
 * quoted, valid JSON string literals are unwrapped; ordinary prose that merely
 * happens to start/end with a quote is returned untouched.
 */
export function unwrapJsonStringLiteral(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return value;
  }

  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'string' ? parsed : value;
  } catch {
    return value;
  }
}

// ---------------------------
//----------------- SAFE DIRECTORY NAME UTILITIES ------------
/**
 * Validates that a user or provider supplied identifier can safely be treated
 * as one leaf directory name under an existing root folder.
 *
 * Use this before composing paths like `<root>/<session-id>/file.db>` to block
 * path traversal and accidental nested paths. The returned string is trimmed but
 * otherwise unchanged so callers can still match the provider's on-disk naming.
 */
export function sanitizeLeafDirectoryName(inputName: string, label = 'directory name'): string {
  const normalized = inputName.trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }

  if (
    normalized.includes('..')
    || normalized.includes(path.posix.sep)
    || normalized.includes(path.win32.sep)
    || normalized !== path.basename(normalized)
  ) {
    throw new Error(`Invalid ${label} "${inputName}".`);
  }

  return normalized;
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER FILESYSTEM HELPERS ------------
/**
 * Recursively discovers files that match one extension, with optional incremental filtering.
 *
 * Provider synchronizers call this to find transcript artifacts under provider
 * home directories. Pass `lastScanAt` to include only files created after the
 * previous scan, or pass `null` to perform a full rescan. Missing directories
 * are treated as empty because not every provider exists on every machine.
 */
export async function findFilesRecursivelyCreatedAfter(
  rootDir: string,
  extension: string,
  lastScanAt: Date | null,
  fileList: string[] = []
): Promise<string[]> {
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(rootDir, entry.name);

      if (entry.isDirectory()) {
        await findFilesRecursivelyCreatedAfter(fullPath, extension, lastScanAt, fileList);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith(extension)) {
        continue;
      }

      if (!lastScanAt) {
        fileList.push(fullPath);
        continue;
      }

      const fileStat = await stat(fullPath);
      if (fileStat.birthtime > lastScanAt) {
        fileList.push(fullPath);
      }
    }
  } catch {
    // Missing provider folders are expected in first-run or partial setups.
  }

  return fileList;
}

/**
 * Reads file creation/update timestamps and maps them to DB-friendly ISO strings.
 *
 * Session indexers use this to persist `created_at` and `updated_at` metadata
 * when upserting sessions. If the file cannot be read, an empty object is
 * returned so indexing can continue for other files.
 */
export async function readFileTimestamps(
  filePath: string
): Promise<{ createdAt?: string; updatedAt?: string }> {
  try {
    const fileStat = await stat(filePath);
    return {
      createdAt: fileStat.birthtime.toISOString(),
      updatedAt: fileStat.mtime.toISOString(),
    };
  } catch {
    return {};
  }
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER JSONL PARSING HELPERS ------------
/**
 * Builds a first-seen key/value lookup map from a JSONL file.
 *
 * Use this for provider index files where session id -> display name metadata
 * is stored line-by-line. The first value for each key wins, preserving the
 * earliest known label while avoiding repeated map overwrites.
 */
export async function buildLookupMap(
  filePath: string,
  keyField: string,
  valueField: string
): Promise<Map<string, string>> {
  const lookup = new Map<string, string>();

  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const key = parsed[keyField];
      const value = parsed[valueField];

      if (typeof key === 'string' && typeof value === 'string' && !lookup.has(key)) {
        lookup.set(key, value);
      }
    }
  } catch {
    // Missing or unreadable lookup files should not block session sync.
  }

  return lookup;
}

/**
 * Reads a JSONL file and returns the first extracted payload that matches caller criteria.
 *
 * The caller supplies an `extractor` that validates provider-specific row
 * shapes. This helper centralizes line-by-line parsing and lets indexers stop
 * scanning as soon as one valid row is found.
 */
export async function extractFirstValidJsonlData<T>(
  filePath: string,
  extractor: (parsedJson: unknown) => T | null | undefined
): Promise<T | null> {
  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const parsed = JSON.parse(trimmed);
      const extracted = extractor(parsed);
      if (extracted) {
        lineReader.close();
        fileStream.close();
        return extracted;
      }
    }
  } catch {
    // Ignore malformed or missing artifacts so full scans keep progressing.
  }

  return null;
}

// ---------------------------
//----------------- CLI PROMPT ARGUMENT UTILITIES ------------
/**
 * Makes a prompt safe to pass as one CLI argument to `.cmd`-shimmed tools on
 * Windows (cursor-agent and opencode installed via npm-style shims).
 *
 * cmd.exe cannot carry newlines inside an argument: everything after the
 * first newline is silently dropped before the target CLI ever sees it, which
 * truncates multi-line prompts and any appended `<images_input>` block.
 * Collapsing newline runs to single spaces loses formatting but never loses
 * content, so runtimes should call this on win32 right before spawning.
 *
 * Used by the cursor and opencode spawn runtimes.
 */
export function flattenPromptForWindowsShell(prompt: string): string {
  if (process.platform !== 'win32' || typeof prompt !== 'string') {
    return prompt;
  }
  return prompt.replace(/\s*\r?\n\s*/g, ' ').trim();
}

// ---------------------------
//----------------- TERMINAL OUTPUT UTILITIES ------------
/**
 * Matches the escape sequences a CLI emits when it believes it is writing to a
 * terminal, in the three shapes those tools actually produce:
 * - OSC (`ESC ]` … terminated by BEL or ST), used for titles and hyperlinks.
 * - CSI (`ESC [`, or the 8-bit `\u009B` introducer that stands in for both
 *   bytes), used for SGR colors and cursor control.
 * - any other ECMA-48 escape sequence: `ESC`, optional intermediate bytes
 *   (`0x20`-`0x2F`), one final byte (`0x30`-`0x7E`), such as `ESC ( B`.
 *
 * OSC and CSI are listed first so their terminators are consumed by the
 * specific alternative rather than by the generic one.
 */
const ANSI_ESCAPE_SEQUENCE_REGEX =
  /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[ -/]*[0-~]/g;

/**
 * Removes ANSI escape sequences from text captured off a CLI's stdout or
 * stderr. Provider runtimes, session readers, and the shell WebSocket share
 * this because every one of them forwards captured process output to a web
 * client that renders plain text: left in, the escapes show up verbatim
 * (`[93m[1m!`) instead of as styling.
 *
 * The result can be empty when the input was styling only, so callers that
 * forward the text should re-check for emptiness after cleaning.
 */
export function stripAnsiSequences(value: string): string {
  return value.replace(ANSI_ESCAPE_SEQUENCE_REGEX, '');
}

const ANSI_TERMINAL_STYLES = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
} as const;

/**
 * Applies the small, consistent ANSI style vocabulary used by backend
 * terminal output. The CLI and server bootstrap share these formatters so
 * status, warning, and startup messages use one implementation. Callers
 * should pass complete display strings and write the returned value directly
 * to stdout or stderr; the reset suffix prevents styling subsequent output.
 */
export const terminalTextStyles = {
  info: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.cyan}${text}${ANSI_TERMINAL_STYLES.reset}`,
  ok: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.green}${text}${ANSI_TERMINAL_STYLES.reset}`,
  warn: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.yellow}${text}${ANSI_TERMINAL_STYLES.reset}`,
  error: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.yellow}${text}${ANSI_TERMINAL_STYLES.reset}`,
  tip: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.blue}${text}${ANSI_TERMINAL_STYLES.reset}`,
  bright: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.bright}${text}${ANSI_TERMINAL_STYLES.reset}`,
  dim: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.dim}${text}${ANSI_TERMINAL_STYLES.reset}`,
};

// ---------------------------
//----------------- RUNTIME PATH RESOLUTION UTILITIES ------------
/**
 * Resolves the directory containing an ES module from `import.meta.url`.
 * Backend entrypoints and feature composition roots use this instead of
 * recreating CommonJS `__dirname` logic.
 */
export function getModuleDirectory(importMetaUrl: string): string {
  return path.dirname(fileURLToPath(importMetaUrl));
}

/**
 * Walks upward to the nearest `server` directory in either source or compiled
 * output. Callers use this stable anchor for server-relative resources.
 */
export function findServerRoot(startDirectory: string): string {
  let currentDirectory = startDirectory;
  while (path.basename(currentDirectory) !== 'server') {
    const parentDirectory = path.dirname(currentDirectory);
    if (parentDirectory === currentDirectory) {
      throw new Error(`Could not resolve the backend server root from "${startDirectory}".`);
    }
    currentDirectory = parentDirectory;
  }
  return currentDirectory;
}

/**
 * Resolves the application root from a source or `dist-server/server` path so
 * package-level resources work identically before and after compilation.
 */
export function findApplicationRoot(startDirectory: string): string {
  const serverRoot = findServerRoot(startDirectory);
  const parentDirectory = path.dirname(serverRoot);
  return path.basename(parentDirectory) === 'dist-server'
    ? path.dirname(parentDirectory)
    : parentDirectory;
}

//----------------- USAGE LIMIT WINDOWS ------------
/**
 * Whether a usage window limits one model only (`seven_day_opus`, `seven_day_sonnet`, `seven_day_fable`,
 * …) rather than the whole account. Reaching one leaves the account able to run on its other models,
 * so it is shown in the drawers but is never a reason to hand the work to another engine. Any
 * `seven_day_<model>` kind counts, so a window the CLI adds later is treated the same way.
 */
export function isModelScopedUsageLimit(type: unknown): boolean {
  return typeof type === 'string' && /^seven_day_.+/.test(type);
}

// ---------------------------

//----------------- PROVIDER CLI COMMANDS ------------
/**
 * Runs a provider CLI subcommand that needs no input (e.g. `codex logout`, `cursor-agent logout`) and
 * reports whether it exited with 0. Never throws: a missing CLI, a non-zero exit or a run longer than
 * `timeoutMs` (the process is then killed) all resolve to false, so callers can fall back to removing the
 * credentials themselves. stdin is closed so a command that unexpectedly prompts cannot hang.
 */
export function runProviderCliCommand(command: string, args: string[], timeoutMs = 15_000): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // cross-spawn resolves Windows .cmd shims the way the providers' own CLI checks do
      child = spawn(command, args, { stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => { child.kill(); resolve(false); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}
