import { useState } from 'react';
import { House, Monitor, Sparkles, Workflow } from 'lucide-react';

import { chatRouteOf, useRoutingState, routingStore, aidevApi, claudeAuth, policyNote, useChatLastRun, useChatOrchestration, useClaudeAuth, useTargetChoice } from '@/modules/aidev-router';
import { useTargetOrder } from '@/shared/hooks/useTargetOrder';
import { AIDEV_ENGINES, ENGINE_LABELS } from '@/shared/constants';
import { ClaudeLoginSheet } from '@m/components/ClaudeLoginSheet';
import { BottomSheet } from '@m/components/BottomSheet';
import { ChatEffortCapControl } from '@m/components/EffortCapControl';
import { useGo } from '@m/lib/nav';

const DEPTH_LABEL = ['즉답', '한 파일', '기능', '심층', '설계'];

/**
 * Used by ChatScreen: one collapsed chip summarising this chat's last routing decision; tapping opens the detail sheet.
 * A new chat of an account allowed to orchestrate has the orchestration switch in front of it, until its first command is
 * routed (2026-12-26: inside the sheet nobody found it).
 */
export function RouterChip({ sessionId = null }: { sessionId?: string | null }) {
  const state = useRoutingState();
  const [open, setOpen] = useState(false);
  const go = useGo();
  const auth = useClaudeAuth();
  // this chat's own last route: another chat's never shows here
  const chatRoute = chatRouteOf(state, sessionId);
  const last = chatRoute?.route ?? null;
  // F-08: the PC this chat's remote work goes to (pin / automatic)
  const targetChoice = useTargetChoice(sessionId);
  const tv = targetChoice.view;
  const { sort } = useTargetOrder();
  // orchestration: a new chat's toggle, or an orchestration chat's badge — read here (always mounted, unlike the sheet) so
  // the chat screen knows an orchestration chat from its settings too
  const orchestration = useChatOrchestration(sessionId);
  // what the chat ran on last (gateway record): the chip's label until this page routes the chat (after a reload)
  const lastRun = useChatLastRun(sessionId);
  // expired (from a route or the runtime) or due within 30 days: a tappable login notice above the chip
  const needsLogin = (last?.plan.engine_error && last.plan.engine === 'claude') || auth.expired;
  const loginNotice = needsLogin ? 'Claude 로그인 만료 · 다시 로그인' : auth.renewSoon ? `Claude 로그인 D-${auth.daysLeft} · 갱신` : null;
  if (state.mode === 'off') return <ClaudeLoginSheet />;
  const showSwitch = orchestration.allowed && !orchestration.locked;
  const label = state.busy ? '판정 중…' : last ? `${last.agent.name} · ${last.plan.engine ?? '-'} ${last.plan.model ?? ''} · D${last.scope.depth}${last.plan.target ? ` · ⇢ ${last.plan.target.name}` : ''}`
    : lastRun ? `${lastRun.agent ? `${lastRun.agent} · ` : ''}${lastRun.engine ?? '-'} ${lastRun.model ?? ''}`.trim() : showSwitch && orchestration.enabled ? '지휘자가 나눠 맡깁니다' : '자동 라우팅';
  return (
    <>
      <ClaudeLoginSheet />
      {loginNotice ? <button type="button" onClick={() => claudeAuth.openDialog()} className={`mx-3 mb-1 self-start rounded-full border px-3 h-8 text-[12px] ${needsLogin ? 'border-danger/40 text-danger' : 'border-warn/40 text-warn'}`}>{loginNotice}</button> : null}
      <div className="mx-3 mb-1 flex items-center gap-1.5">
        {showSwitch ? (
          <button type="button" role="switch" aria-checked={orchestration.enabled} disabled={state.busy} data-testid="orchestration-toggle" onClick={() => orchestration.set(!orchestration.enabled)} className={`shrink-0 flex items-center gap-1.5 rounded-full border bg-surface px-3 h-8 text-[12px] disabled:opacity-60 ${orchestration.enabled ? 'border-accent text-accent' : 'border-line text-muted'}`}>
            <Workflow size={13} />오케스트레이션
            <span aria-hidden="true" className={`w-7 h-4 rounded-full p-0.5 transition-colors ${orchestration.enabled ? 'bg-accent' : 'bg-line'}`}><span className={`block w-3 h-3 rounded-full bg-surface transition-transform ${orchestration.enabled ? 'translate-x-3' : ''}`} /></span>
          </button>
        ) : null}
        <button type="button" onClick={() => setOpen(true)} className="min-w-0 flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 h-8 text-[12px] text-muted">
          <Sparkles size={13} className={`shrink-0 text-accent ${state.busy ? 'm-pulse' : ''}`} />
          <span className="truncate">{label}</span>
          {last?.fallback ? <span className="shrink-0 text-warn">· fallback</span> : null}
          {orchestration.enabled && !showSwitch ? <span className="shrink-0 text-accent">· 오케스트레이션</span> : null}
        </button>
      </div>
      <BottomSheet open={open} onClose={() => setOpen(false)} title="라우팅">
        {orchestration.locked && orchestration.enabled ? (
          <div className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-accent px-3 h-8 text-[12px] text-accent" data-testid="orchestration-badge"><Workflow size={14} />오케스트레이션 세션</div>
        ) : null}
        <div className="mb-4">
          <div className="text-[12px] text-muted mb-1">이 채팅의 추론 강도 상한</div>
          <ChatEffortCapControl sessionId={sessionId} />
        </div>
        {!last ? <div className="text-muted">아직 판정된 명령이 없습니다. 명령을 보내면 Laya가 전문 agent·엔진·모델을 고릅니다.</div> : (
          <div className="space-y-4">
            <div>
              <div className="text-[12px] text-muted mb-1">명령</div>
              <div className="text-[13px] line-clamp-3">{chatRoute?.text}</div>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <Stat label="깊이" value={`D${last.scope.depth} ${DEPTH_LABEL[last.scope.depth] ?? ''}`} />
              <Stat label="작업" value={last.scope.task_kind} />
              <Stat label="위험" value={last.scope.risk.toFixed(1)} />
            </div>
            <div>
              <div className="text-[12px] text-muted mb-1">agent</div>
              <div className="flex items-center gap-2"><span className="font-medium">{last.agent.name}</span><span className="text-muted text-[12px]">{Math.round(last.agent.probability * 100)}%</span><button type="button" className="ml-auto text-[12px] text-accent" onClick={() => { setOpen(false); go(`/catalog/${last.agent.id}`); }}>카탈로그</button></div>
              <div className="h-1.5 rounded bg-elevated mt-1"><div className="h-1.5 rounded bg-accent" style={{ width: `${Math.round(last.agent.probability * 100)}%` }} /></div>
              {last.alternatives.length ? (
                <div className="mt-2 space-y-1">
                  {last.alternatives.map((alternative) => (
                    <button key={alternative.name} type="button" className="w-full text-left text-[13px] flex justify-between py-1.5 border-t border-line" onClick={() => { routingStore.setOverrides({ agent: alternative.name }); void aidevApi.overrideDecision(last.decision_id, { final_agent: alternative.name }); setOpen(false); }}>
                      <span>{alternative.name}</span><span className="text-muted">{Math.round(alternative.probability * 100)}% · 다음 명령에 사용</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div>
              <div className="text-[12px] text-muted mb-1">엔진 · 모델</div>
              <div className="flex gap-2">
                {AIDEV_ENGINES.map((engine) => {
                  const info = last.engines[engine];
                  // an engine this account does not route to (or an older gateway did not report) is not offered
                  if (!info?.allowed) return null;
                  const usable = info.authenticated;
                  return (
                    <button key={engine} type="button" disabled={!usable} onClick={() => { routingStore.setOverrides({ engine }); void aidevApi.overrideDecision(last.decision_id, { final_engine: engine }); if (sessionId) void aidevApi.setSessionEngine(sessionId, engine).catch(() => undefined); }}
                      className={`flex-1 rounded-xl border px-3 py-2 text-left disabled:opacity-40 ${(state.overrides.engine ?? last.plan.engine) === engine ? 'border-accent' : 'border-line'}`}>
                      <div className="text-[13px]">{ENGINE_LABELS[engine]}</div>
                      <div className="text-[11px] text-muted">{!info.authenticated ? (info.error || '로그인 필요') : info.score !== null ? `점수 ${info.score.toFixed(2)}` : ''}</div>
                    </button>
                  );
                })}
              </div>
              {state.overrides.engine || last.plan.engine_pinned ? (
                <button type="button" className="mt-2 w-full rounded-xl border border-line px-3 py-2 text-left text-[13px]" onClick={() => { routingStore.clearOverride('engine'); if (sessionId) void aidevApi.setSessionEngine(sessionId, null).catch(() => undefined); }}>
                  자동으로 되돌리기 <span className="text-[11px] text-muted">· 이 채팅은 엔진이 고정되어 있습니다</span>
                </button>
              ) : null}
              <div className="text-[12px] text-muted mt-2">{last.plan.model ? `${last.plan.model} / ${last.plan.effort ?? "-"}` : "모델 미정 (사용 가능한 엔진 없음)"}{last.plan.engine_locked ? ' · 세션은 엔진에 묶여 있고, 우선순위가 더 높은 엔진이 쓸 수 있게 되면 다음 메시지부터 그쪽으로 이어갑니다' : ''}</div>
              {policyNote(last) ? <div className="text-[12px] mt-1" data-testid="router-policy-note">{policyNote(last)}</div> : null}
              <ul className="text-[11px] text-muted mt-1 list-disc pl-4">{last.plan.reason.map((reason) => <li key={reason}>{reason}</li>)}</ul>
            </div>
            {tv ? (
              <div data-testid="router-target-sheet">
                <div className="text-[12px] text-muted mb-1">원격 PC · {tv.name ? `${tv.name} (${tv.label})` : '자동'}{last.scope.remote_action !== 'none' ? ` · 원격 작업 ${last.scope.remote_action}` : ''}{tv.device ? ` · 기기 ${tv.device.serial}` : ''}</div>
                <div className="space-y-1.5">
                  <button type="button" onClick={() => { void targetChoice.choose(null); }} className={`w-full rounded-xl border px-3 py-2 text-left ${tv.selectedId === null ? 'border-accent' : 'border-line'}`}>
                    <div className="text-[13px]">자동</div><div className="text-[11px] text-muted">기본 PC → 하나뿐인 PC → Laya가 명령에 맞는 PC 선택</div>
                  </button>
                  {sort(tv.options).map((t) => (
                    <div key={t.id} className={`flex items-center rounded-xl border ${tv.selectedId === t.id ? 'border-accent' : 'border-line'}`}>
                      <button type="button" onClick={() => { void targetChoice.choose(t.id); }} className="min-w-0 flex-1 px-3 py-2 text-left">
                        <div className="flex items-center gap-1.5 text-[13px]"><Monitor size={14} /> <span className="truncate">{t.name}</span></div>
                        <div className="text-[11px] text-muted">{t.platform ?? '?'}{t.is_default ? ' · 기본 PC' : ''} · 이 채팅에 고정</div>
                      </button>
                      <button type="button" aria-label={t.is_default ? `${t.name} 기본 PC 해제` : `${t.name} 기본 PC로 지정`} onClick={() => { void targetChoice.setDefault(t.id, !t.is_default); }} className="m-touch flex items-center justify-center text-muted">
                        <House size={17} className={t.is_default ? 'fill-amber-400 text-amber-500' : ''} />
                      </button>
                    </div>
                  ))}
                </div>
                <div className="text-[11px] text-muted mt-1">명령에 PC 이름을 쓰면 그 PC가 우선합니다. <House size={11} className="inline" aria-label="집 아이콘" />: 모든 채팅의 기본 PC.</div>
              </div>
            ) : null}
            {last.lessons.length ? <div><div className="text-[12px] text-muted mb-1">주입된 교훈</div><ul className="text-[12px] list-disc pl-4">{last.lessons.map((lesson) => <li key={lesson.id}>{lesson.trigger} → {lesson.rule}</li>)}</ul></div> : null}
            <div className="text-[11px] text-muted">Laya {last.latency_ms ?? '-'}ms ({last.device ?? '-'}) · 전체 {last.total_ms}ms · 모드 {state.mode}</div>
          </div>
        )}
      </BottomSheet>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="rounded-xl bg-elevated py-2"><div className="text-[11px] text-muted">{label}</div><div className="text-[13px] font-medium truncate px-1">{value}</div></div>;
}
