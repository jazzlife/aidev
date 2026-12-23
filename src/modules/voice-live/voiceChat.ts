import { voiceId, voicePlayer } from '@/modules/chat-core';
import { LiveSession } from '@/modules/voice-live/liveSession';
import { answerToLastCommand, correctsRunningWork, currentStep, isRiskyCommand, plainAnswer, spokenKey, spokenSummary } from '@/modules/voice-live/utils/spokenCommands';
import type { VoiceChatHost, VoiceChatLine, VoiceChatSnapshot } from '@/shared/types';
import { openMicrophone, warnWhenSilent } from '@/shared/utils';

const SPOKEN_REPLIES_KEY = 'aidev.voiceChat.spokenReplies';
const LINES_KEPT = 30;
// Words of one speaker closer together than this belong to one line.
const SAME_LINE_MS = 2_500;
// A command must follow the user's own words; anything later is the model acting by itself.
const HEARD_WITHIN_MS = 45_000;
const REPEAT_MS = 20_000;
// Every call must be answered within about five seconds, so an earlier send may take this long to clear.
const SEND_WAIT_MS = 4_000;
const QUIET_MS = 1_200;
const QUIET_WAIT_MS = 20_000;
// The session costs money while nobody speaks, too.
const UNUSED_MS = 10 * 60_000;
// Long enough to open another chat; a microphone must not stay on with no chat on the screen.
const NO_CHAT_MS = 20_000;
// The last words of an answer can arrive just after its end.
const ANSWER_SETTLE_MS = 400;

const END_NOTICES: Record<string, string> = {
  close_requested: '음성 채팅이 끝났습니다. 다른 기기에서 시작했거나 오늘 쓸 수 있는 시간을 다 썼습니다.',
  expired: '한 번에 쓸 수 있는 시간이 지나 음성 채팅이 끝났습니다. 다시 켜 주세요.',
  content: '안전 필터로 음성 채팅이 끝났습니다.',
};

const readSpokenReplies = () => { try { return localStorage.getItem(SPOKEN_REPLIES_KEY) === '1'; } catch { return false; } };
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * The app's one voice chat. It lives outside React so it goes on while another chat opens; the open chat attaches
 * itself as the host (useVoiceChat) and spoken commands go there.
 */
class VoiceChat {
  private snapshot: VoiceChatSnapshot = { phase: 'off', standby: false, micBlocked: false, spokenReplies: readSpokenReplies(), lines: [], notice: null };
  private readonly listeners = new Set<() => void>();
  private host: VoiceChatHost | null = null;
  private hostChatId: string | null = null;
  private session: LiveSession | null = null;
  private microphone: MediaStream | null = null;
  private speaker: HTMLAudioElement | null = null;
  // changes with every start and end, so what an earlier session left running stops
  private run = 0;
  private stopSilenceWatch: (() => void) | null = null;
  private unusedTimer: ReturnType<typeof setInterval> | undefined;
  private noChatTimer: ReturnType<typeof setTimeout> | undefined;
  private lineId = 0;
  private lineAt = 0;
  private heardAt = 0;
  private saidAt = 0;
  private lastCommand = { key: '', at: 0 };
  // the answer being read aloud, to stop it and to know it when the microphone hears it
  private reading: string | null = null;

  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly getSnapshot = () => this.snapshot;

  /** Call from a click: browsers give the microphone and sound only to a user's action. */
  readonly start = async () => {
    if (this.snapshot.phase !== 'off') return;
    const run = ++this.run;
    this.set({ phase: 'connecting', standby: false, micBlocked: false, lines: [], notice: null });
    this.lastCommand = { key: '', at: 0 };
    this.heardAt = 0;
    voicePlayer.unlock();
    const speaker = new Audio();
    speaker.muted = !this.snapshot.spokenReplies;
    this.speaker = speaker;
    try {
      const microphone = await openMicrophone();
      if (run !== this.run) { microphone.getTracks().forEach((track) => track.stop()); return; }
      this.microphone = microphone;
      // blocked while it was still connecting
      this.applyMicBlock();
      const session = new LiveSession(microphone, speaker, {
        onHeard: (piece) => { if (run === this.run) this.heard(piece); },
        onSaid: (piece) => { if (run === this.run) { this.saidAt = Date.now(); this.addWords('voice', piece); } },
        onCall: (name, args) => (run === this.run ? this.call(name, args) : Promise.resolve({ result: 'ended' })),
        onStandby: (standby) => { if (run === this.run) this.set({ standby }); },
        onEnded: (reason) => { if (run === this.run) this.end(END_NOTICES[reason] ?? '연결이 끊겨 음성 채팅이 끝났습니다. 다시 켜 주세요.'); },
      });
      this.session = session;
      await session.open({ chat: this.host?.title ?? '', engine: this.host?.engine ?? '', busy: this.host?.busy ?? false });
      if (run !== this.run) return;
      this.set({ phase: 'on' });
      const startedAt = Date.now();
      const name = microphone.getAudioTracks()[0]?.label || '이름을 알 수 없음';
      this.stopSilenceWatch = warnWhenSilent(microphone, () => { if (!this.snapshot.micBlocked) this.set({ notice: `소리가 들어오지 않습니다. 지금 마이크: ${name}` }); });
      this.unusedTimer = setInterval(() => {
        if (!this.host?.busy && Date.now() - Math.max(this.heardAt, startedAt) > UNUSED_MS) this.end('10분 동안 말씀이 없어 음성 채팅을 껐습니다.');
      }, 30_000);
    } catch (error) {
      if (run !== this.run) return;
      const { name, message } = error as { name?: string; message?: string };
      this.end(name === 'NotAllowedError' ? '마이크 권한이 꺼져 있습니다. 브라우저 설정에서 허용해 주세요.'
        : name === 'NotFoundError' ? '연결된 마이크가 없습니다.'
          : `음성 채팅을 시작하지 못했습니다: ${message || String(error)}`);
    }
  };

