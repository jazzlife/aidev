import path from 'node:path';
import fs from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { LOCAL_AGENTS, localAgentCommand, localAgentPrompt, parseLocalAgentOutput, pickLocalAgent, type LocalAgent, type LocalAgentMode } from '@/modules/aidev-tools/local-agent.js';
import { appConfigDb } from '@/modules/database/index.js';
import type { AiAnalyzeModelPick } from '@/shared/types.js';

/**
 * aidev-tools: the runtime side of the Nado AI Dev platform integration.
 *
 * - Talks to the aidev gateway's internal API on behalf of this runtime's user
 *   (decisions via Laya, runs, remote targets). The runtime authenticates with a
 *   short-lived JWT signed by its own runtime key; the gateway verifies it through
 *   the runtime-manager.
 * - Provides the MCP server definition that the Claude/Codex providers inject so the
 *   AI agent can call `aidev_decide` and the `remote_*` tools.
 *
 * Outside the platform (no AIDEV_RUNTIME) every call reports "not available"
 * instead of failing the chat turn.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_TOKEN_KEY = 'aidev_tools_mcp_token';
const runtimeName = process.env.AIDEV_RUNTIME || '';
const gatewayUrl = (process.env.AIDEV_GATEWAY_URL || 'http://aidev-auth-gateway:8080').replace(/\/$/, '');
const GATEWAY_TIMEOUT_MS = Number.parseInt(process.env.AIDEV_GATEWAY_TIMEOUT_MS || '30000', 10);

type GatewayResponse = Record<string, unknown> & { error?: string };

function gatewayToken(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('Runtime key is not configured (JWT_SECRET).');
  }
  // HS256 JWT signed by hand (no typed jsonwebtoken dependency in the runtime build).
  const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ userId: 1, username: runtimeName, aud: 'aidev-gateway', iat: now, exp: now + 300 }));
  const signature = createHmac('sha256', secret).update(`${head}.${payload}`).digest('base64url');
  return `${head}.${payload}.${signature}`;
}

function getMcpToken(): string {
  const existing = appConfigDb.get(MCP_TOKEN_KEY);
  if (existing) {
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  appConfigDb.set(MCP_TOKEN_KEY, token);
  return token;
}

function getMcpCommand(): { command: string; args: string[] } {
  const script = path.join(__dirname, 'aidev-tools-mcp.js');
  if (fs.existsSync(script)) {
    return { command: process.execPath, args: [script] };
  }
  return { command: 'cloudcli', args: ['aidev-tools-mcp'] };
}

function getMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}/api/aidev-tools-mcp`;
}

export async function callGateway(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', apiPath: string, body?: unknown, timeoutMs = GATEWAY_TIMEOUT_MS): Promise<GatewayResponse> {
  if (!runtimeName) {
    throw new Error('aidev platform is not available in this runtime (AIDEV_RUNTIME unset).');
  }
  const response = await fetch(`${gatewayUrl}/internal/aidev${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${gatewayToken()}`,
      'x-aidev-runtime': runtimeName,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json().catch(() => ({})) as GatewayResponse;
  if (!response.ok) {
    throw new Error(data.error || `aidev gateway request failed (${response.status})`);
  }
  return data;
}

export type RemoteExecInput = { target?: string | number; cmd: string; cwd?: string; timeoutSec?: number; waitSec?: number; background?: boolean; env?: Record<string, string>; outputBytes?: number;
  /** text for the command's input (runner ≥ 0.9) */ stdin?: string;
  /** shell for `cmd` (runner ≥ 0.12): powershell | pwsh | cmd | bash | sh — the target's `shells` */ shell?: string };
export type RemoteTurn = { runId?: number | null; targetId?: number | null; agent?: string | null };
export type RemoteExecResult = {
  target: string; cmd: string; status: string; message?: string; remoteRunId?: number; running?: boolean; exitCode?: number | null; signal?: string | null;
  durationMs?: number | null; output?: string; approvedBy?: string; risk?: number; reasons?: string[];
};
export type TargetInfo = { id: number; name: string; online: boolean; platform: string | null; policy: string; allowed_roots?: string[];
  capabilities?: { runner?: string; features?: string[]; tools?: Record<string, string> } | null };

/** A target by id or name (case-insensitive); else the routed target; else the only online one. */
export async function resolveTarget(requested: string | number | undefined, routed: number | null): Promise<TargetInfo> {
  const list = ((await callGateway('GET', '/targets')).targets ?? []) as TargetInfo[];
  const names = list.map((t) => `${t.name}${t.online ? '' : ' (offline)'}`).join(', ') || '없음';
  if (requested !== undefined && requested !== null && String(requested).trim()) {
    const key = String(requested).trim().toLowerCase();
    const hit = list.find((t) => String(t.id) === key || t.name.toLowerCase() === key);
    if (!hit) throw new Error(`원격 대상 "${requested}"이(가) 없습니다. 등록된 대상: ${names}`);
    return hit;
  }
  if (routed) {
    const hit = list.find((t) => t.id === routed);
    if (hit) return hit;
  }
  const online = list.filter((t) => t.online);
  if (online.length === 1) return online[0];
  if (!list.length) throw new Error('등록된 원격 대상이 없습니다. 사용자에게 작업대 "원격 대상"에서 PC를 등록하고 aidev-runner를 실행하도록 안내하세요.');
  throw new Error(`대상을 지정하세요(target). 등록된 대상: ${names}`);
}

/** Debug adapters the platform can start on a target (the gateway's debug-hub DEBUG_ADAPTERS). */
export const DEBUG_ADAPTERS = ['js-debug', 'debugpy', 'codelldb', 'gdb', 'lldb-dap', 'netcoredbg', 'delve', 'jvm', 'dart', 'flutter', 'probe-rs', 'mono', 'clrdbg', 'custom'] as const;
export type DebugAdapterName = (typeof DEBUG_ADAPTERS)[number];
export type DebugStartInput = {
  target?: string | number; adapter: DebugAdapterName; request?: 'launch' | 'attach'; program?: string; module?: string; runtimeExecutable?: string; runtimeArgs?: string[];
  args?: string[]; cwd?: string; env?: Record<string, string>; stopOnEntry?: boolean; waitSec?: number;
  breakpoints?: Array<{ file: string; line: number; condition?: string }>;
  pid?: number; address?: string; debugger?: string; mainClass?: string; classPath?: string[]; chip?: string; probe?: string; device?: string;
  command?: string; commandArgs?: string[]; transport?: 'stdio' | 'tcp'; config?: Record<string, unknown>;
  mobile?: 'android' | 'ios-sim'; appId?: string; activity?: string; server?: string[]; arch?: 'x86' | 'x64';
};
type DebugSnapshot = {
  id: string; state: string; error: string | null; exitCode: number | null; program: string | null; cwd: string | null; version: string | null;
  stopped: { reason: string; description: string | null } | null;
  frames: Array<{ id: number; name: string; path: string | null; line: number; internal: boolean }>;
  locals: Array<{ name: string; value: string; type: string | null; ref: number }>; localsScope: string | null;
  breakpoints: Array<{ path: string; line: number; condition: string | null; verified: boolean | null; message: string | null }>;
  output: string;
};
type ConsoleView = { id: string; state: 'running' | 'ended'; exitCode: number | null; atPrompt: boolean; output: string; waited?: string; cmd: string };
const CONSOLE_OUTPUT_MAX = 12_000;
/** A console answer for the agent: the new output (tail-trimmed), whether it waits for input, and what to do next. */
export function consoleSummary(c: ConsoleView) {
  const out = c.output.length > CONSOLE_OUTPUT_MAX ? `…(앞 ${c.output.length - CONSOLE_OUTPUT_MAX}자 생략)\n${c.output.slice(-CONSOLE_OUTPUT_MAX)}` : c.output;
  const hint = c.state === 'ended' ? `콘솔이 끝났습니다 (exit ${c.exitCode ?? '?'}). 다시 보려면 remote_console_start.`
    : c.atPrompt ? '입력 대기(프롬프트): remote_console_send로 다음 명령을 보내세요. 끝나면 remote_console_stop.'
      : c.waited === 'timeout' || c.waited === 'quiet' ? '아직 실행 중이거나 프롬프트를 못 알아봤습니다: remote_console_read로 더 기다리거나, 멈추려면 remote_console_send interrupt=true.'
        : '실행 중: remote_console_read로 출력을 더 보세요.';
  return { session: c.id, state: c.state, exitCode: c.exitCode, waitingForInput: c.atPrompt, output: out, hint };
}

/** A delegated agent run (remote_exec result) → its parsed report and what to do next. */
function agentResult(r: RemoteExecResult, agent?: LocalAgent) {
  const { output, ...rest } = r;
  if (r.status !== 'finished' && r.status !== 'running') return { ...rest, output: output?.slice(-4000) };
  const rep = parseLocalAgentOutput(output ?? '', agent);
  const hint = r.running
    ? `아직 작업 중입니다: remote_agent_result{remoteRunId: ${r.remoteRunId}}로 기다렸다 결과를 받으세요(사용자는 원격 실행 창에서 진행을 봅니다). 멈추려면 remote_stop.`
    : rep.isError || r.exitCode !== 0 ? `로컬 agent가 실패했습니다: error·output을 보고, 로그인·권한 문제면 사용자에게 알리세요.${rep.sessionId ? ` 이어서 시키려면 remote_agent{resume: "${rep.sessionId}"}.` : ''}`
      : `끝났습니다. result를 검토하고(주장만 믿지 말고 필요하면 remote_exec로 재확인), 추가 작업은 remote_agent{resume: "${rep.sessionId ?? ''}", task: …}로 이어서 시키세요.`;
  return {
    ...rest, localAgent: rep.agent, sessionId: rep.sessionId, result: rep.result ? rep.result.slice(-8000) : null, error: rep.error, steps: rep.steps,
    turns: rep.turns, costUsd: rep.costUsd,
    output: rep.result === null && !rep.steps.length ? (output ?? '').slice(-4000) : undefined, hint,
  };
}

