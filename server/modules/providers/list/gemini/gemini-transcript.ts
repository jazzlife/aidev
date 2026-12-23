import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

/**
 * Folds Antigravity ACP `session/update` notifications into the app's
 * normalized transcript. One folder serves both the live turn (the runtime) and
 * a replayed conversation (`session/load` in the history reader), so a
 * conversation reads the same while it streams and after a reload.
 *
 * ACP sends text and thoughts as chunks and each tool call as a `tool_call`
 * followed by `tool_call_update`s. The app wants one row per tool call (the UI
 * appends live rows rather than replacing them), so a tool row is emitted once
 * and its outcome once — live as a `tool_result`, in history attached to the row.
 */

const PROVIDER = 'gemini' as const;

/** Statuses after which a tool call will not change again. */
const FINAL_TOOL_STATUSES = new Set(['completed', 'failed']);

/** agy prefixes shell output with this header; the Bash row already shows the command and exit status. */
const COMMAND_OUTPUT_HEADER = /^Command exited with code (-?\d+)\.\s*\n\s*\nCommand output:\n?/;

type FolderMode = 'live' | 'history';

type GeminiTranscriptFolderOptions = {
  mode: FolderMode;
  /** App session id stamped on every row. */
  sessionId: string | null;
  /**
   * Names of the MCP servers given to this session. agy names their tools
   * `mcp_<server>_<tool>`; the server name may itself contain `_`, so the known
   * names are what splits it reliably.
   */
  mcpServerNames?: string[];
  /** History only: stamps rows with increasing times ending at this instant (ACP replays carry no times). */
  endTime?: Date;
};

type MappedTool = { toolName: string; toolInput: unknown };

type TrackedToolCall = {
  emitted: boolean;
  finished: boolean;
  row: NormalizedMessage | null;
};

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readRecord(value: unknown): AnyRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : null;
}

/** Strips agy's bookkeeping keys (the step summary, async wait) that mean nothing to a reader. */
function cleanInput(input: AnyRecord | null): AnyRecord {
  if (!input) {
    return {};
  }
  const { toolSummary: _summary, WaitMsBeforeAsync: _wait, ...rest } = input;
  return rest;
}

