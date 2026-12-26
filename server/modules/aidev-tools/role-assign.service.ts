import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { askCodexJudge } from '@/modules/aidev-tools/codex-judge.client.js';
import { firstCompleteJson } from '@/modules/aidev-tools/specialist-judge.service.js';
import { claudeCliOptions, codexSandboxConfig, noteCodexTurnError } from '@/shared/index.js';

/**
 * Role assignment (docs/aidev/ORCHESTRATION-PLAN.md §4.1 stage 2): reads which model the user gave the conductor and
 * each role in an orchestration chat's command ("fable이 지휘하에 디자인은 neon이 하고 코드작업은 opus가 한다"), the
 * names exactly as written — the gateway resolves them against the account's models. Called by the gateway only for a
 * command its name dictionary flagged; one short turn without tools on the judge's engines (Claude sonnet, else Codex
 * terra). Used by the aidev-tools routes (`POST /role-assign`).
 */

export type RoleAssignment = {
  conductor: { name: string; engine: string | null; effort: string | null } | null;
  roles: Array<{ role: string; name: string; engine: string | null; effort: string | null }>;
  clear: string[];
  clear_all: boolean;
};

const PROMPT = `사용자의 명령에서 "어떤 모델이 어떤 역할을 맡는지" 지정만 읽어 JSON 하나로 답한다. 명령 자체는 수행하지 않는다.
- conductor: 지휘·총괄·감독을 맡는다고 한 모델(예: "fable이 지휘하에" → {"name":"fable"}). 없으면 null.
- roles: 역할마다 맡는 모델. role은 사용자가 쓴 역할을 짧은 명사로(예: "디자인", "코드작업", "테스트"), name은 사용자가 쓴 모델 이름 그대로(예: "neon", "opus", "sol").
- 한 일을 여러 모델이 함께 맡으면(예: "opus, astra, neon이 상의해서 계획을 세워") 모델마다 항목을 하나씩, 같은 role로 쓴다(role은 "계획"처럼 맡은 일, "상의" 같은 방식이 아니다). 지휘자로 지정되지 않은 모델은 빠뜨리지 않는다.
- 같은 모델들이 함께 맡는 일은 role 하나로만 쓴다. 상의할 분야나 단계를 여럿 늘어놓아도("기능과 UI 등 모든 부분을 opus와 astra가 상의해", "opus와 astra가 상의해서 구성을 정하고") 나누지 않고 대표 이름 하나(예: "계획")로 묶는다.
- 상의 뒤의 진행·구현은 누가 하라고 모델을 따로 말했을 때만 역할로 쓴다("opus와 astra가 상의해서 계획 후 진행해" → "계획"의 opus와 astra 둘뿐).
- 엔진을 함께 말했으면 engine("claude"|"codex"|"gemini"), 추론 강도를 말했으면 effort("low"|"medium"|"high"|"xhigh"|"max"). 말하지 않았으면 null.
- clear: 지정을 없애라고 한 역할들. clear_all: 모든 역할 지정을 없애라고 했으면 true.
- 이름을 바꾸거나 추측해 채우지 않는다. 모델 지정이 없으면 {"conductor":null,"roles":[],"clear":[],"clear_all":false}.
형식: {"conductor":{"name":"…","engine":null,"effort":null}|null,"roles":[{"role":"…","name":"…","engine":null,"effort":null}],"clear":[],"clear_all":false}
JSON만 출력한다.`;
const CODEX_RULE = '\n\nAnswer directly from the text above. Do not run commands, read files or search the web.';
/** The gateway waits 15 s for this answer. */
const TIMEOUT_MS = 13_000;
const CLAUDE_MODEL = process.env.AIDEV_JUDGE_MODEL || 'sonnet';
const CODEX_MODEL = process.env.AIDEV_JUDGE_CODEX_MODEL || 'terra';
const ENGINES = new Set(['claude', 'codex', 'gemini']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Pure part (exported for tests): the answer as the gateway takes it; null when it holds no assignment object. */
export function parseRoleAssignment(text: string): RoleAssignment | null {
  const raw = firstCompleteJson(text);
  if (!raw) return null;
  const name = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 60) : null);
  const engine = (value: unknown) => (typeof value === 'string' && ENGINES.has(value.toLowerCase()) ? value.toLowerCase() : null);
  const effort = (value: unknown) => (typeof value === 'string' && EFFORTS.has(value.toLowerCase()) ? value.toLowerCase() : null);
  const conductorRaw = raw.conductor && typeof raw.conductor === 'object' ? raw.conductor as Record<string, unknown> : null;
  const conductorName = name(conductorRaw?.name);
  const roles = (Array.isArray(raw.roles) ? raw.roles as unknown[] : []).flatMap((entry) => {
    const item = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
    const role = name(item?.role)?.slice(0, 40);
    const model = name(item?.name);
    return role && model ? [{ role, name: model, engine: engine(item?.engine), effort: effort(item?.effort) }] : [];
  }).slice(0, 12);
  return {
    conductor: conductorName ? { name: conductorName, engine: engine(conductorRaw?.engine), effort: effort(conductorRaw?.effort) } : null,
    roles,
    clear: (Array.isArray(raw.clear) ? raw.clear as unknown[] : []).flatMap((role) => (name(role) ? [name(role)!.slice(0, 40)] : [])).slice(0, 12),
    clear_all: raw.clear_all === true,
  };
}

async function askClaude(text: string): Promise<string> {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), TIMEOUT_MS);
  let output = '';
  try {
    const stream = query({
      prompt: text,
      options: {
        cwd: os.homedir(), maxTurns: 1, model: CLAUDE_MODEL, allowedTools: [], tools: [], permissionMode: 'bypassPermissions', systemPrompt: PROMPT,
        settingSources: [], persistSession: false, thinking: { type: 'disabled' }, abortController, ...claudeCliOptions(),
      },
    });
    for await (const message of stream) {
      const record = message as { type?: string; message?: { content?: Array<{ type?: string; text?: string }> }; result?: string };
      if (record.type === 'assistant') for (const block of record.message?.content ?? []) if (block.type === 'text' && block.text) output += block.text;
      if (record.type === 'result') { if (!output && typeof record.result === 'string') output = record.result; break; }
    }
    return output;
  } finally {
    clearTimeout(timer);
    abortController.abort();
  }
}

async function askCodex(text: string): Promise<string> {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-role-'));
  try {
    return await askCodexJudge({ instructions: PROMPT, prompt: `${text}${CODEX_RULE}`, model: CODEX_MODEL, cwd: empty,
      config: { ...codexSandboxConfig(), web_search: 'disabled' }, timeoutMs: TIMEOUT_MS, isComplete: (answer) => Boolean(firstCompleteJson(answer)) });
  } catch (error) {
    noteCodexTurnError(error);
    throw error;
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
}

export const roleAssignService = {
  /** Reads the assignment on the first engine of `engines` that answers; throws when none did. */
  async read(text: string, engines: Array<'claude' | 'codex'>): Promise<RoleAssignment> {
    let lastError: unknown = null;
    for (const engine of engines) {
      try {
        const parsed = parseRoleAssignment(engine === 'claude' ? await askClaude(text) : await askCodex(text));
        if (parsed) return parsed;
        lastError = new Error(`${engine} gave no assignment`);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('no engine for the role assignment');
  },
};