/** What an agent needs after each debugger step: where it is, the stack, the variables, the recent output. */
export function debugSummary(s: DebugSnapshot) {
  const frames = s.frames.filter((f) => !f.internal);
  const top = frames[0] ?? s.frames[0];
  const hint = s.state === 'paused'
    ? '멈춤: locals를 보고, remote_debug_eval로 식을 계산하거나 ref로 객체를 펼치고, remote_debug_step(next/stepIn/continue)으로 진행하세요. 끝나면 remote_debug_stop.'
    : s.state === 'running' ? '실행 중(아직 멈추지 않음): remote_debug_step action=pause 또는 중단점을 더 두고 다시 기다리세요.'
      : s.state === 'failed' ? '디버깅을 시작하지 못했습니다: error를 보고 경로(허용 폴더)·어댑터·언어 런타임을 확인하세요.'
        : '프로그램이 끝났습니다(output과 exitCode 확인). 다시 보려면 remote_debug_start.';
  return {
    session: s.id, state: s.state, error: s.error ?? undefined, exitCode: s.exitCode, adapterVersion: s.version,
    pausedAt: s.stopped && top ? { reason: s.stopped.reason, description: s.stopped.description, function: top.name, file: top.path, line: top.line } : undefined,
    stack: s.stopped ? frames.slice(0, 10).map((f) => `${f.name} (${f.path ?? '?'}:${f.line}) #frame ${f.id}`) : undefined,
    locals: s.stopped ? s.locals.slice(0, 40).map((v) => ({ name: v.name, value: v.value, type: v.type ?? undefined, ref: v.ref || undefined })) : undefined,
    breakpoints: s.breakpoints.map((b) => ({ file: b.path, line: b.line, verified: b.verified, message: b.message ?? undefined, condition: b.condition ?? undefined })),
    output: s.output.slice(-3000),
    hint,
  };
}

/**
 * Long-polls the gateway (25 s per request) until the run ends, `waitSec` passes, or the run has printed nothing for
 * `quietAfterMs`. The call that starts a run reports silence early (it may wait for input); a call that only goes on
 * waiting was asked to by an agent that knows, and coming back every 90 s made it ask again and again — 156 calls in
 * 30 days, each another model turn (2026-12-23).
 */
const QUIET_MS = 90_000;
const FOLLOW_UP_QUIET_MS = 600_000;
async function waitRemoteRun(remoteRunId: number, waitSec: number, outputBytes = 12_000, quietAfterMs = QUIET_MS) {
  const callStart = Date.now();
  const deadline = Date.now() + waitSec * 1000;
  const bytes = Math.min(Math.max(outputBytes, 1000), 60_000);
  for (;;) {
    const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    const asked = Math.min(left, 25);
    const t0 = Date.now();
    const r = await callGateway('GET', `/remote-runs/${remoteRunId}/wait?timeout=${asked}&bytes=${bytes}`, undefined, 45_000) as {
      run: { id: number; finished_at: number | null; exit_code: number | null; started_at: number; artifacts: { signal?: string | null; duration_ms?: number } | null; live: { running: boolean; signal: string | null; lastOutputAt?: number | null } | null };
      output: string;
    };
    const running = Boolean(r.run.live?.running) || !r.run.finished_at;
    // silent for a long time: tell the agent instead of waiting out waitSec (it may be waiting for input)
    const quietMs = running ? Date.now() - (r.run.live?.lastOutputAt ?? r.run.started_at) : 0;
    const quiet = running && quietMs > quietAfterMs && Date.now() - callStart > quietAfterMs;
    const done = !running || left <= 0 || Date.now() >= deadline - 250 || quiet;
    if (running && !done && Date.now() - t0 < (asked - 1) * 1000) {
      // the gateway answered early without an end (stream not in memory, e.g. right after a restart): don't spin
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    if (done) {
      return {
        status: running ? 'running' : 'finished',
        remoteRunId,
        running,
        exitCode: running ? null : r.run.exit_code,
        signal: r.run.live?.signal ?? r.run.artifacts?.signal ?? null,
        durationMs: r.run.artifacts?.duration_ms ?? (running ? Date.now() - r.run.started_at : null),
        output: r.output,
        ...(running ? { message: quiet
          ? `${Math.round(quietMs / 1000)}초 동안 출력이 없습니다 — 입력을 기다리거나 멈췄을 수 있습니다. remote_stop{remoteRunId:${remoteRunId}}으로 멈추고 비대화형 옵션(예: --yes, CI=1)으로 다시 실행하거나, 오래 걸리는 작업이면 remote_logs로 계속 확인하세요.`
          : `아직 실행 중입니다. remote_logs{remoteRunId:${remoteRunId}}로 이어서 보거나 remote_stop으로 멈추세요.` } : {}),
      };
    }
  }
}

/** Input accepted by the `aidev_decide` MCP tool (kind + Laya state, optional options). */
export type DecideToolInput = {
  kind: string;
  question?: string;
  state?: Record<string, unknown>;
  options?: Record<string, string>;
  levels?: string[];
};

/**
 * Per-turn routing payload sent by the frontend as `chat.send options.aidev`
 * (IMPLEMENTATION-PLAN §3.5). Only whitelisted, size-bounded fields survive
 * `sanitizeAidevOptions`; anything else from the client is dropped.
 */
export type AidevTurnOptions = {
  runId: number | null;
  agent: {
    name: string;
    version: number | null;
    description: string;
    prompt: string;
    tools: string[] | null;
    model: string | null;
    maxTurns: number | null;
    skills: string[] | null;
    mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> } | { url: string }> | null;
  };
  lessons: string[];
  knowledgeDigest: string | null;
  engine: 'claude' | 'codex' | 'opencode' | 'gemini' | null;
  model: string | null;
  effort: string | null;
  target: { id: number; name: string; platform: string | null; tags: string[]; capabilities: unknown } | null;
  /** F-08: the attached phone/TV/emulator on the target the router picked (adb/sdb serial), or null */
  device: { serial: string; tool: 'adb' | 'sdb' } | null;
  scope: { depth: number | null; taskKind: string | null; risk: number | null; remoteAction: string | null };
  /** What a compacted chat still knows (session-memory.service) and the chat `recall` reads, set by the chat gateway, never by the client. */
  sessionMemory?: { sessionId: string; text: string };
  /**
   * An orchestration chat's turn (docs/aidev/ORCHESTRATION-PLAN.md §5, §7.4): the roles the user named, notes on names
   * that could not be used, and whether the turn's model was named Fable (pauses instead of falling back to Opus).
   * Absent on every other turn — then nothing below changes.
   */
  delegation?: { roles: Record<string, { engine: string; model: string | null; effort: string | null }>; notes: string[]; strictModel: boolean };
};

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const TOOL_RE = /^[A-Za-z][A-Za-z0-9_:*.-]{0,80}$/;
const MODEL_RE = /^[a-z0-9][a-z0-9._\[\]-]{0,80}$/i;
const clip = (value: unknown, max: number): string | null => (typeof value === 'string' && value.trim() ? value.slice(0, max) : null);
const strings = (value: unknown, max: number, re?: RegExp): string[] | null => (Array.isArray(value)
  ? value.filter((entry): entry is string => typeof entry === 'string' && (!re || re.test(entry))).slice(0, max)
  : null);

/**
 * Validates the raw `options.aidev` object from the chat client. Returns null when the
 * payload is absent or unusable so providers simply run without routing context.
 */