  /** Turns the voice chat off; `notice` says why when the user did not ask for it. */
  readonly end = (notice?: string) => {
    if (this.snapshot.phase === 'off') return;
    this.run += 1;
    clearInterval(this.unusedTimer);
    clearTimeout(this.noChatTimer);
    this.stopSilenceWatch?.();
    this.stopSilenceWatch = null;
    this.stopReading();
    this.session?.close();
    this.session = null;
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.microphone = null;
    if (this.speaker) { this.speaker.pause(); this.speaker.srcObject = null; }
    this.speaker = null;
    this.set({ phase: 'off', standby: false, micBlocked: false, notice: notice ?? null });
  };

  readonly dismissNotice = () => this.set({ notice: null });

  /** Stops sound from the microphone going out; the session goes on and answers still arrive. */
  readonly setMicBlocked = (micBlocked: boolean) => {
    this.set({ micBlocked, notice: null });
    this.applyMicBlock();
  };

  /** Whether answers are spoken; remembered on this device. */
  readonly setSpokenReplies = (spokenReplies: boolean) => {
    try { localStorage.setItem(SPOKEN_REPLIES_KEY, spokenReplies ? '1' : '0'); } catch { /* storage off: for this visit only */ }
    this.set({ spokenReplies });
    if (this.speaker) this.speaker.muted = !spokenReplies;
    if (!spokenReplies) this.stopReading();
  };

  /** The open chat, as it is after each render; null when it leaves the screen. */
  setHost(next: VoiceChatHost | null) {
    const previous = this.host;
    this.host = next;
    if (this.snapshot.phase === 'off') { this.hostChatId = next?.chatId ?? null; return; }
    clearTimeout(this.noChatTimer);
    if (!next) {
      this.noChatTimer = setTimeout(() => this.end('채팅 화면을 떠나 음성 채팅을 껐습니다.'), NO_CHAT_MS);
      return;
    }
    // a new chat getting its id is the same chat
    const sameChat = next.chatId === this.hostChatId || (previous !== null && this.hostChatId === null);
    this.hostChatId = next.chatId;
    if (!sameChat) {
      this.session?.note('screen', `[화면] 열린 채팅이 "${next.title}"(${next.engine})로 바뀌었다. 이제 명령은 이 채팅으로 간다.`);
      return;
    }
    if (next.waiting && next.waiting !== previous?.waiting) this.tell(next.waiting, `${next.waiting} 화면에서 확인해 주세요.`);
    if (previous?.busy && !next.busy) void this.reportAnswer(next.chatId, this.run);
  }

  private set(patch: Partial<VoiceChatSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  private applyMicBlock() {
    this.microphone?.getAudioTracks().forEach((track) => { track.enabled = !this.snapshot.micBlocked; });
  }

  // ---- what was said ----

  private addWords(who: 'user' | 'voice', piece: string) {
    // an app note in between does not break a sentence in two
    const last = this.snapshot.lines.filter((line) => line.who !== 'app').at(-1);
    const now = Date.now();
    const joins = last?.who === who && now - this.lineAt < SAME_LINE_MS;
    this.lineAt = now;
    if (joins) this.set({ lines: this.snapshot.lines.map((line) => (line === last ? { ...line, text: line.text + piece } : line)) });
    else if (piece.trim()) this.addLine(who, piece.trimStart());
  }

  private addLine(who: VoiceChatLine['who'], text: string) {
    this.lineId += 1;
    this.set({ lines: [...this.snapshot.lines, { id: this.lineId, who, text }].slice(-LINES_KEPT) });
  }

  private heard(piece: string) {
    this.heardAt = Date.now();
    if (this.snapshot.notice) this.set({ notice: null });
    this.addWords('user', piece);
    // the user speaks over the reading: it stops — unless the microphone only hears the reading itself
    if (this.reading && !this.isReadingEcho(this.lastWords())) this.stopReading();
  }

  private lastWords(): string {
    return this.snapshot.lines.filter((line) => line.who === 'user').at(-1)?.text ?? '';
  }

  private isReadingEcho(text: string): boolean {
    const key = spokenKey(text);
    return this.reading !== null && key.length > 0 && spokenKey(this.reading).includes(key);
  }

  // ---- what the voice asks the app to do ----

  private async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { host } = this;
    if (!host) return { result: 'no_open_chat', tell_user: '화면에서 채팅을 먼저 열어야 한다' };
    const where = { chat: host.title, engine: host.engine };
    switch (name) {
      case 'send_command': return { ...(await this.sendCommand(String(args.text ?? '').trim(), String(args.when ?? 'auto'))), ...where };
      case 'stop':
        if (!host.busy) return { result: 'nothing_running', ...where };
        host.stop();
        this.addLine('app', '작업을 멈췄습니다');
        return { result: 'stopped', ...where };
      case 'get_status': {
        const rows = host.rows();
        const last = plainAnswer(answerToLastCommand(rows)).slice(0, 300);
        return { running: host.busy || host.sending, step: host.busy ? currentStep(rows) : null, waiting_for_user: host.waiting, ...(last ? { last_words: last } : {}), ...where };
      }
      case 'read_answer': return { text: plainAnswer(answerToLastCommand(host.rows())).slice(0, 1_200) || '아직 답변이 없다', still_writing: host.busy, ...where };
      default: return { result: 'unknown_function' };
    }
  }

