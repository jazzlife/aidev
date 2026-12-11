import { decide } from './laya-questions.js';
import type { LayaClient } from './laya.js';
import type { Push } from './push.js';
import type { openStore } from './store.js';

/**
 * C-06 `notify.level` (IMPLEMENTATION-PLAN §3.10/§3.11): what a user's runtime reports (a run finished, failed,
 * needs approval …) and how loudly the phone hears about it — Laya decides 0 quiet / 1 badge / 2 push
 * (fallback 1). A run blocked on approval always pushes; while one of the user's apps is open the news is
 * already on screen, so it stays a badge. Badges are kept per session until that session is opened.
 */
type Store = ReturnType<typeof openStore>;
export type NotifyEvent = { code: string; sessionId: string | null; sessionName: string | null; provider: string | null; detail: string | null; /** where the push opens (default: the session) */ url?: string };

const PROVIDER_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode' };

/** The Korean line shown on the phone for a runtime event code. */
export function describeEvent(e: NotifyEvent) {
  const who = PROVIDER_LABEL[e.provider ?? ''] ?? 'Agent';
  switch (e.code) {
    case 'run.stopped': return e.detail && e.detail !== 'completed' ? `${who}: 실행이 멈췄습니다 (${e.detail})` : `${who}: 작업이 끝났습니다`;
    case 'run.failed': return `${who}: 실행 실패${e.detail ? ` — ${e.detail}` : ''}`;
    case 'run.background_completed': return `${who}: 백그라운드 작업이 끝났습니다`;
    case 'permission.required': return `${who}: 승인이 필요합니다${e.detail ? ` (${e.detail})` : ''}`;
    case 'agent.notification': return `${who}: ${e.detail ?? '새 알림'}`;
    case 'agent.proposal': return e.detail ?? '새 전문 agent를 만들 수 있습니다';
    case 'agent.created': return e.detail ?? '새 전문 agent를 만들었습니다';
    case 'agent.design_failed': return e.detail ?? '새 전문 agent를 만들지 못했습니다';
    case 'run.verify_failed': return `검증 실패: 작업자의 보고가 실제와 다릅니다${e.detail ? ` — ${e.detail}` : ''}`;
    // orchestration (ORCHESTRATION-PLAN §7): a usage limit paused a chat's work; the runtime resumes it when the limit lifts
    case 'delegate.paused': return `일시정지: ${e.detail ?? '사용량 한도'} — 한도가 풀리면 자동으로 이어 갑니다`;
    case 'delegate.resumed': return `재개: ${e.detail ?? '사용량 한도가 풀려 작업을 이어 갑니다'}`;
    case 'delegate.expired': return `일시정지 만료: ${e.detail ?? '한도가 풀리지 않아 작업을 멈췄습니다'}`;
    case 'delegate.dropped': return `자동 재개 실패: ${e.detail ?? '멈춘 작업을 이어 가지 못했습니다'}`;
    // a runtime restart (a deploy, or a crash) cut a chat's live turn or its background work
    case 'run.cut': return `${who}: ${e.detail ?? '서버가 다시 시작되며 진행 중이던 작업이 끊겼습니다'}`;
    default: return `${who}: ${e.detail ?? e.code}`;
  }
}

export function createNotifier(deps: { store: Store; laya: LayaClient; push: Push; isOnline: (userId: number) => boolean }) {
  return {
    async handle(userId: number, event: NotifyEvent) {
      const body = describeEvent(event);
      const online = deps.isOnline(userId);
      const judged = await decide(deps.laya, 'notify.level', { state: { event: event.code, message: body, session: event.sessionName, app_open: online } });
      deps.store.logKindDecision({ userId, kind: judged.kind, command: body, answer: judged.answer, confidence: judged.confidence, probabilities: judged.probabilities, latencyMs: judged.latency_ms, device: judged.device, fallback: judged.fallback });
      let level = Math.max(0, Math.min(2, Math.round(Number(judged.answer) || 0)));
      if (event.code === 'permission.required') level = 2;   // the run waits until someone answers
      if (online) level = Math.min(level, 1);                 // an open app already shows it
      const title = event.sessionName || 'NadoVibe';
      if (level >= 1 && event.sessionId) deps.store.markUnread(userId, { sessionId: event.sessionId, level, code: event.code, title, body });
      let pushed = 0;
      if (level >= 2) {
        const url = event.url ?? (event.sessionId ? `/m/session/${encodeURIComponent(event.sessionId)}` : '/m/');
        pushed = (await deps.push.sendToUser(userId, { title, body, url, tag: `session-${event.sessionId ?? 'none'}` }).catch(() => ({ delivered: 0 }))).delivered ?? 0;
      }
      console.log(`[notify] user ${userId} ${event.code} → level ${level}${judged.fallback ? ' (fallback)' : ''}${online ? ' app open' : ''}${pushed ? ` pushed ${pushed}` : ''}`);
      return { level, online, pushed, fallback: judged.fallback };
    },
  };
}
export type Notifier = ReturnType<typeof createNotifier>;