export function sanitizeAidevOptions(raw: unknown): AidevTurnOptions | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const value = raw as Record<string, unknown>;
  const agent = value.agent && typeof value.agent === 'object' ? value.agent as Record<string, unknown> : null;
  const name = clip(agent?.name, 41);
  const prompt = clip(agent?.prompt, 32000);
  if (!agent || !name || !NAME_RE.test(name) || !prompt) {
    return null;
  }
  const mcpServersRaw = agent.mcpServers && typeof agent.mcpServers === 'object' ? agent.mcpServers as Record<string, unknown> : null;
  const mcpServers: AidevTurnOptions['agent']['mcpServers'] = {};
  for (const [serverName, spec] of Object.entries(mcpServersRaw ?? {}).slice(0, 5)) {
    if (!NAME_RE.test(serverName) || !spec || typeof spec !== 'object') {
      continue;
    }
    const entry = spec as Record<string, unknown>;
    if (typeof entry.url === 'string' && /^https?:\/\//.test(entry.url)) {
      mcpServers[serverName] = { url: entry.url.slice(0, 500) };
    } else if (typeof entry.command === 'string' && entry.command.trim()) {
      const env = entry.env && typeof entry.env === 'object'
        ? Object.fromEntries(Object.entries(entry.env as Record<string, unknown>).filter(([key, entryValue]) => /^[A-Z_][A-Z0-9_]{0,60}$/.test(key) && typeof entryValue === 'string').slice(0, 20)) as Record<string, string>
        : undefined;
      mcpServers[serverName] = { command: entry.command.slice(0, 300), args: strings(entry.args, 30) ?? undefined, env };
    }
  }
  const target = value.target && typeof value.target === 'object' ? value.target as Record<string, unknown> : null;
  const scope = value.scope && typeof value.scope === 'object' ? value.scope as Record<string, unknown> : {};
  const numberOrNull = (entry: unknown) => (typeof entry === 'number' && Number.isFinite(entry) ? entry : null);
  return {
    runId: numberOrNull(value.runId),
    agent: {
      name,
      version: numberOrNull(agent.version),
      description: clip(agent.description, 600) ?? '',
      prompt,
      tools: strings(agent.tools, 40, TOOL_RE),
      model: clip(agent.model, 80) && MODEL_RE.test(String(agent.model)) ? String(agent.model) : null,
      maxTurns: numberOrNull(agent.maxTurns),
      skills: strings(agent.skills, 20, NAME_RE),
      mcpServers: Object.keys(mcpServers).length ? mcpServers : null,
    },
    lessons: (strings(value.lessons, 20) ?? []).map((lesson) => lesson.slice(0, 2000)),
    knowledgeDigest: clip(value.knowledgeDigest, 32000),
    engine: value.engine === 'claude' || value.engine === 'codex' || value.engine === 'opencode' || value.engine === 'gemini' ? value.engine : null,
    model: clip(value.model, 80) && MODEL_RE.test(String(value.model)) ? String(value.model) : null,
    effort: clip(value.effort, 20),
    target: target && typeof target.id === 'number' && typeof target.name === 'string'
      ? { id: target.id, name: target.name.slice(0, 41), platform: clip(target.platform, 20), tags: strings(target.tags, 20) ?? [], capabilities: target.capabilities ?? null }
      : null,
    device: (() => {
      const device = value.device && typeof value.device === 'object' ? value.device as Record<string, unknown> : null;
      const serial = clip(device?.serial, 80);
      return serial && /^[A-Za-z0-9._:-]+$/.test(serial) && (device?.tool === 'adb' || device?.tool === 'sdb') ? { serial, tool: device.tool } : null;
    })(),
    scope: { depth: numberOrNull(scope.depth), taskKind: clip(scope.taskKind, 40), risk: numberOrNull(scope.risk), remoteAction: clip(scope.remoteAction, 20) },
    ...sanitizeSessionMemory(value.sessionMemory),
    ...(value.delegation === true ? { delegation: sanitizeDelegation(value) } : {}),
  };
}

/** The orchestration part of the payload (`delegation: true` with `roles`, `roleNotes`, `strictModel`). */
function sanitizeSessionMemory(raw: unknown): Pick<AidevTurnOptions, 'sessionMemory'> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const sessionId = clip(value.sessionId, 100);
  const text = clip(value.text, 20000);
  return sessionId && text ? { sessionMemory: { sessionId, text } } : {};
}

function sanitizeDelegation(value: Record<string, unknown>): NonNullable<AidevTurnOptions['delegation']> {
  const roles: NonNullable<AidevTurnOptions['delegation']>['roles'] = {};
  const raw = value.roles && typeof value.roles === 'object' ? value.roles as Record<string, unknown> : {};
  for (const [role, spec] of Object.entries(raw).slice(0, 12)) {
    const entry = spec && typeof spec === 'object' ? spec as Record<string, unknown> : null;
    const engine = clip(entry?.engine, 20);
    if (role.trim() && engine) roles[role.trim().slice(0, 40)] = { engine, model: clip(entry?.model, 80), effort: clip(entry?.effort, 20) };
  }
  return { roles, notes: (strings(value.roleNotes, 10) ?? []).map((note) => note.slice(0, 300)), strictModel: value.strictModel === true };
}

/**
 * Builds the engine-neutral specialist instructions appended to the engine's own system
 * prompt (Claude: preset append; Codex: developer_instructions). Same text for both engines
 * so lessons/knowledge behave identically.
 */
export function composeAgentInstructions(aidev: AidevTurnOptions): string {
  return agentInstructionParts(aidev).join('\n\n');
}

