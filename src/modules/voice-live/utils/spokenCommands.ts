import type { LLMProvider, NormalizedMessage, PendingPermissionRequest, SpokenMessage, VoiceChatRow, VoiceChatSnapshot } from '@/shared/types';

// About two sentences: what is worth hearing before reading the rest on the screen.
const SPOKEN_SUMMARY_LENGTH = 220;

// The voice models pass these on as they are (measured 12-22: "저장소 초기화해" went straight through), so the app
// keeps them for a press of the send button. Only the ordering form counts: "배포 스크립트 고쳐 줘" is ordinary work.
const DESTROY = String.raw`(?:을|를|은|는|도)?\s*(?:싹|다|전부|모두|완전히)?\s*(?:(?:삭제|제거|초기화|폐기|포맷)\s*(?:해|하자|하고|하는 게|시켜|할래|부탁|$)|지워|지우고|날려|없애|비워|밀어)`;
const RISKY = [
  new RegExp(String.raw`(?:저장소|레포|리포|데이터\s?베이스|디비|DB|테이블|데이터|프로젝트|브랜치|폴더|디렉터리|디렉토리|서버|계정|백업|커밋|히스토리|기록|볼륨|컨테이너|전부|모두|싹|다)${DESTROY}`, 'i'),
  /(?:강제|포스)\s*(?:로\s*)?(?:푸시|push)|force[\s-]*push|push\s+(?:-f|--force)|reset\s+--hard|\brm\s+-\w*[rf]|drop\s+(?:table|database)/i,
  /(?:배포|릴리스|릴리즈)(?:를|을|도)?\s*(?:해|하자|하고|하세요|시작|진행|부탁|$)|\bdeploy\b(?!\w)/i,
  /(?:결제|구매|송금|주문)(?:를|을|도)?\s*(?:해|하자|하고|진행|부탁)/,
];

/** Whether a spoken command could destroy or publish something, so the user must send it from the screen. */
export function isRiskyCommand(text: string): boolean {
  return RISKY.some((pattern) => pattern.test(text));
}

/** Whether the words change what is being done now ("아니, 그거 말고 …"), for a command the voice left to the app. */
export function correctsRunningWork(text: string): boolean {
  return /^(?:아니|아냐|아니야|잠깐만?|스톱)(?:[\s,.]|$)|그거\s*말고|그게\s*아니|(?:멈추|중단하|취소하)고|부터\s*(?:먼저\s*)?해/.test(text.trim());
}

/** Text reduced to its letters and digits, to compare what was said twice or heard back from the speaker. */
export function spokenKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** An answer as it can be read aloud: no code, tables, links' addresses or markup. */
export function plainAnswer(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/^\s*\|.*$/gm, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '링크')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`|~~/g, '')
    // lines run together when read; a line without an end mark gets one
    .replace(/([^\s.!?:,。])[ \t]*\n+/g, '$1. ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first sentences of an answer, whole ones as far as they fit. */
export function spokenSummary(markdown: string): string {
  const text = plainAnswer(markdown);
  if (text.length <= SPOKEN_SUMMARY_LENGTH) return text;
  const head = text.slice(0, SPOKEN_SUMMARY_LENGTH);
  const end = Math.max(...['. ', '? ', '! '].map((mark) => head.lastIndexOf(mark)));
  return end > 40 ? head.slice(0, end + 1) : `${head.slice(0, head.lastIndexOf(' ') > 40 ? head.lastIndexOf(' ') : undefined)}…`;
}

/** What the agent last wrote since the user's last command; empty when it has not answered that one. */
export function answerToLastCommand(rows: VoiceChatRow[]): string {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].kind === 'user') return '';
    if (rows[index].kind === 'agent' && rows[index].text?.trim()) return rows[index].text!;
  }
  return '';
}

/** The tool the agent used last in this turn, in a few words ("Edit ChatScreen.tsx"). */
export function currentStep(rows: VoiceChatRow[]): string | null {
  const row = rows.at(-1);
  if (!row || row.kind !== 'tool') return null;
  let input = row.toolInput;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* shown as it is */ } }
  const fields = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const path = [fields.file_path, fields.path].find((value) => typeof value === 'string') as string | undefined;
  const detail = path?.split('/').pop() ?? [fields.description, fields.command, fields.pattern, fields.query].find((value) => typeof value === 'string') ?? '';
  return `${row.toolName ?? '도구'} ${String(detail)}`.trim().slice(0, 120);
}

/** Used by the chat screens of both apps: what the agent waits for on the screen, in words that can be read aloud. */
export function describeWaiting(request: PendingPermissionRequest | undefined): string | null {
  if (!request) return null;
  if (request.toolName === 'ExitPlanMode') return '계획 승인을 기다립니다.';
  if (request.toolName !== 'AskUserQuestion') return `${request.toolName} 실행 허락을 기다립니다.`;
  const question = (request.input as { questions?: Array<{ question?: string }> } | undefined)?.questions?.[0]?.question;
  return question ? `에이전트가 묻습니다. ${plainAnswer(question)}` : '에이전트가 답을 기다립니다.';
}

/** Used by the chat screens of both apps: something said, as a message of the conversation. */
export function spokenRow({ id, role, content, at, sent }: SpokenMessage, sessionId: string, provider: LLMProvider): NormalizedMessage {
  return { id, sessionId, provider, kind: 'text', role, content, timestamp: new Date(at).toISOString(), voice: true, voiceSent: sent };
}

/** Used by the panels of both apps: what the voice chat is doing, in a few words. */
export function voiceChatStatus({ phase, micBlocked, standby }: VoiceChatSnapshot): string {
  if (phase === 'connecting') return '연결 중…';
  if (micBlocked) return '마이크 차단됨';
  return standby ? '대기 중 · 말하면 깨어남' : '듣고 있습니다';
}