  private async sendCommand(text: string, when: string): Promise<Record<string, unknown>> {
    if (!text) return { result: 'empty' };
    if (Date.now() - this.heardAt > HEARD_WITHIN_MS || this.isReadingEcho(text)) return { result: 'ignored', reason: '사용자가 한 말이 아니다' };
    const key = spokenKey(text);
    if (key === this.lastCommand.key && Date.now() - this.lastCommand.at < REPEAT_MS) return { result: 'already_sent' };
    this.lastCommand = { key, at: Date.now() };

    const run = this.run;
    const chatId = this.hostChatId;
    for (let waited = 0; this.host?.sending && waited < SEND_WAIT_MS; waited += 200) await wait(200);
    const { host } = this;
    // the chat it was meant for closed, or the voice chat ended, meanwhile
    if (!host || run !== this.run || (chatId !== null && host.chatId !== chatId)) return { result: 'not_sent', reason: '그 사이 다른 채팅이 열렸다' };

    const held = host.blocked ?? (host.sending ? '앞의 명령을 아직 보내는 중입니다' : isRiskyCommand(text) || isRiskyCommand(this.lastWords()) ? '되돌리기 어려운 명령입니다' : null);
    if (held) {
      host.holdInComposer(text);
      this.addLine('app', `입력창에 넣어 두었습니다(${held}). 확인하고 보내 주세요: ${text}`);
      return { result: 'needs_screen_confirmation', reason: held };
    }
    const interrupts = when === 'now' || (when !== 'next' && correctsRunningWork(text));
    const how = !host.busy ? 'send' : interrupts ? 'interrupt' : 'queue';
    host.send(text, how);
    this.addLine('app', `${how === 'queue' ? '다음 차례로 넣었습니다' : how === 'interrupt' ? '하던 일을 멈추고 보냈습니다' : '보냈습니다'}: ${text}`);
    return { result: how === 'queue' ? 'queued_after_current_work' : 'sent' };
  }

  // ---- what the app tells the user ----

  private async reportAnswer(chatId: string | null, run: number) {
    await wait(ANSWER_SETTLE_MS);
    const { host } = this;
    if (run !== this.run || !host || host.busy || host.chatId !== chatId) return;
    const answer = answerToLastCommand(host.rows());
    if (!answer) return;
    this.session?.note('answer', `[작업 결과] ${plainAnswer(answer)}`);
    this.tell('작업이 끝났습니다', spokenSummary(answer));
  }

  /** One line in the panel, read aloud too when spoken replies are on. */
  private tell(title: string, spoken: string) {
    this.addLine('app', spoken.startsWith(title) ? spoken : `${title}: ${spoken}`);
    if (this.snapshot.spokenReplies && spoken) void this.readAloud(spoken, this.run);
  }

  /** The app reads results itself: a sleeping session cannot be woken by us to say them. */
  private async readAloud(text: string, run: number) {
    this.stopReading();
    this.reading = text;
    for (let waited = 0; Date.now() - Math.max(this.saidAt, this.heardAt) < QUIET_MS && waited < QUIET_WAIT_MS; waited += 200) await wait(200);
    if (run !== this.run || this.reading !== text || !this.snapshot.spokenReplies) return;
    const id = voiceId(text);
    const unsubscribe = voicePlayer.subscribe(() => {
      const { state, error } = voicePlayer.getSnapshot(id);
      if (state !== 'idle') return;
      unsubscribe();
      if (this.reading === text) this.reading = null;
      if (error && run === this.run) this.set({ notice: `소리로 읽지 못했습니다: ${error}` });
    });
    voicePlayer.toggle(text);
  }

  private stopReading() {
    const { reading } = this;
    this.reading = null;
    // only what the voice chat plays: a message the user had read aloud goes on
    if (reading && voicePlayer.getSnapshot(voiceId(reading)).state !== 'idle') voicePlayer.stop();
  }
}

export const voiceChat = new VoiceChat();