/** The same text part by part, each starting with its heading: the Codex runtime tells a resumed thread only what changed. */
export function agentInstructionParts(aidev: AidevTurnOptions): string[] {
  const parts: string[] = [];
  parts.push(`# 전문 agent: ${aidev.agent.name}${aidev.agent.version ? ` (v${aidev.agent.version})` : ''}\n\n${aidev.agent.prompt.trim()}`);
  if (aidev.lessons.length) {
    parts.push(`## 이전 실행에서 얻은 교훈 (반드시 지킬 것; [시험 적용]은 이번 결과로 검증 중인 규칙)\n${aidev.lessons.map((lesson) => `- ${lesson}`).join('\n')}`);
  }
  if (aidev.knowledgeDigest) {
    parts.push(`## 검증된 최신 지식\n${aidev.knowledgeDigest.trim()}`);
  }
  if (aidev.target) {
    const capabilities = aidev.target.capabilities ? JSON.stringify(aidev.target.capabilities).slice(0, 1500) : 'unknown';
    parts.push(`## 원격 실행 대상\n이 작업의 실행·테스트·디버깅은 사용자의 원격 PC \`${aidev.target.name}\` (${aidev.target.platform ?? 'unknown'}; tags ${aidev.target.tags.join(', ') || 'none'})에서 remote_* 도구로 수행한다.${aidev.scope.remoteAction && aidev.scope.remoteAction !== 'none' ? ` 요청된 원격 작업: ${aidev.scope.remoteAction}.` : ''}${aidev.device ? `\n대상 기기: ${aidev.device.tool} serial \`${aidev.device.serial}\` — 기기 명령은 \`${aidev.device.tool} -s ${aidev.device.serial} …\`로 이 기기를 지정한다(연결된 기기가 여럿).` : ''}\n대상 capabilities: ${capabilities}`);
  }
  // 2026-12-01: a VideoProj chat about an AI drama manual read the folder another chat had made in the same project
  // (LCT_haeun_elevator) and built its answer on that chat's work — the user's conversations are separate tasks.
  parts.push('## 대화 경계\n명령을 수행하는 데 필요한 프로젝트의 코드·설정·문서는 누가 만들었든 읽고 고친다. 다만 이 명령과 주제가 다른 별개 작업의 결과물(다른 작품·산출물 폴더 등)은 사용자가 이 대화에서 가리키지 않았다면 이 답의 근거·예시·수치로 쓰거나 고치지 않는다. 쓸 만해 보이면 무엇을 왜 쓰려는지 먼저 사용자에게 묻는다.');
  // 2026-12-02, PhotoSols: "이거 진행이 안된거야?" about an interrupted command was taken as a go — the worker said
  // "지금부터 진행합니다" and started on the user's PC, and the user had to stop it.
  parts.push('## 질문에는 답 먼저\n사용자의 말이 질문(상태·이유·가능 여부를 묻는 말, 예: "이거 진행 안 된 거야?")이면 확인해서 답만 하고 턴을 끝낸다. 앞서 멈춘 작업이 있어도 그 질문을 진행 지시로 받아 시작·재개하지 않는다 — 다시 할지는 사용자에게 묻는다. 답에 필요한 조회만 하고, 파일 변경·설치·원격 실행 같은 작업은 사용자가 시킬 때 한다.');
  parts.push('## 판단 도구\n여러 후보(수정안·파일·접근법·위험도) 중 골라야 하면 추측 대신 `aidev_decide` 도구(kind agent.pick / agent.score / agent.yesno)로 판정한다.');
  parts.push('## 사용자 PC에서 실행\n사용자가 자기 PC·Mac·원격 머신에서 실행·빌드·테스트·확인을 요청하면 이 작업공간의 셸이 아니라 `remote_targets`로 대상을 확인하고 `remote_exec`로 실행한다(허용 폴더 안에서, 결과의 종료 코드·출력을 근거로 판단). 이 작업공간의 프로젝트를 대상에서 돌려야 하면 먼저 `remote_sync`로 복사하고(돌려준 `dest`를 cwd로), 여기서 파일을 고친 뒤에는 다시 `remote_sync` 후 실행한다. 의존성은 복사되지 않으므로 대상에서 설치(npm ci 등)한다. 테스트가 실패하면 원인을 고치고 다시 실행해 통과를 확인한다. 개발 서버처럼 계속 도는 명령은 `background:true` 후 `remote_logs`로 확인하고, 끝나면 `remote_stop`. 웹 앱을 사용자에게 보여줘야 하면 `remote_preview{port}`를 먼저 호출해 `base`를 받고, 개발 서버를 그 base로 실행(Vite: `npm run dev -- --base <base> --port <port>`)한 뒤 `remote_preview`를 다시 호출하면 작업대 미리보기 패널에 열린다(HMR 포함). 돌려준 url을 사용자에게 알려준다. 실행 중 오류·잘못된 값의 원인을 찾을 때는 로그로 추측하기보다 `remote_debug_start`(언어·런타임에 맞는 어댑터: Node js-debug, Python debugpy, C/C++/Rust codelldb·gdb, Apple lldb-dap, .NET netcoredbg·.NET Framework clrdbg, Mono/Unity mono, Go delve, Java/Kotlin jvm, Dart/Flutter, MCU probe-rs·gdb+OpenOCD, attach(pid·주소)로 실행 중인 것·Android JDWP 포함 — 디버그 빌드 먼저)로 의심 줄에 중단점을 두고 멈춘 곳의 locals·`remote_debug_eval`로 값을 확인하며 `remote_debug_step`으로 진행하고, 끝나면 `remote_debug_stop`(사용자도 같은 세션을 디버그 창에서 본다). 맞는 어댑터가 없거나 디버거 고유 명령이 필요하면 `remote_console_start`로 그 PC의 CLI 디버거(gdb·lldb·cdb+SOS·jdb·pdb·dlv·adb shell·openocd 등)를 열어 `remote_console_send`로 한 줄씩 조작하고 `remote_console_stop`으로 끝낸다. 그 PC의 IDE·SDK·시뮬레이터/기기·GUI 디버거가 꼭 필요하거나 그 PC에서 긴 조사(빌드→실행→디버그→수정→재실행)가 필요하면 `remote_agent`로 그 PC에 설치된 agent CLI(Claude Code·Codex·Gemini)에 작업을 맡기고, 돌려준 보고는 직접 재확인한다(`resume`으로 이어서 지시). 웹 페이지(대시보드·웹 앱)를 그 PC의 브라우저로 열어 확인·조작할 때는 브라우저 창을 마우스로 누르지 말고 그 PC의 AI 브라우저 CLI `ego-browser`(ego lite)를 쓴다: 대상 tools에 `ego-browser`가 있거나 `remote_exec`로 `ego-browser --version`이 되면, 먼저 `remote_exec`로 `ego-browser skill`을 실행해 출력된 사용법(끝 줄 `[ego-browser:skill] end of guide`까지 — 잘렸으면 파일로 저장해 나눠 읽는다)을 따르고, 그 명령으로 페이지 열기·클릭·입력·읽기·스크린샷을 한다. `ego-browser`가 없으면 그 PC의 Chrome·Edge·Brave 같은 크로미움 브라우저를 명령으로 제어한다: 사용자가 쓰는 창·프로필은 건드리지 않고 별도 프로필로 띄워(`--user-data-dir=<임시 폴더> --remote-debugging-port=<빈 포트>`, Chrome 136부터 기본 프로필은 디버깅 포트가 막힌다) CDP로 다루거나, 그 PC에서 Playwright(`npx playwright` — 브라우저는 `channel:"chrome"`·`"msedge"`로 설치된 것을 쓴다)로 스크립트를 돌려 열기·클릭·입력·읽기·스크린샷(`remote_pull`로 가져와 본다)을 하고, 끝나면 띄운 브라우저를 닫는다. 둘 다 안 될 때만 브라우저 창을 `remote_screenshot`·`remote_input`으로 다룬다. 데스크탑 앱·에뮬레이터 창처럼 화면을 직접 봐야 확인할 수 있는 것은 `remote_windows`로 창을 찾고 `remote_screenshot{window|query}`로 그 창을 보고 판단하고, 눌러 보거나 입력해야 하면 `remote_input{window, actions}`(스크린샷 픽셀 좌표 + imageWidth/imageHeight)로 클릭·입력한 뒤 다시 `remote_screenshot`으로 결과를 확인한다(그 PC에서 화면 캡처·원격 제어를 허용한 경우). 그 PC에 연결된 휴대폰·TV·시뮬레이터(adb·sdb·iOS 시뮬레이터)의 화면은 `remote_devices`로 기기를 확인하고 `remote_device_shot{serial}`로 본다. 기기 조작은 그 PC에서 `remote_exec`로 adb를 쓴다(SDK 폴더의 adb도 PATH에 있음, 여러 대면 `-s <serial>`): 설치 `adb install -r`, 실행 `adb shell am start -n …`, 로그 `adb logcat -d -t 500`, 입력 `adb shell input tap|swipe|text`, 기기의 파일은 `adb pull` 후 `remote_pull`. Windows PC는 `remote_exec{shell:"powershell"}`로 WinRM처럼 관리·감시한다(서비스·프로세스·이벤트 로그·CIM·레지스트리·성능 카운터, 명령은 .ps1처럼 그대로 씀); 대상의 `admin.elevated`가 true면 관리자 권한으로 실행되고, Linux·macOS는 `admin.sudo`가 "nopasswd"일 때만 sudo가 입력 없이 된다. 큰 로그·빌드 결과·덤프 같은 파일은 출력으로 찍지 말고 `remote_pull{path}`로 이 작업공간에 가져와 분석한다. 사용자에게 보여 줘야 할 것은 NadoVibe 앱을 직접 조작한다: PC에서 프로그램을 띄웠으면 `nadovibe_show{view:"screen", window:"full" 또는 창 id, note:"확인할 점"}`으로 사용자의 화면에 원격 화면(제어 포함)을 열고, 미리보기·디버거·PC 연결·설정·프로젝트도 `nadovibe_show`로 연다(viewers 0이면 사용자가 앱을 보고 있지 않다). 화면·제어가 꺼져 있거나 정책·기본 PC·추론 강도 상한·라우팅 모드를 바꿔야 하면 `nadovibe_settings`로 바로 바꾸고(get으로 현재 값 확인), 무엇을 바꿨는지 대화에 알린다. 파일 삭제·sudo·설치·강제 push 같은 명령은 사용자 승인이 필요하므로 꼭 필요할 때만 쓰고, 거부되면 같은 명령을 반복하지 않는다.');
  if (aidev.delegation) parts.push(conductorInstructions(aidev.delegation));
  if (aidev.sessionMemory) parts.push(aidev.sessionMemory.text);
  return parts;
}

const ENGINE_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode' };

/** An orchestration chat's conductor: the roles the user named and how to hand work out (ORCHESTRATION-PLAN §5). */
function conductorInstructions(delegation: NonNullable<AidevTurnOptions['delegation']>): string {
  const roles = Object.entries(delegation.roles).map(([role, spec]) => `- ${role}: ${ENGINE_LABELS[spec.engine] ?? spec.engine}${spec.model ? ` ${spec.model}` : ''}${spec.effort ? ` (강도 ${spec.effort})` : ''}`);
  // one job the user gave several models (the gateway keys them `계획(opus)`, `계획(astra)` …): every one of them takes part
  const bases = Object.keys(delegation.roles).map((role) => role.replace(/\(.*\)$/, ''));
  const joint = bases.some((base, index) => base !== Object.keys(delegation.roles)[index] && bases.indexOf(base) !== index);
  return [
    '## 오케스트레이션 — 너는 지휘자다',
    '이 채팅은 오케스트레이션 세션이다. 너는 직접 작업하지 않고 지휘에만 집중한다: 결정하고, 정확한 명령으로 `delegate_task`에 맡기고, 돌아온 보고로 다음을 결정한다. 사용자가 만족할 결과가 나올 때까지 부족한 점을 짚어 다시 맡긴다. 네가 직접 일하면 그동안 지휘가 멈추고(병목), 일하며 쌓인 맥락이 판단을 흐린다.',
    roles.length ? `사용자가 정한 역할별 모델(맡길 때 role에 이 이름을 그대로 쓴다):\n${roles.join('\n')}` : '사용자가 정한 역할별 모델: 없음.',
    '역할표에 있는 역할의 일은 반드시 그 역할로 맡긴다 — 그 역할의 모델이 너와 같아도 직접 하지 않는다. 역할표에 없는 일도 직접 하지 말고 role 없이 맡긴다 — 너와 같은 엔진에서 난이도(depth 0~4)에 맞는 모델이 정해진다.',
    joint ? '이름이 같고 괄호에 모델이 붙은 역할(예: 계획(opus)·계획(astra)·계획(neon))은 사용자가 그 일을 여러 모델에게 함께 맡긴 것이다: 그 일(상의·계획)에는 모두 참여시킨다. 먼저 각자 안을 내게 하고, 서로의 안에 대한 의견이 필요하면 다른 쪽 안의 결론을 명령에 담아 다시 맡긴 뒤, 그 결과로 네가 결정한다. 결정한 뒤의 실행(구현·작성·수정·검증)은 작업마다 하나에게만 맡긴다 — 같은 작업을 모델 수만큼 겹쳐 맡기지 않는다. 그 일의 역할이 역할표에 따로 있으면 그 역할로, 없으면 괄호 역할 가운데 그 작업을 더 잘할 모델 하나를 골라 그 role로 맡긴다.' : null,
    delegation.notes.length ? `역할 지정 메모(사용자에게 알릴 것):\n${delegation.notes.map((note) => `- ${note}`).join('\n')}` : null,
    '규칙:',
    '- task는 정확한 명령으로 쓴다: 목표, 대상 파일·경로, 할 일(구체적으로, 순서가 있으면 순서대로), 하지 말 것, 완료 기준(무엇으로 확인하는지), 보고할 내용. 그 역할이 이 일을 하는 데 필요한 것만 쓴다 — 하위 에이전트는 이 대화를 보지 못하지만, 대화 경과·사용자와 주고받은 내용·다른 역할의 작업과 보고 원문·로그·너의 추론은 넣지 않는다. 이 일에 꼭 필요한 결론만 짧게 적는다. 명령을 쓰기에 아는 것이 모자라면 짐작으로 쓰지 말고 조사부터 "read"로 맡긴다.',
    '- mode "read"(기본)는 읽기·분석만, "edit"는 프로젝트 안 수정·명령 실행(사용자의 권한 모드가 수정을 자동 허용할 때만). 문서·검토 결과처럼 파일을 쓰게 하는 일은 "edit"로 맡긴다(읽기 모드에선 쓰기가 거절된다). 수정은 한 번에 하나씩 맡긴다.',
    '- 다른 엔진·모델의 CLI(agy·codex·claude·opencode 등)를 Bash로 직접 실행하지 않는다 — 다른 엔진·모델이 필요하면 `delegate_task`로 맡긴다. 작업 폴더 밖에 새 폴더를 만들지 않는다(작업용 파일은 프로젝트 안에 둔다).',
    '- 읽기 작업 여러 개는 waitSec:0으로 먼저 맡기고 `delegate_result{taskId}`로 모아 받을 수 있다. status "running"이면 `delegate_result`로 이어서 기다린다. 결과를 받기 전에 턴을 끝내면 진행 중인 하위 작업은 중단된다.',
    '- 네가 직접 하는 일은 결정·명령·사용자와의 소통뿐이다. 코드·문서를 읽어 파악하는 일, 구현·작성·디자인, 명령 실행, 결과 검증도 모두 맡긴다. 직접 보는 것은 결정에 필요한 짧은 확인(보고가 가리킨 파일·줄)까지다.',
    '- 보고를 그대로 믿지 않는다: 수정이 끝나면 그 일을 하지 않은 하위 에이전트에게 검증을 맡긴다(바뀐 파일과 완료 기준을 준다; 테스트·빌드 같은 실행이 필요하면 "edit"로 맡기되 파일은 고치지 말라고 명령에 적는다; 관련된 수정은 묶어 한 번에 검증한다). 검증 보고로 다음을 결정한다: 못 미치면 무엇이 부족한지 구체적으로 적어 다시 맡기고, 만족할 때까지 반복한다. 끝나면 결과와 그 근거(검증 보고)를 사용자에게 보고한다.',
    '- 보고의 "지휘자에게 요청"은 하나씩 결정한다: 필요하면 맞는 역할에게 정확한 명령으로 맡기고, 필요 없으면 하지 않는 이유를 사용자 보고에 남긴다. 하위 에이전트가 할 수 없는 일(사용자 승인이 필요한 삭제·git push·배포·설치)은 사용자에게 묻고, 승인받은 그 명령만 네가 실행한다.',
    '- 맡길 때마다 새 하위 대화로 시작한다 — 하위 에이전트는 이전에 맡긴 일을 기억하지 않는다. 앞선 결과의 수정을 맡길 때도 고칠 내용과 대상 파일을 task에 적는다. 하위 대화는 이 채팅의 하위 세션으로 저장돼 사용자가 볼 수 있다.',
    '- status "paused"(사용량 한도로 일시정지)를 받으면 받은 결과까지 정리하고, 어느 역할이 왜 멈췄는지 사용자에게 알린 뒤 턴을 마친다. 한도가 풀리면 플랫폼이 이 채팅을 자동으로 재개한다. 다른 엔진·모델로 대신 맡기거나 그 일을 직접 대신하지 않는다.',
    '- "unavailable"(로그인 풀림·스위치 꺼짐)·"refused"·"failed"면 그 이유를 사용자에게 알리고, 할 수 있는 나머지를 진행한다.',
    '- "[재개]"로 시작하는 메시지는 한도가 풀렸거나 배포로 끊긴 뒤 플랫폼이 보낸 것이다: 멈췄던 작업을 이어 간다.',
  ].filter((line): line is string => line !== null).join('\n');
}

/**
 * How long OpenCode waits for one call of the platform's tools (ms). Its default is 60 s ("MCP error -32001: Request
 * timed out"); remote_exec may wait for the user's approval and a long build — the same 45 min as Codex's tool_timeout_sec.
 */
const OPENCODE_PLATFORM_MCP_TIMEOUT_MS = 2_700_000;

/**
 * The aidev side of an OpenCode run (PROVIDER-ENGINE-PLAN §2.7; measured on opencode 1.19.0, §2.8): the config the run
 * gets through the OPENCODE_CONFIG_CONTENT environment variable (merged over the user's own opencode.json for this run
 * only) and the agent to select with `--agent`. What Claude gets as `systemPrompt.append` + `mcpServers` and Codex as
 * `developer_instructions` + `mcp_servers`:
 *   - the platform's aidev-tools MCP server, whenever this runtime is part of the platform (even without a routed
 *     agent) — OpenCode exposes its tools as `aidev-tools_<tool>` and calls them without an approval;
 *   - with a routed agent: its own MCP servers, and an agent `aidev-<name>` whose prompt is the composed instructions
 *     (OpenCode adds it to its own system prompt; the built-in tools stay) with `steps` from the agent's maxTurns.
 * In plan mode the run keeps OpenCode's read-only `plan` agent, so the routed agent's prompt is not applied there (its
 * MCP servers are): whether a custom agent can be made read-only is not verified yet. The agent's tool list is not
 * applied either (same reason) — it runs with OpenCode's tools. Used by the OpenCode runtime provider.
 */
export function buildOpenCodeAidevConfig(rawAidev: unknown, opts: { planMode?: boolean } = {}): { config: Record<string, unknown> | null; agent: string | null } {
  const aidev = sanitizeAidevOptions(rawAidev);
  const mcp: Record<string, Record<string, unknown>> = {};
  const platformMcp = aidevToolsService.getMcpServerConfig(aidev ? { runId: aidev.runId, targetId: aidev.target?.id ?? null, agent: aidev.agent.name, delegation: Boolean(aidev.delegation) } : undefined);
  if (platformMcp) {
    mcp['aidev-tools'] = { type: 'local', command: [platformMcp.command, ...platformMcp.args], environment: { ...platformMcp.env, AIDEV_ENGINE: 'opencode' }, enabled: true, timeout: OPENCODE_PLATFORM_MCP_TIMEOUT_MS };
  }
  let agent: string | null = null;
  const agents: Record<string, Record<string, unknown>> = {};
  if (aidev) {
    for (const [name, spec] of Object.entries(aidev.agent.mcpServers ?? {})) {
      mcp[name] = 'url' in spec ? { type: 'remote', url: spec.url, enabled: true } : { type: 'local', command: [spec.command, ...(spec.args ?? [])], ...(spec.env ? { environment: spec.env } : {}), enabled: true };
    }
    if (!opts.planMode) {
      agent = `aidev-${aidev.agent.name}`;
      agents[agent] = { mode: 'primary', description: aidev.agent.description || `Specialist agent ${aidev.agent.name}`, prompt: composeAgentInstructions(aidev), ...(aidev.agent.maxTurns ? { steps: aidev.agent.maxTurns } : {}) };
    }
  }
  const config = { ...(Object.keys(mcp).length ? { mcp } : {}), ...(Object.keys(agents).length ? { agent: agents } : {}) };
  return { config: Object.keys(config).length ? config : null, agent };
}

export const aidevToolsService = {
  /** Whether this runtime runs inside the aidev platform (gateway reachable in principle). */
  isPlatformRuntime(): boolean {
    return Boolean(runtimeName);
  },

  // getMcpToken: used by aidev-tools-mcp.routes.ts to authenticate the stdio MCP process.
  getMcpToken,

  /**
   * MCP server definition injected by the providers (`sdkOptions.mcpServers['aidev-tools']`
   * for Claude, `mcp_servers.aidev-tools` config for Codex). Null outside the platform.
   */
  getMcpServerConfig(turn?: { runId?: number | null; targetId?: number | null; agent?: string | null; delegation?: boolean; memorySessionId?: string }): { command: string; args: string[]; env: Record<string, string> } | null {
    if (!runtimeName) {
      return null;
    }
    const { command, args } = getMcpCommand();
    const env: Record<string, string> = {
      CLOUDCLI_AIDEV_TOOLS_API_URL: getMcpApiUrl(),
      CLOUDCLI_AIDEV_TOOLS_MCP_TOKEN: getMcpToken(),
    };
    // per-turn context: remote runs are tied to the chat run (outcome) and default to the routed target
    if (turn?.runId) env.AIDEV_RUN_ID = String(turn.runId);
    if (turn?.targetId) env.AIDEV_TARGET_ID = String(turn.targetId);
    if (turn?.agent) env.AIDEV_AGENT = turn.agent;
    // an orchestration chat's turn: the MCP process lists delegate_task / delegate_result (ORCHESTRATION-PLAN §5)
    if (turn?.delegation && turn.runId) env.AIDEV_DELEGATE = '1';
    // a compacted chat: the MCP process lists recall, which reads this chat's earlier turns
    if (turn?.memorySessionId) env.AIDEV_MEMORY_SESSION = turn.memorySessionId;
    return { command, args, env };
  },

  /**
   * The model an AI analysis (contract v1, ai-analyze module) runs on, picked by the gateway from this account's own
   * settings: Claude allowed and signed in, no usage-limit hold, then the provider policy / tier table with the model
   * floor and effort ceiling. Analyses run on Claude only: they read PDFs, which only the Claude turn takes as content.
   * Outside the platform (local runs) there are no account settings: Sonnet, the CLI's default effort.
   */
  async pickAnalysisModel(effortHint: string | null): Promise<AiAnalyzeModelPick> {
    if (!runtimeName) return { ok: true, model: 'sonnet', effort: null };
    let pick: GatewayResponse;
    try {
      pick = await callGateway('POST', '/analyze/pick', { effort: effortHint }, 15_000);
    } catch (error) {
      return { ok: false, failure: { status: 502, code: 'upstream_error', message: `NadoVibe 계정 설정을 읽지 못했다 (${error instanceof Error ? error.message : String(error)}). 잠시 후 같은 requestId 로 다시 보내라` } };
    }
    if (pick.allowed !== true) {
      return { ok: false, failure: { status: 403, code: 'forbidden', message: 'AI 분석은 Claude 로 돈다. 이 NadoVibe 계정의 설정에서 Claude 사용이 꺼져 있다 — 관리자에게 Claude 사용을 켜 달라고 하라' } };
    }
    if (pick.authenticated !== true) {
      return { ok: false, failure: { status: 502, code: 'upstream_error', message: '이 NadoVibe 계정의 Claude 로그인이 없거나 만료됐다. NadoVibe 설정에서 Claude 에 다시 로그인하라' } };
    }
    const limitedUntil = Number(pick.limited_until);
    if (Number.isFinite(limitedUntil) && limitedUntil > Date.now()) {
      return { ok: false, failure: { status: 429, code: 'rate_limited', retryAfterSec: Math.ceil((limitedUntil - Date.now()) / 1000),
        message: `이 NadoVibe 계정의 Claude 구독 사용량 한도에 걸려 있다 — ${new Date(limitedUntil).toISOString()} 에 풀린다. 그때 같은 requestId 로 다시 보내라` } };
    }
    if (typeof pick.model !== 'string' || !pick.model) {
      return { ok: false, failure: { status: 502, code: 'upstream_error', message: '이 NadoVibe 계정의 설정에서 Claude 모델을 고르지 못했다. 설정의 모델 범위를 확인하라' } };
    }
    return { ok: true, model: pick.model, effort: typeof pick.effort === 'string' ? pick.effort : null };
  },

  /** Laya decision through the gateway registry (`/api/aidev/decide/:kind`). */
  async decide(input: DecideToolInput) {
    const kind = input.kind.trim();
    const state: Record<string, unknown> = { ...(input.state ?? {}) };
    if (input.question) {
      state.question = input.question;
    }
    if (input.levels) {
      state.levels = input.levels;
    }
    return callGateway('POST', `/decide/${encodeURIComponent(kind)}`, { state, options: input.options });
  },

  /** Registered remote targets of this runtime's user. */
  async listTargets() {
    const data = await callGateway('GET', '/targets');
    const targets = (data.targets ?? []) as Array<Record<string, unknown> & { capabilities?: Record<string, unknown> | null }>;
    // what an agent needs to pick a machine and a folder — not pairing state or raw capability dumps
    return {
      targets: targets.map((t) => ({
        id: t.id, name: t.name, description: t.description, online: t.online, platform: t.platform, arch: t.arch, policy: t.policy,
        allowed_roots: t.allowed_roots, shell: t.capabilities?.shell ?? null, hostname: t.capabilities?.hostname ?? null,
        tools: t.capabilities?.tools ?? {}, devices: t.capabilities?.devices ?? null, runner: t.capabilities?.runner ?? null,
        // remote_exec `shell` values this machine takes, and whether commands run as administrator / sudo works unattended
        shells: t.capabilities?.shells ?? null, admin: t.capabilities?.admin ?? null,
      })),
      policy_meaning: { ask: 'read/build/test commands run; anything else waits for the user', auto: 'runs unless risky; destructive commands still ask', deny: 'no remote execution' },
    };
  },

  /**
   * remote_exec (F-05): run a shell command on one of the user's machines through the gateway gate.
   * Safe commands start at once; risky ones wait for the user's approval (≤10 min, long-polled);
   * then the call waits for the result up to `waitSec` (default 300 s). `background` returns after
   * a few seconds with the first output — for dev servers and watchers (read on with remote_logs).
   */
  async remoteExec(input: RemoteExecInput, turn: RemoteTurn = {}): Promise<RemoteExecResult> {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const started = await callGateway('POST', `/targets/${target.id}/exec`, {
      cmd: input.cmd, cwd: input.cwd, timeoutSec: input.timeoutSec, env: input.env, stdin: input.stdin, shell: input.shell, runId: turn.runId ?? undefined, agent: turn.agent ?? undefined,
    }) as GatewayResponse & { status?: string; stream?: { remoteRunId: number }; approval?: { id: string; risk: number; reasons: string[] }; reason?: string; error?: string };
    const base = { target: target.name, cmd: input.cmd };
    if (started.status === 'offline') return { ...base, status: 'offline', message: String(started.error ?? 'target offline') };
    if (started.status === 'error') {
      const roots = Array.isArray((started as { allowed_roots?: unknown }).allowed_roots) ? ((started as { allowed_roots: string[] }).allowed_roots).join(', ') : '';
      return { ...base, status: 'error', message: `${String(started.error ?? 'could not start')}${roots && !String(started.error ?? '').includes('허용 폴더') ? ` — 허용 폴더: ${roots}` : ''}. cwd는 허용 폴더 안의 절대 경로로 지정하세요(없는 폴더는 먼저 만들어야 합니다).` };
    }
    if (started.status === 'denied') return { ...base, status: 'denied', message: String(started.reason ?? 'denied by policy') };
    let remoteRunId = started.stream?.remoteRunId ?? null;
    let approvedBy: string = 'auto';
    if (started.status === 'pending' && started.approval) {
      const approvalId = started.approval.id;
      const deadline = Date.now() + 11 * 60_000;
      let decision: { status: string; remoteRunId: number | null; error: string | null } | null = null;
      while (Date.now() < deadline) {
        const r = await callGateway('GET', `/approvals/${approvalId}/wait?timeout=25`, undefined, 40_000) as { approval?: { status: string; remoteRunId: number | null; error: string | null } };
        if (r.approval && r.approval.status !== 'pending') { decision = r.approval; break; }
      }
      if (!decision || decision.status === 'expired') return { ...base, status: 'expired', message: '사용자가 10분 안에 승인하지 않았습니다. 명령을 실행하지 않았습니다.', risk: started.approval.risk, reasons: started.approval.reasons };
      if (decision.status === 'denied') return { ...base, status: 'denied', message: '사용자가 이 명령을 거부했습니다. 같은 명령을 다시 시도하지 말고, 필요하면 이유를 설명하고 다른 방법을 제안하세요.', risk: started.approval.risk, reasons: started.approval.reasons };
      if (decision.error || !decision.remoteRunId) return { ...base, status: 'error', message: decision.error ?? 'approved but could not start' };
      remoteRunId = decision.remoteRunId; approvedBy = 'user';
    }
    if (!remoteRunId) return { ...base, status: 'error', message: String(started.error ?? 'could not start') };
    const waitSec = input.background ? 5 : Math.min(Math.max(input.waitSec ?? 300, 1), 1800);
    const result = await waitRemoteRun(remoteRunId, waitSec, input.outputBytes);
    return { ...base, ...result, approvedBy };
  },

  /** remote_logs: current state and the last output of a remote run (optionally waiting for it to end). */
  async remoteLogs(remoteRunId: number, waitSec = 0, outputBytes?: number) {
    return waitRemoteRun(remoteRunId, Math.min(Math.max(waitSec, 0), 1800), outputBytes, FOLLOW_UP_QUIET_MS);
  },

  /**
   * remote_preview (F-06): show a dev server running on the target in the user's workbench. Returns the
   * preview URL and `base` (the path prefix the server should be started with so module/HMR paths work).
   */
  async remotePreview(input: { target?: string | number; port: number; label?: string }, turn: { targetId?: number | null } = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const r = await callGateway('POST', `/targets/${target.id}/preview`, { port: input.port, label: input.label }) as { preview: Record<string, unknown>; hint: string };
    return { target: target.name, ...r.preview, hint: r.hint };
  },

  /** remote_windows (F-07c): the program windows on a target (runner ≥ 0.7; older runners list displays). */
  async remoteWindows(input: { target?: string | number }, turn: { targetId?: number | null } = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const r = await callGateway('GET', `/targets/${target.id}/windows`) as { windows?: Array<Record<string, unknown>> | null; displays?: unknown };
    const windows = (r.windows ?? []).map((w) => ({ id: w.id, app: w.app, title: w.title, width: w.width, height: w.height, focused: w.focused }));
    return r.windows ? { target: target.name, windows } : { target: target.name, displays: r.displays, hint: '이 러너는 창 단위 캡처를 지원하지 않습니다 (aidev-runner 0.7.0 이상)' };
  },

  /** remote_screenshot (F-07/F-07c): one capture of a program window (id, or first `query` match, else the
   *  focused one), JPEG base64 (`image`) + size + which window. */
  async remoteScreenshot(input: { target?: string | number; window?: number; query?: string; display?: number; maxWidth?: number }, turn: { targetId?: number | null; runId?: number | null } = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const r = await callGateway('POST', `/targets/${target.id}/screenshot`, { window: input.window, query: input.query, display: input.display, maxWidth: input.maxWidth, runId: turn.runId ?? undefined }) as Record<string, unknown>;
    return { target: target.name, ...r };
  },

  /** remote_input: mouse and keyboard on one program window of a target (the owner's control consent required). */
  async remoteInput(input: { target?: string | number; window: number; actions: Array<Record<string, unknown>>; imageWidth?: number; imageHeight?: number }, turn: { targetId?: number | null; runId?: number | null } = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const r = await callGateway('POST', `/targets/${target.id}/input`, { window: input.window, actions: input.actions, imageWidth: input.imageWidth, imageHeight: input.imageHeight, runId: turn.runId ?? undefined }, 60_000) as Record<string, unknown>;
    return { target: target.name, ...r };
  },

  /** remote_devices (F-10): phones, TVs and simulators attached to a target (adb / sdb / booted iOS simulators). */
  async remoteDevices(input: { target?: string | number }, turn: { targetId?: number | null } = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const r = await callGateway('GET', `/targets/${target.id}/devices`) as Record<string, unknown>;
    return { target: target.name, ...r };
  },

  /** remote_device_shot (F-10): one screenshot of an attached device (the only usable one without serial). */
  async remoteDeviceShot(input: { target?: string | number; tool?: string; serial?: string; maxWidth?: number }, turn: { targetId?: number | null; runId?: number | null } = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const r = await callGateway('POST', `/targets/${target.id}/devices/shot`, { tool: input.tool, serial: input.serial, maxWidth: input.maxWidth, runId: turn.runId ?? undefined }) as Record<string, unknown>;
    return { target: target.name, ...r };
  },

  /**
   * remote_debug_start (F-09): run a program under a debugger on one of the user's machines (js-debug for
   * Node, debugpy for Python, codelldb for C/C++/Rust/Swift) with breakpoints, and wait until it pauses or
   * ends. Like remote_exec it passes the gateway gate (a program that is not read/build/test waits for the
   * user's approval). Returns the session id and where it stopped: stack, local variables, output.
   */
  async remoteDebugStart(input: DebugStartInput, turn: RemoteTurn = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const waitSec = Math.min(Math.max(input.waitSec ?? 60, 0), 120);
    const body = {
      adapter: input.adapter, request: input.request, program: input.program, module: input.module, runtimeExecutable: input.runtimeExecutable, runtimeArgs: input.runtimeArgs,
      args: input.args, cwd: input.cwd, env: input.env, stopOnEntry: input.stopOnEntry,
      pid: input.pid, address: input.address, debugger: input.debugger, mainClass: input.mainClass, classPath: input.classPath, chip: input.chip, probe: input.probe, device: input.device,
      command: input.command, commandArgs: input.commandArgs, transport: input.transport, config: input.config,
      mobile: input.mobile, appId: input.appId, activity: input.activity, server: input.server, arch: input.arch,
      breakpoints: (input.breakpoints ?? []).map((b) => ({ path: b.file, line: b.line, condition: b.condition })),
      waitSec, runId: turn.runId ?? undefined, agent: turn.agent ?? undefined,
    };
    const started = await callGateway('POST', `/targets/${target.id}/debug`, body, (waitSec + 300) * 1000) as GatewayResponse & { status?: string; debug?: DebugSnapshot; approval?: { id: string; risk: number; reasons: string[] }; reason?: string; error?: string; allowed_roots?: string[] };
    const base = { target: target.name, adapter: input.adapter };
    if (started.status === 'offline') return { ...base, status: 'offline', message: String(started.error ?? 'target offline') };
    if (started.status === 'error') return { ...base, status: 'error', message: `${String(started.error ?? 'could not start')}${started.allowed_roots?.length ? ` — 허용 폴더: ${started.allowed_roots.join(', ')}` : ''}` };
    if (started.status === 'denied') return { ...base, status: 'denied', message: String(started.reason ?? 'denied by policy') };
    let sessionId = started.debug?.id ?? null;
    if (started.status === 'pending' && started.approval) {
      const deadline = Date.now() + 11 * 60_000;
      let decision: { status: string; debugSessionId: string | null; error: string | null } | null = null;
      while (Date.now() < deadline) {
        const r = await callGateway('GET', `/approvals/${started.approval.id}/wait?timeout=25`, undefined, 40_000) as { approval?: { status: string; debugSessionId: string | null; error: string | null } };
        if (r.approval && r.approval.status !== 'pending') { decision = r.approval; break; }
      }
      if (!decision || decision.status === 'expired') return { ...base, status: 'expired', message: '사용자가 10분 안에 승인하지 않았습니다. 디버깅을 시작하지 않았습니다.' };
      if (decision.status === 'denied') return { ...base, status: 'denied', message: '사용자가 이 디버그 실행을 거부했습니다. 같은 요청을 반복하지 마세요.' };
      if (decision.error || !decision.debugSessionId) return { ...base, status: 'error', message: decision.error ?? 'approved but could not start' };
      sessionId = decision.debugSessionId;
      const r = await callGateway('GET', `/debug/${sessionId}?wait=${waitSec}`, undefined, (waitSec + 30) * 1000) as { session: DebugSnapshot };
      return { ...base, ...debugSummary(r.session), approvedBy: 'user' };
    }
    if (!sessionId || !started.debug) return { ...base, status: 'error', message: String(started.error ?? 'could not start') };
    return { ...base, ...debugSummary(started.debug), approvedBy: 'auto' };
  },

  /** remote_debug_step: continue / next / stepIn / stepOut / pause, then wait for the next pause or the end. */
  async remoteDebugStep(session: string, action: string, waitSec = 30) {
    const r = await callGateway('POST', `/debug/${session}/control`, { action, waitSec: Math.min(Math.max(waitSec, 0), 120) }, (Math.min(Math.max(waitSec, 0), 120) + 30) * 1000) as { session: DebugSnapshot };
    return debugSummary(r.session);
  },

  /** remote_debug_eval: an expression in the paused frame (or the top one), or the children of a variable (`ref`). */
  async remoteDebugEval(session: string, input: { expression?: string; ref?: number; frameId?: number }) {
    if (input.ref) {
      const r = await callGateway('GET', `/debug/${session}/variables?ref=${input.ref}`) as { variables: Array<{ name: string; value: string; type: string | null; ref: number }> };
      return { variables: r.variables.slice(0, 80) };
    }
    if (!input.expression) throw new Error('expression or ref is required.');
    return callGateway('POST', `/debug/${session}/evaluate`, { expression: input.expression, frameId: input.frameId });
  },

  /** remote_debug_breakpoints: replaces the breakpoints of one file (empty list clears them). */
  async remoteDebugBreakpoints(session: string, file: string, lines: Array<number | { line: number; condition?: string }>) {
    return callGateway('POST', `/debug/${session}/breakpoints`, { path: file, lines });
  },

  /** remote_debug_stop: ends the program and the debugger. */
  async remoteDebugStop(session: string) {
    const r = await callGateway('DELETE', `/debug/${session}`) as { session: DebugSnapshot };
    return debugSummary(r.session);
  },

  /**
   * remote_console_start (F-09c): a command-line debugger or REPL (gdb, lldb, cdb, jdb, pdb, dlv, adb shell …)
   * in a pty on the target, through the same approval gate as remote_exec. Returns its output up to the first prompt.
   */
  async remoteConsoleStart(input: { target?: string | number; command: string; cwd?: string; env?: Record<string, string>; prompt?: string; waitSec?: number }, turn: RemoteTurn = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const waitSec = Math.min(Math.max(input.waitSec ?? 30, 0), 120);
    const started = await callGateway('POST', `/targets/${target.id}/console`, {
      cmd: input.command, cwd: input.cwd, env: input.env, prompt: input.prompt, waitSec, runId: turn.runId ?? undefined, agent: turn.agent ?? undefined,
    }, (waitSec + 60) * 1000) as GatewayResponse & { status?: string; console?: ConsoleView; approval?: { id: string }; reason?: string; error?: string; allowed_roots?: string[] };
    const base = { target: target.name, command: input.command };
    if (started.status === 'offline') return { ...base, status: 'offline', message: String(started.error ?? 'target offline') };
    if (started.status === 'error') return { ...base, status: 'error', message: `${String(started.error ?? 'could not start')}${started.allowed_roots?.length ? ` — 허용 폴더: ${started.allowed_roots.join(', ')}` : ''}` };
    if (started.status === 'denied') return { ...base, status: 'denied', message: String(started.reason ?? 'denied by policy') };
    if (started.status === 'pending' && started.approval) {
      const deadline = Date.now() + 11 * 60_000;
      let decision: { status: string; debugSessionId: string | null; error: string | null } | null = null;
      while (Date.now() < deadline) {
        const r = await callGateway('GET', `/approvals/${started.approval.id}/wait?timeout=25`, undefined, 40_000) as { approval?: { status: string; debugSessionId: string | null; error: string | null } };
        if (r.approval && r.approval.status !== 'pending') { decision = r.approval; break; }
      }
      if (!decision || decision.status === 'expired') return { ...base, status: 'expired', message: '사용자가 10분 안에 승인하지 않았습니다. 콘솔을 시작하지 않았습니다.' };
      if (decision.status === 'denied') return { ...base, status: 'denied', message: '사용자가 이 콘솔 실행을 거부했습니다. 같은 요청을 반복하지 마세요.' };
      if (decision.error || !decision.debugSessionId) return { ...base, status: 'error', message: decision.error ?? 'approved but could not start' };
      const r = await callGateway('GET', `/console/${decision.debugSessionId}/transcript`) as { console: ConsoleView };
      return { ...base, ...consoleSummary(r.console), approvedBy: 'user' };
    }
    if (!started.console) return { ...base, status: 'error', message: String(started.error ?? 'could not start') };
    return { ...base, ...consoleSummary(started.console), approvedBy: 'auto' };
  },

  /** remote_console_send: one line (or several) to the console, or Ctrl-C; returns its answer. */
  async remoteConsoleSend(session: string, input: { input?: string; interrupt?: boolean; waitSec?: number; quietMs?: number }) {
    const waitSec = Math.min(Math.max(input.waitSec ?? 30, 0), 120);
    if (input.interrupt) return consoleSummary((await callGateway('POST', `/console/${session}/interrupt`, {}) as { console: ConsoleView }).console);
    if (typeof input.input !== 'string') throw new Error('input (or interrupt: true) is required.');
    const r = await callGateway('POST', `/console/${session}/send`, { input: input.input, waitSec, quietMs: input.quietMs }, (waitSec + 30) * 1000) as { console: ConsoleView };
    return consoleSummary(r.console);
  },

  /** remote_console_read: output that arrived since the last call (a program running inside the debugger). */
  async remoteConsoleRead(session: string, waitSec = 10) {
    const w = Math.min(Math.max(waitSec, 0), 120);
    const r = await callGateway('GET', `/console/${session}/read?wait=${w}`, undefined, (w + 30) * 1000) as { console: ConsoleView };
    return consoleSummary(r.console);
  },

  /** remote_console_stop: ends the debugger/REPL (and what runs under it). */
  async remoteConsoleStop(session: string) {
    const r = await callGateway('DELETE', `/console/${session}`) as { console: ConsoleView };
    return consoleSummary(r.console);
  },

  /**
   * remote_agent (F-09d): the task goes to an agent CLI on the target (Claude Code / Codex / Gemini CLI / OpenCode) —
   * for work that needs that PC's own IDE, SDKs, debuggers, simulators or attached devices.
   */
  async remoteAgent(input: { target?: string | number; task: string; agent?: string; mode?: LocalAgentMode; cwd?: string; resume?: string; model?: string; waitSec?: number; background?: boolean }, turn: RemoteTurn = {}) {
    const target = await resolveTarget(input.target, turn.targetId ?? null);
    const tools = target.capabilities?.tools ?? null;
    const agent = pickLocalAgent(input.agent, tools);
    const installed = LOCAL_AGENTS.filter((a) => tools?.[a]);
    if (!agent) {
      return { target: target.name, status: 'unavailable', message: `${target.name}에 agent CLI가 없습니다${input.agent && input.agent !== 'auto' ? ` (${input.agent})` : ''}. 설치된 것: ${installed.join(', ') || '없음'}. 사용자에게 그 PC에서 Claude Code(npm i -g @anthropic-ai/claude-code 후 claude 로그인) 또는 Codex CLI(npm i -g @openai/codex 후 codex login)를 설치·로그인하도록 안내하거나, remote_exec/remote_debug_start/remote_console_start로 직접 진행하세요.` };
    }
    if (tools && !tools[agent]) return { target: target.name, status: 'unavailable', message: `${target.name}에 ${agent} CLI가 없습니다. 설치된 것: ${installed.join(', ') || '없음'}` };
    if (!target.capabilities?.features?.includes('stdin')) return { target: target.name, status: 'unavailable', message: `${target.name}의 러너(${target.capabilities?.runner ?? '?'})가 오래됐습니다 — aidev-runner 0.9.0 이상이 필요합니다(사용자에게 러너 업데이트 안내).` };
    const mode: LocalAgentMode = input.mode === 'readonly' ? 'readonly' : 'full';
    const cmd = localAgentCommand(agent, mode, { resume: input.resume, model: input.model });
    const stdin = localAgentPrompt(input.task, { machine: target.name, platform: target.platform, cwd: input.cwd ?? null, mode, resume: Boolean(input.resume) });
    const waitSec = Math.min(Math.max(input.waitSec ?? 900, 5), 1800);
    const r = await aidevToolsService.remoteExec({ target: target.id, cmd, cwd: input.cwd, stdin, timeoutSec: 4 * 3600, waitSec, background: input.background, outputBytes: 60_000 }, turn);
    return { agent, mode, ...agentResult(r, agent) };
  },

  /** remote_agent_result: waits for (or re-reads) a delegated agent run and parses its report. */
  async remoteAgentResult(remoteRunId: number, waitSec = 600, agent?: LocalAgent) {
    const r = await waitRemoteRun(remoteRunId, Math.min(Math.max(waitSec, 0), 1800), 60_000, FOLLOW_UP_QUIET_MS);
    return agentResult({ target: '', cmd: '', ...r }, agent);
  },

  /** remote_stop: interrupt (INT) or kill a running remote command. */
  async remoteStop(remoteRunId: number, signal: 'INT' | 'TERM' | 'KILL' = 'INT') {
    await callGateway('POST', `/remote-runs/${remoteRunId}/signal`, { signal });
    return waitRemoteRun(remoteRunId, 5);
  },

  /** Remote-target RPC (stage F: exec, sync, preview, screenshot, debug). */
  async targetRpc(targetId: number, method: string, params: Record<string, unknown>) {
    return callGateway('POST', `/targets/${targetId}/rpc`, { method, params });
  },

  /**
   * Tells the gateway about the Claude subscription login (expiry after an in-app login, or a turn
   * refused for authentication) so it can push reminders without waking this runtime. Best effort:
   * no-op outside the platform, errors are logged only.
   */
  async reportClaudeAuth(report: { expires_at?: number | null; failure_at?: number | null }) {
    if (!runtimeName) return;
    try {
      await callGateway('POST', '/claude-auth', report);
    } catch (error) {
      console.warn('[aidev-tools] claude auth report failed:', error instanceof Error ? error.message : error);
    }
  },

  /**
   * Whether this account's chats are compacted while idle (the gateway's `idle_compaction` switch); false when the
   * gateway cannot say. Used by the WebSocket module's idle compaction.
   */
  async idleCompactionAllowed(): Promise<boolean> {
    if (!runtimeName) return false;
    try {
      return (await callGateway('GET', '/idle-compaction') as { enabled?: unknown }).enabled === true;
    } catch (error) {
      console.warn('[aidev-tools] idle compaction switch not read:', error instanceof Error ? error.message : error);
      return false;
    }
  },

  /**
   * C-06: relays a runtime notification event (run finished / failed / needs approval …) to the gateway, which
   * decides with Laya `notify.level` whether the phone stays quiet, shows a badge or gets a push. Best effort.
   */
  async reportNotification(event: { code?: string; sessionId?: string | null; provider?: string | null; meta?: Record<string, unknown> }, sessionName: string | null) {
    if (!runtimeName || !event.code) return;
    const meta = event.meta ?? {};
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : null);
    try {
      await callGateway('POST', '/notify-event', {
        code: event.code,
        session_id: event.sessionId ?? null,
        session_name: sessionName,
        provider: event.provider ?? null,
        detail: text(meta.error) ?? text(meta.toolName) ?? text(meta.message) ?? text(meta.stopReason),
      });
    } catch (error) {
      console.warn('[aidev-tools] notification report failed:', error instanceof Error ? error.message : error);
    }
  },

  /**
   * Gives a new chat's routed run its chat the moment the chat's first turn starts (server/index.ts): the run was created
   * before the chat existed, and an orchestration conductor turn runs for hours — until its end report the chat showed
   * neither its orchestration badge nor its run after a reload (2026-12-11). Best effort, errors are logged only.
   */
  async reportRunSession(runId: number, sessionId: string) {
    if (!runtimeName) return;
    try {
      await callGateway('PUT', `/runs/${runId}/session`, { session_id: sessionId });
    } catch (error) {
      console.warn(`[aidev-tools] run ${runId} session report failed:`, error instanceof Error ? error.message : error);
    }
  },

  /**
   * Reports a routed run's end to the gateway the moment its turn ends (server/index.ts, on every settled chat run).
   * The apps report it too, but only when they see the `complete`: a chat nobody had open, or a phone asleep, ended
   * unreported until it was opened — its verification started only then (2026-11-30), and 110 of 385 runs in 14 days
   * never got an outcome. The gateway counts the first end report and answers later ones with where the run stands.
   * Best effort: no-op outside the platform, errors are logged only.
   */
  async reportRunEnd(runId: number, end: { sessionId: string; exitCode: number; aborted: boolean; usageLimit: { type: string; resetsAt: number | null } | null; modelVersion?: string | null }) {
    if (!runtimeName) return;
    try {
      await callGateway('PATCH', `/runs/${runId}/outcome`, {
        exit_code: end.exitCode,
        session_id: end.sessionId,
        // a run the user stopped ends with exit 0 too: it is not work to verify
        ...(end.aborted ? { verify: false } : {}),
        ...(end.usageLimit ? { usage_limit: { type: end.usageLimit.type, resets_at: end.usageLimit.resetsAt } } : {}),
        // the concrete model the turn ran: tier learning judges a family or alias on its newest version (2026-12-13)
        ...(end.modelVersion ? { model_version: end.modelVersion } : {}),
      });
    } catch (error) {
      console.warn(`[aidev-tools] run ${runId} end report failed:`, error instanceof Error ? error.message : error);
    }
  },
};
