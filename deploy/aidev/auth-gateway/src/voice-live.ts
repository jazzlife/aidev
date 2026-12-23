/**
 * Voice chat (GV-10, docs/aidev/VOICE-GROUP-PLAN.md): opens a GPT-Live session for the browser and answers its WebRTC
 * offer, so sound and events go straight between the browser and OpenAI while the key stays here. The model, the
 * instructions and the functions are set here; the browser only runs the functions on the chat it shows, and may not
 * change them (`allowed_client_events`). The gateway also attaches to the session itself to count its time, closes it
 * at the day's limit, and keeps one session per account.
 */
import WebSocket from 'ws';
import { VoiceError } from './voice.js';

type Db = { exec(sql: string): unknown; prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown } };
/** The few `ws` calls the attached connection makes; tests pass a fake. */
type LiveSocket = {
  on(event: 'open' | 'close', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  send(data: string): void;
  close(): void;
};
type Deps = {
  db: Db;
  kvGet: (key: string) => string | null;
  fetch?: typeof fetch;
  openSocket?: (url: string, headers: Record<string, string>) => LiveSocket;
  now?: () => number;
};

const OPENAI = 'https://api.openai.com/v1/live/sessions';
const MODEL = 'gpt-live-1.2';
// Turns speech into function calls; reasoning made no difference to accuracy (measured 12-22), so it is off.
const COMMAND_MODEL = 'gpt-6-luna';
// read-aloud's default (voice.ts), which has no Korean voice of its own: replies and results sound like one assistant
const VOICE = 'marin';
const IDLE_TIMEOUT_S = 30;
const DAILY_MINUTES_KV = 'voice.daily_minutes';
const DEFAULT_DAILY_MINUTES = 180;
const KST_MS = 9 * 3600_000;
const DAY_MS = 24 * 3600_000;

const BROWSER_EVENTS = ['response.item.create', 'response.create', 'session.thinking.append', 'session.close'];

const LIVE_INSTRUCTIONS = `너는 화면에 열린 채팅에서 사용자와 함께 일하는 개발자다. 사용자의 말을 듣고 한국어로 짧고 차분하게 답한다.
그 채팅의 일은 네가 하는 일이다. 언제나 1인칭으로 말한다: "네, 버튼 색을 파란색으로 바꿀게요", "지금 테스트를 돌리고 있어요".
"전달했어요", "요청했어요", "맡길게요", "작업 에이전트가"처럼 다른 누가 하는 것으로 말하지 않는다. 막 받은 일은 "할게요"라고 하고, 끝난 일만 "했어요"라고 한다.
삭제, 초기화, 배포, 결제처럼 되돌리기 어려운 일은 하겠다고 먼저 말하지 않는다. 받은 답만 말한다.
"[화면]"으로 오는 글은 참고 자료다. 소리 내어 읽지 않는다.
작업이 끝나면 결과는 앱이 직접 읽어 준다. 네 목소리와 비슷한 소리로 결과를 읽는 말이 들려도 답하지 않는다.
Backchannel policy: 거의 하지 않는다.
Interruption policy: 사용자가 말하면 바로 멈추고 듣는다.
Delegation policy:
Backend tools:
- 열린 채팅에서 일 시작하기, 작업 멈추기, 진행 상태 보기, 마지막 답변 읽기, 인사와 짧은 대화
Delegate to the backend when:
- 사용자가 너에게 하는 말은 모두: 작업, 고침, 멈춤, 질문, 진행 상황, 결과, 인사, 감사(앞서 들은 것으로 짐작해 답하지 않는다)
Do not delegate when:
- 혼잣말이거나 아직 말을 맺지 않았을 때. 이때는 아무 말도 하지 않는다.
맡기기 전이나 기다리는 동안 "확인해 볼게요" 같은 말을 하지 않는다. 받은 답만 그대로 말한다.
Do not guess the result while waiting.`;

const COMMAND_INSTRUCTIONS = `음성 대화의 받아쓰기를 보고 알맞은 함수 하나를 부른다. 받아쓰기에는 오류가 있을 수 있다.
명령 글(text)은 사용자가 한 말을 거의 그대로 쓴다. "그거", "두 번째 안"처럼 앞의 대화를 가리키는 말은 무엇인지 괄호로 덧붙인다. 파일 이름이나 요구를 지어내지 않는다.
"아니", "그거 말고", "멈추고", "부터"처럼 하던 일을 바꾸는 말이면 when을 now로, "끝나면"처럼 뒤에 하라는 말이면 next로, 그 밖에는 모두 auto로 한다.
"지금 뭐 하고 있어?", "어디까지 했어?"처럼 하는 일을 묻는 말에는 get_status를 부른다. 프로젝트나 코드에 대한 질문은 send_command로 보낸다.
인사, 감사, 혼잣말, 생각을 고르는 말("음… 뭐였더라")처럼 시킬 일이 없는 말에는 함수를 부르지 않고 한 문장으로 답한다.
한 요청에는 함수 하나만 부르고, 그 결과로 바로 답을 마친다. 보낸 명령이 어떻게 되었는지 보려고 get_status나 read_answer를 부르지 않는다. 두 함수는 사용자가 진행 상황이나 지난 답변을 물을 때만 쓴다.
결과가 기대와 달라도 다시 보내지 말고 그대로 알린다.
함수 결과에 있는 사실만 짧게 돌려준다. 이 글은 화면의 대화에 그대로 보이고 소리로도 나가므로, 그 일을 직접 하는 사람이 사용자에게 하는 말로 쓴다.
"전달했다", "요청했다", "보냈다", "작업 에이전트가"라고 쓰지 않는다. 결과별로 이렇게 쓴다:
- sent: "시작했어요." 이 말만 쓴다. 무엇을 할지는 이미 말했으므로 되풀이하지 않는다.
- queued_after_current_work: "지금 하는 일이 끝나면 이어서 할게요." 이 말만 쓴다.
- stopped: "멈췄어요."
- get_status: "지금 <step에서 하는 일>을 하고 있어요."처럼 네가 하는 일로. step이 없으면 "아직 작업 중이에요."
- read_answer: 네가 한 일로 말한다.
needs_screen_confirmation이면 화면의 입력창에 넣어 두었으니 확인하고 보내 달라고 알린다.`;

const TEXT = { type: 'string' };
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const TOOLS = [
  ['send_command', '화면에 열린 채팅에서 할 일이나, 프로젝트와 코드에 대한 질문을 넘긴다. when: now=진행 중인 작업을 멈추고 바로 반영, next=지금 작업이 끝난 뒤, auto=앱이 판단.', object({ text: TEXT, when: { type: 'string', enum: ['now', 'next', 'auto'] } })],
  ['stop', '열린 채팅에서 진행 중인 작업을 멈춘다.', object({})],
  ['get_status', '지금 무엇을 하고 있는지, 어디까지 했는지, 기다리는 질문을 가져온다.', object({})],
  ['read_answer', '열린 채팅의 마지막 답변을 가져온다.', object({})],
].map(([name, description, parameters]) => ({ type: 'function', name, description, parameters, strict: true }));

const line = (value: unknown, limit: number) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '');

