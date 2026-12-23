import { api } from '@/shared/api';

/** What the open chat looks like when the session starts; the gateway puts it in the session's first context. */
type LiveSessionContext = { chat: string; engine: string; busy: boolean };

type LiveSessionHandlers = {
  /** the user's words, piece by piece */
  onHeard: (piece: string) => void;
  /** the voice handed the words on, so a finished reply or a call follows */
  onHandled: () => void;
  /** a finished reply as text, whole and about two seconds before the voice starts to say it */
  onReply: (text: string) => void;
  /** the voice's words, piece by piece at speaking pace (also while its sound is muted) */
  onSaid: (piece: string) => void;
  /** a function the voice calls; its result goes back to it */
  onCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onStandby: (paused: boolean) => void;
  /** the session is over, not by close() */
  onEnded: (reason: string) => void;
};

/** The events of the data channel this app reads (docs: GPT-Live server events). */
type LiveEvent = {
  type?: string;
  delta?: string;
  reason?: string;
  error?: { message?: string };
  event?: { type?: string; item?: { type?: string; name?: string; arguments?: string; call_id?: string; content?: Array<{ text?: string }> } };
};

const START_TIMEOUT_MS = 15_000;
// The offer must carry the browser's addresses. The useful ones arrive at once; a slow network interface may never finish.
const GATHER_TIMEOUT_MS = 1_500;
// The service allows 500 tokens; Korean takes about one per character.
const NOTE_LENGTH = 450;
const SPEAKING_LEVEL = 0.005;
// Without it the model went on checking the command it had just sent, call after call, before it answered (12-24).
const AFTER_RESULT = '이 결과만 사용자에게 한 문장으로 알리고 끝낸다. 함수를 더 부르지 않는다.';

/**
 * One voice session, straight between this browser and OpenAI over WebRTC; the gateway opens it and sets its rules.
 * Used by VoiceChat, which decides what to do with the words and calls.
 */
export class LiveSession {
  private readonly peer = new RTCPeerConnection();
  private readonly channel = this.peer.createDataChannel('oai-events');
  private readonly answered = new Set<string>();
  private paused = false;
  private over = false;
  // The latest note per topic, kept while the session sleeps: what is added then piles up and is said at once on waking.
  private readonly heldNotes = new Map<string, string>();

  constructor(private readonly microphone: MediaStream, private readonly speaker: HTMLAudioElement, private readonly handlers: LiveSessionHandlers) {
    this.peer.addEventListener('track', (event) => {
      this.speaker.srcObject = new MediaStream([event.track]);
      void this.speaker.play().catch(() => { /* muted, or the browser asks for a tap: the words still show */ });
    });
    this.peer.addEventListener('connectionstatechange', () => {
      if (this.peer.connectionState === 'failed') this.finish('connection_lost');
    });
    this.channel.addEventListener('close', () => this.finish('connection_lost'));
    for (const track of microphone.getAudioTracks()) this.peer.addTrack(track, microphone);
  }

  /** Resolves once the session hears the user. */
  async open(context: LiveSessionContext): Promise<void> {
    await this.peer.setLocalDescription(await this.peer.createOffer());
    if (this.peer.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, GATHER_TIMEOUT_MS);
        this.peer.addEventListener('icegatheringstatechange', () => {
          if (this.peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
        });
      });
    }
    const started = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('음성 서버가 응답하지 않습니다')), START_TIMEOUT_MS);
      this.channel.addEventListener('message', (message) => {
        const event = JSON.parse(String(message.data)) as LiveEvent;
        if (event.type === 'session.started') { clearTimeout(timer); resolve(); }
        this.handle(event);
      });
    });
    // a failure below leaves this promise behind; its own timeout must not surface as an unhandled error
    started.catch(() => {});
    const response = await api.serverVoice.openLive({ sdp: this.peer.localDescription!.sdp, ...context });
    const body = await response.json().catch(() => ({})) as { sdp?: string; error?: string };
    if (!response.ok || !body.sdp) throw new Error(body.error || `음성 채팅을 열지 못했습니다 (${response.status})`);
    if (this.over) return;
    await this.peer.setRemoteDescription({ type: 'answer', sdp: body.sdp });
    await started;
  }

  /** Tells the voice something without having it speak. */
  note(topic: string, text: string) {
    if (this.paused) { this.heldNotes.set(topic, text); return; }
    this.send({ type: 'session.thinking.append', delegation_id: null, content: text.slice(0, NOTE_LENGTH) });
  }

  /** Whether its voice is sounding right now. Its words cannot tell: they arrive seconds ahead of the sound (12-24). */
  isSpeaking(): boolean {
    return this.peer.getReceivers().some((receiver) => (receiver.getSynchronizationSources()[0]?.audioLevel ?? 0) > SPEAKING_LEVEL);
  }

  /** Ends the session. The microphone and the speaker belong to the caller. */
  close() {
    if (this.over) return;
    this.over = true;
    this.send({ type: 'session.close' });
    // the closing message needs a moment to leave; the service ends the session by itself if it does not arrive
    setTimeout(() => this.peer.close(), 500);
  }

  private send(event: Record<string, unknown>) {
    if (this.channel.readyState === 'open') this.channel.send(JSON.stringify(event));
  }

  private finish(reason: string) {
    if (this.over) return;
    this.over = true;
    this.peer.close();
    this.handlers.onEnded(reason);
  }

  private handle(event: LiveEvent) {
    switch (event.type) {
      case 'session.input_transcript.delta': if (event.delta) this.handlers.onHeard(event.delta); break;
      case 'session.output_transcript.delta': if (event.delta) this.handlers.onSaid(event.delta); break;
      case 'session.delegation.created': this.handlers.onHandled(); break;
      case 'session.paused': this.paused = true; this.handlers.onStandby(true); break;
      case 'session.resumed':
        this.paused = false;
        this.handlers.onStandby(false);
        for (const [topic, text] of this.heldNotes) this.note(topic, text);
        this.heldNotes.clear();
        break;
      case 'session.closed': this.finish(event.reason ?? 'closed'); break;
      case 'error': console.warn('[voice chat]', event.error?.message); break;
      case 'response.event': {
        const item = event.event?.type === 'response.output_item.done' ? event.event.item : undefined;
        if (item?.type === 'function_call' && item.name && item.call_id) void this.answer(item.name, item.arguments, item.call_id);
        if (item?.type === 'message') this.handlers.onReply((item.content ?? []).map((part) => part.text ?? '').join('').trim());
        break;
      }
      default:
    }
  }

  /** Every call gets exactly one result: the voice cannot go on without it. */
  private async answer(name: string, rawArgs: string | undefined, callId: string) {
    if (this.answered.has(callId)) return;
    this.answered.add(callId);
    let result: Record<string, unknown>;
    try {
      result = await this.handlers.onCall(name, JSON.parse(rawArgs || '{}') as Record<string, unknown>);
    } catch (error) {
      result = { result: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
    this.send({ type: 'response.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify({ ...result, then: AFTER_RESULT }) } });
    this.send({ type: 'response.create' });
  }
}
