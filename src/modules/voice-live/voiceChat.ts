import { voiceId, voicePlayer } from '@/modules/chat-core';
import { api } from '@/shared/api';
import { LiveSession } from '@/modules/voice-live/liveSession';
import { answerToLastCommand, correctsRunningWork, currentStep, isRiskyCommand, plainAnswer, spokenKey, spokenSummary } from '@/modules/voice-live/utils/spokenCommands';
import type { SpokenMessage, VoiceChatHost, VoiceChatSnapshot } from '@/shared/types';
import { openMicrophone, warnWhenSilent } from '@/shared/utils';

const SPOKEN_REPLIES_KEY = 'aidev.voiceChat.spokenReplies';
// The user's words closer together than this, with no reply in between, are one message.
const SAME_MESSAGE_MS = 8_000;
// A reply comes as finished text. Its spoken words are shown only when none has come this long after the voice began:
// soon when it answered by itself, later when finished text is on its way.
const REPLY_TEXT_MS = 2_000;
const HANDLED_REPLY_TEXT_MS = 10_000;
// Kept with the conversation this long after the last change: soon with a reply, later while one (or a command) may follow.
const KEEP_REPLY_MS = 1_000;
const KEEP_WORDS_MS = 8_000;
// A command must follow the user's own words; anything later is the model acting by itself.
const HEARD_WITHIN_MS = 45_000;
const REPEAT_MS = 20_000;
// Every call must be answered within about five seconds, so an earlier send may take this long to clear.
const SEND_WAIT_MS = 4_000;
// The live voice is waited for before an answer is read aloud: it pauses this long between sentences, and starts this
// long after the user's last words, after taking them on and after its reply arrived as text (measured 12-24).
const PAUSE_MS = 1_200;
const TAKES_ON_MS = 3_000;
const REPLIES_MS = 4_000;
const STARTS_TO_SPEAK_MS = 2_500;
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