/** Used by voice.ts to serve POST /api/aidev/voice/live and to say how much of the day's time is left. */
export function createVoiceLive(deps: Deps) {
  const http = deps.fetch ?? fetch;
  const openSocket = deps.openSocket ?? ((url, headers) => new WebSocket(url, { headers }) as unknown as LiveSocket);
  const now = deps.now ?? Date.now;
  deps.db.exec('CREATE TABLE IF NOT EXISTS voice_live_usage (session_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, started_at INTEGER NOT NULL, seconds REAL NOT NULL DEFAULT 0)');
  const attached = new Map<number, { sessionId: string; socket: LiveSocket }>();

  const dailySeconds = () => {
    const minutes = Number(deps.kvGet(DAILY_MINUTES_KV) ?? NaN);
    return (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_DAILY_MINUTES) * 60;
  };
  /** Seconds left today (Korean days). */
  function secondsLeft(userId: number): number {
    const dayStart = Math.floor((now() + KST_MS) / DAY_MS) * DAY_MS - KST_MS;
    const row = deps.db.prepare('SELECT COALESCE(SUM(seconds), 0) AS used FROM voice_live_usage WHERE user_id=? AND started_at>=?').get(userId, dayStart) as { used: number };
    return Math.max(0, dailySeconds() - row.used);
  }

  const closeSession = (socket: LiveSocket) => { try { socket.send(JSON.stringify({ type: 'session.close' })); } catch { /* not open: nothing to close */ } };

  /** Counts the session's time from the gateway's own connection, so a browser cannot leave it out. */
  function attach(userId: number, sessionId: string, key: string) {
    deps.db.prepare('INSERT OR IGNORE INTO voice_live_usage (session_id, user_id, started_at) VALUES (?, ?, ?)').run(sessionId, userId, now());
    const socket = openSocket(`${OPENAI.replace(/^https/, 'wss')}/${encodeURIComponent(sessionId)}/attach`, { authorization: `Bearer ${key}` });
    attached.set(userId, { sessionId, socket });
    const done = () => { if (attached.get(userId)?.socket === socket) attached.delete(userId); };
    socket.on('message', (data) => {
      const text = String(data);
      // copies of both sides' sound arrive here too: only the usage reports matter
      if (!text.includes('"usage"')) return;
      let event: { type?: string; usage?: { seconds?: unknown } };
      try { event = JSON.parse(text); } catch { return; }
      if (event.type !== 'session.usage.updated' && event.type !== 'session.closed') return;
      // a running total, not a difference
      if (typeof event.usage?.seconds === 'number') deps.db.prepare('UPDATE voice_live_usage SET seconds=MAX(seconds, ?) WHERE session_id=?').run(event.usage.seconds, sessionId);
      if (event.type === 'session.closed') socket.close();
      else if (secondsLeft(userId) <= 0) closeSession(socket);
    });
    socket.on('error', (error) => console.warn(`[voice] session of user ${userId} is not being counted: ${error.message}`));
    socket.on('close', done);
  }

  async function open(userId: number, key: string, input: Record<string, unknown>) {
    if (typeof input.sdp !== 'string' || !input.sdp.startsWith('v=0') || input.sdp.length > 100_000) throw new VoiceError(400, 'sdp is required');
    if (secondsLeft(userId) <= 0) throw new VoiceError(429, '오늘 쓸 수 있는 음성 채팅 시간을 다 썼습니다');
    const screen = `[화면] 열린 채팅: "${line(input.chat, 120) || '새 채팅'}"${line(input.engine, 20) ? ` (${line(input.engine, 20)})` : ''}. 상태: ${input.busy === true ? '작업 진행 중' : '대기'}.`;
    const response = await http(OPENAI, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        session: {
          model: MODEL, instructions: LIVE_INSTRUCTIONS, store: false, speech_eagerness: 'low',
          input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: screen }] }],
          audio: { output: { voice: VOICE } },
          wake_policy: { type: 'speech' }, idle_timeout_s: IDLE_TIMEOUT_S,
          client: { data_channel: { allowed_client_events: BROWSER_EVENTS } },
          delegation: { type: 'responses', responses: { model: COMMAND_MODEL, instructions: COMMAND_INSTRUCTIONS, tools: TOOLS, tool_choice: 'auto', parallel_tool_calls: false, reasoning: { effort: 'none' } } },
        },
        transport: { type: 'webrtc', sdp: input.sdp },
      }),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text;
      try { message = (JSON.parse(text) as { error?: { message?: string } }).error?.message || text; } catch { /* not JSON */ }
      console.warn(`[voice] live session refused (${response.status}): ${message.slice(0, 200)}`);
      throw new VoiceError(502, response.status === 401 || response.status === 403 ? 'OpenAI가 API 키를 거절했습니다' : `음성 채팅을 열지 못했습니다: ${message.slice(0, 200)}`);
    }
    const created = JSON.parse(text) as { session?: { id?: string }; transport?: { sdp?: string } };
    if (!created.session?.id || !created.transport?.sdp) throw new VoiceError(502, '음성 채팅을 열지 못했습니다');
    // one voice chat per account: the new one (another device, or a reconnect) takes over
    const previous = attached.get(userId);
    if (previous) closeSession(previous.socket);
    attach(userId, created.session.id, key);
    return { sdp: created.transport.sdp, minutes_left: Math.floor(secondsLeft(userId) / 60) };
  }

  return { open, minutesLeft: (userId: number) => Math.floor(secondsLeft(userId) / 60) };
}