function firstString(input: AnyRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = readString(input[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

/** Reads the first `{oldText,newText}` diff block of a tool call, which edit tools carry once they ran. */
function readDiff(update: AnyRecord): { oldText: string; newText: string; path?: string } | null {
  const content = Array.isArray(update.content) ? update.content : [];
  const diff = content.find((item: AnyRecord) => item?.type === 'diff');
  if (!diff) {
    return null;
  }
  return {
    oldText: typeof diff.oldText === 'string' ? diff.oldText : '',
    newText: typeof diff.newText === 'string' ? diff.newText : '',
    path: readString(diff.path),
  };
}

const TODO_STATUS: Record<string, string> = {
  done: 'completed',
  completed: 'completed',
  in_progress: 'in_progress',
  pending: 'pending',
};

/**
 * Maps an agy tool call onto the app's existing renderers (Bash, Read, Edit …),
 * so Gemini rows look like Claude's and Codex's. Unknown tools keep their own
 * name and arguments and fall back to the generic renderer.
 */
export function mapGeminiTool(update: AnyRecord, mcpServerNames: string[] = []): MappedTool {
  const name = readString(update.name) ?? readString(update.title) ?? 'tool';
  const raw = readRecord(update.rawInput) ?? readRecord(update.args);
  const input = cleanInput(raw);
  const filePath = firstString(input, ['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'File'])
    ?? readString(Array.isArray(update.locations) ? update.locations[0]?.path : undefined);

  switch (name) {
    case 'run_command':
      return {
        toolName: 'Bash',
        toolInput: { command: firstString(input, ['CommandLine', 'Command']) ?? readString(update.title) ?? '', description: readString(raw?.toolSummary) },
      };
    case 'read_file':
    case 'view_file':
      return { toolName: 'Read', toolInput: { file_path: filePath ?? '' } };
    case 'write_file':
    case 'write_to_file':
      return { toolName: 'Write', toolInput: { file_path: filePath ?? '', content: firstString(input, ['Content', 'CodeContent']) ?? readDiff(update)?.newText ?? '' } };
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const diff = readDiff(update);
      const chunks = Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks as AnyRecord[] : [];
      const oldString = firstString(input, ['Target', 'TargetContent'])
        ?? (chunks.length ? chunks.map((chunk) => String(chunk.TargetContent ?? '')).join('\n…\n') : undefined)
        ?? diff?.oldText ?? '';
      const newString = firstString(input, ['Replacement', 'ReplacementContent'])
        ?? (chunks.length ? chunks.map((chunk) => String(chunk.ReplacementContent ?? '')).join('\n…\n') : undefined)
        ?? diff?.newText ?? '';
      return { toolName: 'Edit', toolInput: { file_path: filePath ?? diff?.path ?? '', old_string: oldString, new_string: newString } };
    }
    case 'update_steps': {
      const steps = Array.isArray(input.steps) ? input.steps as AnyRecord[] : [];
      return {
        toolName: 'TodoWrite',
        toolInput: {
          todos: steps.map((step) => {
            const title = String(step.title ?? step.content ?? '');
            return { content: title, activeForm: title, status: TODO_STATUS[String(step.status)] ?? 'pending' };
          }),
        },
      };
    }
    case 'grep_search':
      return { toolName: 'Grep', toolInput: { pattern: firstString(input, ['Query', 'Pattern', 'SearchPattern']) ?? '', path: firstString(input, ['SearchPath', 'SearchDirectory', 'Path']) } };
    case 'find_by_name':
      return { toolName: 'Glob', toolInput: { pattern: firstString(input, ['Pattern', 'SearchPattern', 'Query']) ?? '', path: firstString(input, ['SearchDirectory', 'SearchPath', 'Path']) } };
    case 'search_web':
      return { toolName: 'WebSearch', toolInput: { query: firstString(input, ['query', 'Query']) ?? '' } };
    case 'read_url_content':
      return { toolName: 'WebFetch', toolInput: { url: firstString(input, ['Url', 'url', 'URL']) ?? '' } };
    case 'call_mcp_tool': {
      const server = firstString(input, ['ServerName', 'serverName']) ?? 'mcp';
      const tool = firstString(input, ['ToolName', 'toolName']) ?? 'tool';
      let args: unknown = input.Arguments ?? input.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          // keep the raw string
        }
      }
      return { toolName: `mcp__${server}__${tool}`, toolInput: args };
    }
    default:
      break;
  }

  if (name.startsWith('mcp_')) {
    const rest = name.slice(4);
    const server = [...mcpServerNames]
      .sort((a, b) => b.length - a.length)
      .find((candidate) => rest.startsWith(`${candidate}_`) || rest.startsWith(`${candidate.replace(/[^A-Za-z0-9]/g, '_')}_`));
    if (server) {
      const prefixLength = rest.startsWith(`${server}_`) ? server.length + 1 : server.replace(/[^A-Za-z0-9]/g, '_').length + 1;
      return { toolName: `mcp__${server}__${rest.slice(prefixLength)}`, toolInput: input };
    }
  }

  return { toolName: name, toolInput: input };
}

/** The text a finished tool call produced, and whether it failed. */
function readToolOutcome(update: AnyRecord): { content: string; isError: boolean } {
  const failed = update.status === 'failed';
  const rawOutput = update.rawOutput;
  let content = '';
  let exitCode: number | null = null;

  if (typeof rawOutput === 'string') {
    content = rawOutput;
  } else if (rawOutput && typeof rawOutput === 'object') {
    const record = rawOutput as AnyRecord;
    if (typeof record.output === 'string') {
      content = record.output;
    } else if (typeof record.error === 'string') {
      content = record.error;
    } else if (Object.keys(record).length > 0) {
      content = JSON.stringify(record);
    }
    if (typeof record.exit_code === 'number') {
      exitCode = record.exit_code;
    }
  }

  if (!content && Array.isArray(update.content)) {
    content = (update.content as AnyRecord[])
      .map((item) => (item?.type === 'content' && item.content?.type === 'text' ? String(item.content.text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }

  const header = content.match(COMMAND_OUTPUT_HEADER);
  if (header) {
    exitCode ??= Number(header[1]);
    content = content.slice(header[0].length);
  }

  // agy runs commands in a pty, so their output has CRLF line ends
  return { content: content.replace(/\r\n/g, '\n'), isError: failed || (exitCode !== null && exitCode !== 0) };
}

/** Text of a content block list or single block (ACP chunks carry one `{type:'text'}` block). */
function readChunkText(content: unknown): string {
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .map((block) => (block && typeof block === 'object' && (block as AnyRecord).type === 'text' ? String((block as AnyRecord).text ?? '') : ''))
    .join('');
}

/** `file://` URIs the runtime puts on image blocks, turned back into the stored attachment path. */
function readChunkImagePaths(content: unknown): string[] {
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .map((block) => {
      const record = readRecord(block);
      const uri = record?.type === 'image' ? readString(record.uri) : undefined;
      if (!uri?.startsWith('file://')) {
        return null;
      }
      try {
        return decodeURIComponent(new URL(uri).pathname);
      } catch {
        return null;
      }
    })
    .filter((value): value is string => Boolean(value));
}

/**
 * Stateful fold of one conversation's updates. Used by the Gemini runtime
 * (`mode: 'live'`) and the Gemini history reader (`mode: 'history'`).
 */
export class GeminiTranscriptFolder {
  private readonly tools = new Map<string, TrackedToolCall>();
  private readonly history: NormalizedMessage[] = [];
  private pendingText = '';
  private streamedText = false;
  private pendingThought = '';
  private pendingUserText = '';
  private pendingUserImages: string[] = [];
  private sequence = 0;
  sessionId: string | null;
  /** Context window use from the latest `usage_update`, for the token budget status. */
  contextUsage: { used: number; size: number } | null = null;

  constructor(private readonly options: GeminiTranscriptFolderOptions) {
    this.sessionId = options.sessionId;
  }

  /** Folds one `session/update` payload (`params.update`) and returns the rows it completes. */
  apply(update: unknown): NormalizedMessage[] {
    const record = readRecord(update);
    if (!record) {
      return [];
    }
    const out: NormalizedMessage[] = [];
    const kind = record.sessionUpdate;

    switch (kind) {
      case 'agent_message_chunk': {
        this.flushThought(out);
        this.flushUser(out);
        const text = readChunkText(record.content);
        if (!text) {
          break;
        }
        if (this.options.mode === 'live') {
          this.streamedText = true;
          out.push(this.row({ kind: 'stream_delta', content: text }));
        } else {
          this.pendingText += text;
        }
        break;
      }
      case 'agent_thought_chunk': {
        this.flushText(out);
        this.flushUser(out);
        this.pendingThought += readChunkText(record.content);
        break;
      }
      case 'user_message_chunk': {
        this.flushText(out);
        this.flushThought(out);
        // The platform compacts an idle chat with this prompt; agy gives it no answer, so it would run into the next message.
        if (readChunkText(record.content).trim() === '/compact') break;
        this.pendingUserText += readChunkText(record.content);
        this.pendingUserImages.push(...readChunkImagePaths(record.content));
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        this.flushText(out);
        this.flushThought(out);
        this.flushUser(out);
        this.foldToolCall(record, out);
        break;
      }
      case 'usage_update': {
        const used = Number(record.used);
        const size = Number(record.size);
        if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
          this.contextUsage = { used, size };
        }
        break;
      }
      default:
        break;
    }

    return this.collect(out);
  }

  /** Ends the turn (or the replay): emits whatever text or thought is still buffered. */
  flush(): NormalizedMessage[] {
    const out: NormalizedMessage[] = [];
    this.flushThought(out);
    this.flushText(out);
    this.flushUser(out);
    return this.collect(out);
  }

  /** History mode: every row folded so far, in order. */
  getHistory(): NormalizedMessage[] {
    if (this.options.endTime) {
      // ACP replays carry no times: rows get increasing times that end at the
      // conversation's last change, so they sort before anything newer.
      const end = this.options.endTime.getTime();
      const total = this.history.length;
      this.history.forEach((message, index) => {
        message.timestamp = new Date(end - (total - 1 - index) * 1000).toISOString();
      });
    }
    return this.history;
  }

  private collect(out: NormalizedMessage[]): NormalizedMessage[] {
    if (this.options.mode === 'history') {
      this.history.push(...out);
      return [];
    }
    return out;
  }

  private row(fields: Omit<NormalizedMessage, 'id' | 'sessionId' | 'timestamp' | 'provider'> & { id?: string }): NormalizedMessage {
    const id = fields.id ?? (this.options.mode === 'history' ? `gemini_${this.sessionId ?? 'session'}_${this.sequence++}` : undefined);
    return createNormalizedMessage({ ...fields, id, sessionId: this.sessionId, provider: PROVIDER } as Parameters<typeof createNormalizedMessage>[0]);
  }

  private flushText(out: NormalizedMessage[]): void {
    if (this.options.mode === 'live') {
      if (this.streamedText) {
        this.streamedText = false;
        out.push(this.row({ kind: 'stream_end' }));
      }
      return;
    }
    if (this.pendingText.trim()) {
      out.push(this.row({ kind: 'text', role: 'assistant', content: this.pendingText }));
    }
    this.pendingText = '';
  }

  private flushThought(out: NormalizedMessage[]): void {
    if (this.pendingThought.trim()) {
      out.push(this.row({ kind: 'thinking', content: this.pendingThought.trim() }));
    }
    this.pendingThought = '';
  }

  private flushUser(out: NormalizedMessage[]): void {
    if (!this.pendingUserText.trim() && this.pendingUserImages.length === 0) {
      return;
    }
    // The `<images_input>` and `<files_input>` blocks the runtime appends are stripped back out for display, as other
    // providers do; agy replays no image blocks, so the images come back from their block.
    const parsedImages = parseImagesInputTag(this.pendingUserText);
    const parsedFiles = parseFilesInputTag(parsedImages.text);
    const images = [...new Set([...this.pendingUserImages, ...parsedImages.imagePaths])].map((imagePath) => ({ path: imagePath }));
    out.push(this.row({
      kind: 'text',
      role: 'user',
      content: parsedFiles.text,
      ...(images.length ? { images } : {}),
      ...(parsedFiles.attachments.length ? { files: parsedFiles.attachments } : {}),
    }));
    this.pendingUserText = '';
    this.pendingUserImages = [];
  }

  private foldToolCall(update: AnyRecord, out: NormalizedMessage[]): void {
    const toolCallId = readString(update.toolCallId);
    if (!toolCallId) {
      return;
    }
    let tracked = this.tools.get(toolCallId);
    if (!tracked) {
      tracked = { emitted: false, finished: false, row: null };
      this.tools.set(toolCallId, tracked);
    }

    if (!tracked.emitted) {
      tracked.emitted = true;
      const { toolName, toolInput } = mapGeminiTool(update, this.options.mcpServerNames);
      tracked.row = this.row({
        id: this.options.mode === 'live' ? toolCallId : undefined,
        kind: 'tool_use',
        toolName,
        toolInput,
        toolId: toolCallId,
      });
      out.push(tracked.row);
    }

    if (tracked.finished || !FINAL_TOOL_STATUSES.has(String(update.status))) {
      return;
    }
    tracked.finished = true;
    const outcome = readToolOutcome(update);
    if (this.options.mode === 'history' && tracked.row) {
      tracked.row.toolResult = outcome;
      return;
    }
    out.push(this.row({
      id: `${toolCallId}_result`,
      kind: 'tool_result',
      toolId: toolCallId,
      content: outcome.content,
      isError: outcome.isError,
    }));
  }
}