const KEPT_AT_ONCE = 20;
const newId = () => `voice_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const readSpokenReplies = () => { try { return localStorage.getItem(SPOKEN_REPLIES_KEY) === '1'; } catch { return false; } };
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** What the user said and what the voice said back, in the chat that was open. */
type Exchange = {
  chatId: string | null;
  words: SpokenMessage;
  reply: SpokenMessage | null;
  /** the reply piece by piece as it is spoken, for when no finished text comes */
  spoken: string;
  /** finished text or a command is on its way */
  handled: boolean;
  /** false while the words are only the reading aloud, heard back by the microphone */
  shown: boolean;
  /** something in it is newer than what was last kept */
  changed: boolean;
};

/**
 * The app's one voice chat. It lives outside React so it goes on while another chat opens; the open chat attaches
 * itself as the host (useVoiceChat). Spoken commands go to that chat, and what is said shows and stays in its
 * conversation.
 */
class VoiceChat {
  private snapshot: VoiceChatSnapshot = { phase: 'off', standby: false, micBlocked: false, spokenReplies: readSpokenReplies(), unplaced: [], notice: null };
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
  private exchange: Exchange | null = null;
  // said, but not yet kept with the conversation on the server
  private unkept: Array<{ chatId: string; message: SpokenMessage }> = [];
  private keepTimer: ReturnType<typeof setTimeout> | undefined;
  private heardAt = 0;
  // until then the live voice may speak, or still be speaking
  private liveVoiceUntil = 0;
  private lastCommand = { key: '', at: 0 };
  // the answer being read aloud, to stop it and to know it when the microphone hears it
  private reading: string | null = null;
  // the live voice is silenced while an answer is read: one voice at a time
  private hushed = false;

  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly getSnapshot = () => this.snapshot;

  /** Call from a click: browsers give the microphone and sound only to a user's action. */
  readonly start = async () => {
    if (this.snapshot.phase !== 'off') return;
    const run = ++this.run;
    this.set({ phase: 'connecting', standby: false, micBlocked: false, unplaced: [], notice: null });
    this.lastCommand = { key: '', at: 0 };
    this.heardAt = 0;
    this.liveVoiceUntil = 0;
    voicePlayer.unlock();
    const speaker = new Audio();
    this.speaker = speaker;
    this.applySound();
    try {
      const microphone = await openMicrophone();
      if (run !== this.run) { microphone.getTracks().forEach((track) => track.stop()); return; }
      this.microphone = microphone;
      // blocked while it was still connecting
      this.applyMicBlock();
      const session = new LiveSession(microphone, speaker, {
        onHeard: (piece) => { if (run === this.run) this.heard(piece); },
        onHandled: () => { if (run === this.run) { this.expectLiveVoice(REPLIES_MS); if (this.exchange) this.exchange.handled = true; } },
        onReply: (text) => { if (run === this.run) { this.expectLiveVoice(STARTS_TO_SPEAK_MS); this.reply(text); } },
        onSaid: (piece) => { if (run === this.run) this.said(piece); },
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
    this.settle();
    this.session?.close();
    this.session = null;
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.microphone = null;
    if (this.speaker) { this.speaker.pause(); this.speaker.srcObject = null; }
    this.speaker = null;
    this.set({ phase: 'off', standby: false, micBlocked: false, unplaced: [], notice: notice ?? null });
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
    if (!spokenReplies) this.stopReading();
    this.applySound();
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
    // a new chat getting its id from its first command is the same chat
    const sameChat = next.chatId === this.hostChatId || (this.hostChatId === null && [previous, next].some((chat) => chat?.sending || chat?.busy));
    this.hostChatId = next.chatId;
    if (!sameChat) {
      this.settle();
      this.set({ unplaced: [] });
      this.session?.note('screen', `[화면] 열린 채팅이 "${next.title}"(${next.engine})로 바뀌었다. 이제 명령은 이 채팅으로 간다.`);
      return;
    }
    if (next.chatId && this.snapshot.unplaced.length) this.placeIn(next.chatId);
    if (next.waiting && next.waiting !== previous?.waiting) this.tell(`${next.waiting} 화면에서 확인해 주세요.`);
    if (previous?.busy && !next.busy) void this.reportAnswer(next.chatId, this.run);
  }

  private set(patch: Partial<VoiceChatSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  private applyMicBlock() {
    this.microphone?.getAudioTracks().forEach((track) => { track.enabled = !this.snapshot.micBlocked; });
  }

  private applySound() {
    if (this.speaker) this.speaker.muted = !this.snapshot.spokenReplies || this.hushed;
  }

  // ---- what was said ----

  private heard(piece: string) {
    const now = Date.now();
    const current = this.exchange;
    const goesOn = current !== null && !current.reply && !current.words.sent && now - this.heardAt < SAME_MESSAGE_MS;
    this.heardAt = now;
    this.expectLiveVoice(TAKES_ON_MS);
    if (this.snapshot.notice) this.set({ notice: null });
    if (goesOn) current.words = { ...current.words, content: current.words.content + piece };
    else {
      this.settle();
      this.exchange = { chatId: this.hostChatId, words: { id: newId(), role: 'user', content: piece.trimStart(), at: now }, reply: null, spoken: '', handled: false, shown: false, changed: false };
    }
    // the user speaks over the reading: it stops — unless the microphone only hears the reading itself
    if (this.isReadingEcho(this.lastWords())) return;
    if (this.reading) this.stopReading();
    this.exchange!.shown = true;
    this.exchange!.changed = true;
    this.show(this.exchange!.words);
    this.keepLater(KEEP_WORDS_MS);
  }

  /** The reply is finished text: it shows whole, whatever the voice has said of it so far. */
  private reply(text: string) {
    const { exchange } = this;
    // a command that went out is answered by the agent; the voice's "보냈습니다" would only repeat what the chat shows
    if (!exchange?.shown || !text || exchange.words.sent) return;
    exchange.reply = { id: exchange.reply?.id ?? newId(), role: 'assistant', content: text, at: exchange.reply?.at ?? Math.max(Date.now(), exchange.words.at + 1) };
    exchange.changed = true;
    this.show(exchange.reply);
    this.keepLater(KEEP_REPLY_MS);
  }

  /** The voice's own words count only when it answered by itself, with no finished text. */
  private said(piece: string) {
    this.expectLiveVoice(PAUSE_MS);
    const { exchange } = this;
    if (!exchange || (exchange.reply && exchange.reply.content !== exchange.spoken.trim())) return;
    if (!exchange.spoken) {
      const showSpoken = () => { if (this.exchange === exchange && !exchange.reply) this.reply(exchange.spoken.trim()); };
      setTimeout(() => { if (!exchange.handled) showSpoken(); }, REPLY_TEXT_MS);
      setTimeout(showSpoken, HANDLED_REPLY_TEXT_MS);
    }
    exchange.spoken += piece;
    if (exchange.reply) this.reply(exchange.spoken.trim());
  }

  private lastWords(): string {
    return this.exchange?.words.content ?? '';
  }

  /** The words became a command: the chat shows that instead, at once in its queue or when it has gone out. */
  private handOver(queued: boolean) {
    const { exchange } = this;
    if (!exchange) return;
    clearTimeout(this.keepTimer);
    exchange.words = { ...exchange.words, sent: true };
    this.unkept = this.unkept.filter(({ message }) => message.id !== exchange.words.id);
    if (queued) this.hide(exchange.words.id);
    else this.show(exchange.words);
  }

  private show(message: SpokenMessage) {
    const chatId = this.exchange?.chatId ?? null;
    if (chatId === null) this.set({ unplaced: [...this.snapshot.unplaced.filter((held) => held.id !== message.id), message] });
    else if (this.host && chatId === this.hostChatId) this.host.showSpoken(message);
  }

  private hide(id: string) {
    this.set({ unplaced: this.snapshot.unplaced.filter((message) => message.id !== id) });
    if (this.exchange?.chatId === this.hostChatId) this.host?.hideSpoken(id);
  }

  /** The new chat got its conversation: what was said before it moves there. */
  private placeIn(chatId: string) {
    const { unplaced } = this.snapshot;
    this.set({ unplaced: [] });
    if (this.exchange?.chatId === null) this.exchange.chatId = chatId;
    const current = [this.exchange?.words.id, this.exchange?.reply?.id];
    for (const message of unplaced) {
      this.host?.showSpoken(message);
      if (!message.sent && !current.includes(message.id)) this.unkept.push({ chatId, message });
    }
    this.keepLater(KEEP_REPLY_MS);
  }

  // ---- keeping it with the conversation ----

  private keepLater(ms: number) {
    clearTimeout(this.keepTimer);
    this.keepTimer = setTimeout(() => this.keep(), ms);
  }

  /** The exchange is over: another one begins, another chat opens or the voice chat ends. */
  private settle() {
    // over before its spoken words were shown
    const { exchange } = this;
    if (exchange?.spoken && !exchange.reply && !exchange.handled) this.reply(exchange.spoken.trim());
    this.keep();
    this.exchange = null;
  }

  private keep() {
    clearTimeout(this.keepTimer);
    const { exchange } = this;
    if (exchange?.changed && !exchange.words.sent && exchange.chatId !== null) {
      const { chatId } = exchange;
      exchange.changed = false;
      const messages = [exchange.words, exchange.reply].filter((message): message is SpokenMessage => Boolean(message?.content.trim()));
      this.unkept = [...this.unkept.filter(({ message }) => !messages.some(({ id }) => id === message.id)), ...messages.map((message) => ({ chatId, message }))];
    }
    for (const chatId of new Set(this.unkept.map((item) => item.chatId))) {
      const items = this.unkept.filter((item) => item.chatId === chatId).slice(0, KEPT_AT_ONCE);
      void api.providers.saveVoiceMessages(chatId, items.map(({ message: { id, role, content, at } }) => ({ id, role, content, at })))
        .then((response) => {
          // refused (the chat is gone): trying again would not help
          if (!response.ok && response.status < 500) console.warn(`[voice chat] what was said was not kept: ${response.status}`);
          else if (!response.ok) throw new Error(String(response.status));
          this.unkept = this.unkept.filter((item) => !items.includes(item));
        })
        .catch(() => this.keepLater(KEEP_WORDS_MS));
    }
  }

  private isReadingEcho(text: string): boolean {
    const key = spokenKey(text);
    return this.reading !== null && key.length > 0 && spokenKey(this.reading).includes(key);
  }

  // ---- what the voice asks the app to do ----

  private async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.expectLiveVoice(REPLIES_MS);
    const { host } = this;
    if (!host) return { result: 'no_open_chat', tell_user: '화면에서 채팅을 먼저 열어야 한다' };
    const where = { chat: host.title, engine: host.engine };
    // whether the words stay as they are or become a command is being decided
    clearTimeout(this.keepTimer);
    switch (name) {
      case 'send_command': return { ...(await this.sendCommand(String(args.text ?? '').trim(), String(args.when ?? 'auto'))), ...where };
      case 'stop':
        if (!host.busy) return { result: 'nothing_running', ...where };
        host.stop();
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
    // one command for what was said once: the model may take its own "네, 요청할게요" for another
    if (this.exchange?.words.sent) return { result: 'already_sent' };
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
      return { result: 'needs_screen_confirmation', reason: held };
    }
    const interrupts = when === 'now' || (when !== 'next' && correctsRunningWork(text));
    const how = !host.busy ? 'send' : interrupts ? 'interrupt' : 'queue';
    host.send(text, how);
    this.handOver(how === 'queue');
    return { result: how === 'queue' ? 'queued_after_current_work' : 'sent' };
  }

  // ---- what the app tells the user ----

  private async reportAnswer(chatId: string | null, run: number) {
    await wait(ANSWER_SETTLE_MS);
    const { host } = this;
    if (run !== this.run || !host || host.busy || host.chatId !== chatId) return;
    const answer = answerToLastCommand(host.rows());
    if (!answer) return;
    // The live voice is not told: given the answer even as silent context, it said it as well (12-24). It asks for it
    // with read_answer.
    this.tell(spokenSummary(answer));
  }

  /** Reads aloud what the chat already shows, when spoken replies are on. */
  private tell(spoken: string) {
    if (this.snapshot.spokenReplies) void this.readAloud(spoken, this.run);
  }

  /** The app reads results itself: a sleeping session cannot be woken by us to say them. */
  private async readAloud(text: string, run: number) {
    this.stopReading();
    if (!text) return;
    this.reading = text;
    await this.liveVoiceQuiet(() => this.reading === text);
    if (run !== this.run || this.reading !== text) return;
    this.hushed = true;
    this.applySound();
    const id = voiceId(text);
    await new Promise<void>((resolve) => {
      const unsubscribe = voicePlayer.subscribe(() => {
        const { state, error } = voicePlayer.getSnapshot(id);
        if (state !== 'idle') return;
        unsubscribe();
        if (error && run === this.run) this.set({ notice: `소리로 읽지 못했습니다: ${error}` });
        resolve();
      });
      voicePlayer.toggle(text);
    });
    // what the live voice began meanwhile, perhaps answering the reading it heard, stays silent to its end
    await this.liveVoiceQuiet(() => this.reading === text);
    if (this.reading === text) this.stopReading();
  }

  private expectLiveVoice(ms: number) {
    this.liveVoiceUntil = Math.max(this.liveVoiceUntil, Date.now() + ms);
  }

  /** Waits until the live voice has finished, while `wanted` holds. */
  private async liveVoiceQuiet(wanted: () => boolean) {
    for (let waited = 0; waited < QUIET_WAIT_MS && wanted(); waited += 200) {
      if (this.session?.isSpeaking()) this.expectLiveVoice(PAUSE_MS);
      if (Date.now() >= this.liveVoiceUntil) return;
      await wait(200);
    }
  }

  private stopReading() {
    const { reading } = this;
    this.reading = null;
    this.hushed = false;
    this.applySound();
    // only what the voice chat plays: a message the user had read aloud goes on
    if (reading && voicePlayer.getSnapshot(voiceId(reading)).state !== 'idle') voicePlayer.stop();
  }
}

export const voiceChat = new VoiceChat();
