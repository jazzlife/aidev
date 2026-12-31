import { useEffect, useState, type CSSProperties } from 'react';
import { ChevronDown, House, Monitor, Sparkles, ThumbsDown, ThumbsUp, Workflow } from 'lucide-react';

import { aidevApi, type Engine, type EnginesResult } from '@/modules/aidev-router/api';
import { chatRouteOf, routingStore, useRoutingState, type RoutingMode } from '@/modules/aidev-router/store';
import { useAidevRouting } from '@/modules/aidev-router/hooks/useAidevRouting';
import { claudeAuth, useClaudeAuth } from '@/modules/aidev-router/hooks/useClaudeAuth';
import { EFFORT_LABEL } from '@/modules/aidev-router/hooks/useEffortCap';
import { useChatEffortCap } from '@/modules/aidev-router/hooks/useChatEffortCap';
import { useChatModelFloor } from '@/modules/aidev-router/hooks/useChatModelFloor';
import { useChatOrchestration } from '@/modules/aidev-router/hooks/useChatOrchestration';
import { useChatLastRun } from '@/modules/aidev-router/hooks/useChatLastRun';
import { useModelLabel, useModelVersion } from '@/modules/aidev-router/hooks/useModelFloor';
import { ClaudeLoginDialog } from '@/modules/aidev-router/ClaudeLoginPanel';
import { useTargetChoice } from '@/modules/aidev-router/hooks/useTargetChoice';
import { policyNote } from '@/modules/aidev-router/hooks/useProviderPolicy';
import { useTargetOrder } from '@/shared/hooks/useTargetOrder';
import { AIDEV_ENGINES, ENGINE_LABELS } from '@/shared/constants';

/** A provider's display name; '엔진 없음' when routing found none. */
const engineName = (engine: Engine | null | undefined) => (engine ? ENGINE_LABELS[engine] ?? engine : '엔진 없음');

const DEPTH_LABEL = ['즉답', '한 파일', '기능', '심층', '설계'];
const MODES: Array<{ value: RoutingMode; label: string }> = [{ value: 'auto', label: '자동' }, { value: 'manual', label: '확인 후' }, { value: 'off', label: '끄기' }];

/**
 * Used by the workbench chat (ChatInterface, below the composer): one line summarising this chat's last
 * routing decision — scope chips, agent with probability, engine/model — with dropdowns to override
 * the agent, the engine and the routing mode (IMPLEMENTATION-PLAN §3.6 / C-09). Overrides are
 * recorded on the decision and applied to the next send. An account allowed to orchestrate also gets, at the bar's
 * start, a new chat's orchestration switch (until its first command is routed) or an orchestration chat's badge.
 */
export function AidevRouterBar({ sessionId = null }: { sessionId?: string | null }) {
  const state = useRoutingState();
  const { reportOutcome } = useAidevRouting();
  const [engines, setEngines] = useState<EnginesResult | null>(null);
  const [open, setOpenState] = useState<'agent' | 'engine' | 'target' | 'mode' | null>(null);
  // Menus open upward from the bar as fixed layers: the bar scrolls horizontally, which would clip them.
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const setOpen = (next: 'agent' | 'engine' | 'target' | 'mode' | null, event?: { currentTarget: Element }) => { setOpenState(next); setAnchor(next && event ? event.currentTarget.getBoundingClientRect() : null); };
  const menuStyle = (align: 'left' | 'right', width: number): CSSProperties => {
    if (!anchor) return { display: 'none' };
    const bottom = window.innerHeight - anchor.top + 4;
    const left = align === 'left' ? Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)) : Math.max(8, anchor.right - width);
    return { position: 'fixed', bottom, left, width, maxHeight: Math.max(160, anchor.top - 16), overflowY: 'auto' };
  };
  const claudeAuthState = useClaudeAuth();
  const chatCap = useChatEffortCap(sessionId);
  const chatFloor = useChatModelFloor(sessionId);
  const modelName = useModelLabel();
  const modelVersion = useModelVersion();
  // orchestration: a new chat's toggle, or an orchestration chat's badge (nothing for a plain chat or an account without it)
  const orchestration = useChatOrchestration(sessionId);
  // F-08: which PC this chat's remote work goes to
  const targetChoice = useTargetChoice(sessionId);
  const tv = targetChoice.view;
  const { sort } = useTargetOrder();
  // this chat's own last route: another chat's agent, engine and scope never show here
  const chatRoute = chatRouteOf(state, sessionId);
  const last = chatRoute?.route ?? null;
  // what the chat ran on last, as the gateway recorded it: shown while this page has not routed the chat (after a reload)
  const lastRun = useChatLastRun(sessionId);
  // read when the engine menu opens, the only place it is shown (not on every route and mount)
  useEffect(() => { if (open === 'engine') aidevApi.engines().then(setEngines).catch(() => setEngines(null)); }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setOpen(null);
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('click', close); window.removeEventListener('resize', close); };
  }, [open]);
  const chip = 'inline-flex items-center gap-1 h-6 px-2 rounded-md border border-border bg-background text-[11px] text-muted-foreground whitespace-nowrap';
  const overrideAgent = (name: string) => { routingStore.setOverrides({ agent: name }); if (last) void aidevApi.overrideDecision(last.decision_id, { final_agent: name }); setOpen(null); };
  // picking an engine pins this chat to it (routing never moves a pinned chat); "자동" lets priority / routing decide again
  const overrideEngine = (engine: Engine) => { routingStore.setOverrides({ engine }); if (last) void aidevApi.overrideDecision(last.decision_id, { final_engine: engine }); if (sessionId) void aidevApi.setSessionEngine(sessionId, engine).catch(() => undefined); setOpen(null); };
  const autoEngine = () => { routingStore.clearOverride('engine'); if (sessionId) void aidevApi.setSessionEngine(sessionId, null).catch(() => undefined); setOpen(null); };

  // Expired (before any route has said so) or due for renewal within 30 days: offer the login here.
  const authNotice = !last?.plan.engine_error && claudeAuthState.expired
    ? { tone: 'text-red-600 border-red-300', label: 'Claude 로그인 만료 · 다시 로그인' }
    : claudeAuthState.renewSoon ? { tone: 'text-amber-600 border-amber-300', label: `Claude 로그인 D-${claudeAuthState.daysLeft} · 갱신` } : null;

  // Orchestration leads the bar: a new chat's switch (decided before its first command), or an orchestration chat's badge.
  const showOrchestrationSwitch = orchestration.allowed && state.mode !== 'off' && !orchestration.locked;
  const showOrchestrationBadge = orchestration.locked && orchestration.enabled;
  // what the next command will do, until this chat has a route of its own
  const idleHint = state.busy ? '판정 중…' : orchestration.enabled ? '명령을 보내면 지휘자가 전문 에이전트에게 나눠 맡깁니다' : '명령을 보내면 전문 agent·엔진·모델을 고릅니다';

  return (
    <div className="aidev-chrome flex items-center gap-1.5 overflow-x-auto border-t border-border/60 bg-muted/20 px-3 py-1 text-[11px]" data-testid="aidev-router-bar">
      <ClaudeLoginDialog />
      {authNotice ? <button type="button" className={`${chip} ${authNotice.tone}`} onClick={(event) => { event.stopPropagation(); claudeAuth.openDialog(); }}>{authNotice.label}</button> : null}
      {showOrchestrationSwitch ? (
        <button type="button" role="switch" aria-checked={orchestration.enabled} disabled={state.busy} data-testid="orchestration-toggle" onClick={(event) => { event.stopPropagation(); orchestration.set(!orchestration.enabled); }}
          title={orchestration.enabled ? '켜짐 — 지휘자가 전문 에이전트에게 나눠 맡깁니다. 첫 명령을 보내면 이 채팅의 설정으로 고정됩니다.' : '꺼짐 — 켜면 지휘자가 전문 에이전트에게 나눠 맡깁니다. 새 채팅을 시작할 때만 정할 수 있어요.'}
          className={`${chip} gap-1.5 disabled:opacity-60 ${orchestration.enabled ? 'border-primary/60 bg-primary/10 text-primary' : 'hover:text-foreground'}`}>
          <Workflow size={11} />오케스트레이션
          <span aria-hidden="true" className={`relative h-3 w-5 rounded-full transition-colors ${orchestration.enabled ? 'bg-primary' : 'bg-muted-foreground/30'}`}>
            <span className={`absolute left-0.5 top-0.5 h-2 w-2 rounded-full bg-background transition-transform ${orchestration.enabled ? 'translate-x-2' : ''}`} />
          </span>
        </button>
      ) : null}
      {showOrchestrationBadge ? (
        <span className={`${chip} border-primary/60 bg-primary/10 text-primary`} data-testid="orchestration-badge" title="이 채팅은 지휘자가 전문 에이전트에게 나눠 맡깁니다 (시작할 때 정한 설정)"><Workflow size={11} />오케스트레이션 세션</span>
      ) : null}
      {showOrchestrationSwitch || showOrchestrationBadge ? <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" /> : null}
      <Sparkles size={13} className={`shrink-0 ${state.busy ? 'animate-pulse text-primary' : 'text-primary/80'}`} />
      {state.mode === 'off' ? <span className="text-muted-foreground">라우팅 꺼짐</span> : !last && lastRun && !state.busy ? (
        <span className={chip} data-testid="router-last-run" title={`이 채팅의 마지막 실행 · ${new Date(lastRun.started_at).toLocaleString()}${lastRun.finished_at ? '' : ' · 실행 중'} — 다음 명령을 보내면 다시 고릅니다`}>
          <span>마지막 실행</span>
          {lastRun.agent ? <span className="font-medium text-foreground">{lastRun.agent}</span> : null}
          <span className="text-foreground">{engineName(lastRun.engine as Engine | null)}{lastRun.model ? ` · ${modelVersion(lastRun.model)}${lastRun.effort ? `/${lastRun.effort}` : ''}` : ''}</span>
        </span>
      ) : !last ? <span className="whitespace-nowrap text-muted-foreground" data-testid="router-idle-hint">{idleHint}</span> : (
        <>
          <span className={chip} title={`깊이 ${last.scope.depth_raw.toFixed(2)} · 작업 ${last.scope.task_kind} (${Math.round(last.scope.task_kind_probability * 100)}%) · 위험 ${last.scope.risk.toFixed(1)}`}>
            D{last.scope.depth} {DEPTH_LABEL[last.scope.depth]} · {last.scope.task_kind} · 위험 {last.scope.risk.toFixed(0)}
          </span>
          <span className="relative">
            <button type="button" className={`${chip} text-foreground`} onClick={(event) => { event.stopPropagation(); setOpen(open === 'agent' ? null : 'agent', event); }} title={last.agent.description}>
              <span className="font-medium">{state.overrides.agent ?? state.oneShotAgent ?? last.agent.name}</span>
              <span className="text-muted-foreground">{Math.round(last.agent.probability * 100)}%</span>
              {last.fallback ? <span className="text-amber-600">fallback</span> : null}
              <ChevronDown size={11} />
            </button>
            {last.plan.engine_error ? (
              last.plan.engine === 'claude'
                ? <button type="button" className={`${chip} border-red-300 text-red-600 hover:bg-red-50`} title={last.plan.engine_error} onClick={(event) => { event.stopPropagation(); claudeAuth.openDialog(); }}>Claude 로그인 만료 · 다시 로그인</button>
                : <span className={`${chip} border-red-300 text-red-600`} title={last.plan.engine_error}>{last.plan.engine}: 로그인 필요 (설정 → Agents)</span>
            ) : null}
            {open === 'agent' ? (
              <div className="z-50 rounded-md border border-border bg-popover p-1 shadow-md" style={menuStyle('left', 288)} onClick={(event) => event.stopPropagation()}>
                {[{ name: last.agent.name, probability: last.agent.probability, description: last.agent.description }, ...last.alternatives].map((alternative) => (
                  <button key={alternative.name} type="button" onClick={() => overrideAgent(alternative.name)} className="w-full rounded px-2 py-1.5 text-left hover:bg-accent">
                    <div className="flex justify-between"><span className="font-medium">{alternative.name}</span><span className="text-muted-foreground">{Math.round(alternative.probability * 100)}%</span></div>
                    <div className="line-clamp-2 text-muted-foreground">{alternative.description}</div>
                  </button>
                ))}
                {last.decision === 'create' || last.decision === 'create_background' ? <div className="px-2 py-1 text-amber-700">{last.create?.design && last.create.proposal ? `맞는 전문 agent가 없어 ${last.create.proposal.name}을(를) 설계합니다 — 명령은 보류했다가 그 agent가 실행합니다` : '맞는 전문 agent가 없습니다 — 생성 흐름(단계 D)'}</div> : null}
              </div>
            ) : null}
          </span>
          <span className="relative">
            <button type="button" className={`${chip} text-foreground`} onClick={(event) => { event.stopPropagation(); setOpen(open === 'engine' ? null : 'engine', event); }} title={last.plan.reason.join('\n')}>
              <span>{engineName(state.overrides.engine ?? last.plan.engine)}</span>{state.overrides.engine || last.plan.engine_pinned ? <span className="text-muted-foreground">· 고정</span> : null}
              {last.plan.model ? <span className="text-muted-foreground">· {modelVersion(last.plan.model)}/{last.plan.effort}</span> : null}
              <ChevronDown size={11} />
            </button>
            {open === 'engine' ? (
              <div className="z-50 rounded-md border border-border bg-popover p-1 shadow-md" style={menuStyle('left', 256)} onClick={(event) => event.stopPropagation()}>
                <button type="button" onClick={autoEngine} className={`w-full rounded px-2 py-1.5 text-left hover:bg-accent ${!state.overrides.engine && !last.plan.engine_pinned ? 'font-medium' : ''}`}>
                  <div>자동</div><div className="text-muted-foreground">{engines?.engine_priority?.length ? `우선순위 ${engines.engine_priority.map(engineName).join(' > ')} · 한도가 풀리면 되돌아갑니다` : '판정과 학습된 가중치로 고릅니다'}</div>
                </button>
                {AIDEV_ENGINES.map((engine) => {
                  const info = engines?.engines[engine] ?? last.engines[engine];
                  // an engine the gateway did not report (an older gateway) is not offered
                  if (!info) return null;
                  const usable = info.allowed && info.authenticated;
                  return (
                    <button key={engine} type="button" disabled={!usable} onClick={() => overrideEngine(engine)} className="w-full rounded px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50">
                      <div className="flex justify-between"><span className="font-medium">{engineName(engine)}</span><span className="text-muted-foreground">{typeof last.engines[engine]?.score === 'number' ? `점수 ${last.engines[engine]!.score!.toFixed(2)}` : ''}</span></div>
                      <div className="text-muted-foreground">{!info.allowed ? '이 계정에서 사용 불가' : !info.authenticated ? (info.error || '로그인 필요') : '사용 가능'}</div>
                    </button>
                  );
                })}
                <div className="px-2 pt-1 text-muted-foreground">{last.plan.reason.map((reason) => <div key={reason}>· {reason}</div>)}</div>
              </div>
            ) : null}
          </span>
          {policyNote(last) ? <span className={chip} data-testid="router-policy-note" title={last.plan.reason.join('\n')}>{policyNote(last)}</span> : null}
          {tv ? (
            <span className="relative">
              <button type="button" data-testid="router-target-chip" className={`${chip} ${tv.name ? 'text-foreground' : ''}`} onClick={(event) => { event.stopPropagation(); setOpen(open === 'target' ? null : 'target', event); }}
                title={`원격 PC — ${tv.label}${last.scope.remote_action !== 'none' ? ` · 원격 작업 ${last.scope.remote_action}` : ''}${tv.device ? ` · 기기 ${tv.device.tool}:${tv.device.serial}` : ''}`}>
                <Monitor size={11} />
                <span className={tv.name ? 'font-medium' : ''}>{tv.name ?? '자동'}</span>
                {tv.name ? <span className="text-muted-foreground">· {tv.label}</span> : null}
                {tv.device ? <span className="text-muted-foreground">· {tv.device.serial}</span> : null}
                <ChevronDown size={11} />
              </button>
              {open === 'target' ? (
                <div className="z-50 rounded-md border border-border bg-popover p-1 shadow-md" style={menuStyle('left', 264)} onClick={(event) => event.stopPropagation()}>
                  <div className="px-2 py-1 text-muted-foreground">이 채팅의 원격 작업을 보낼 PC (명령에 PC 이름을 쓰면 그 PC)</div>
                  <button type="button" onClick={() => { void targetChoice.choose(null); setOpen(null); }} className={`w-full rounded px-2 py-1.5 text-left hover:bg-accent ${tv.selectedId === null ? 'font-medium' : ''}`}>
                    <div>자동</div><div className="text-muted-foreground">기본 PC → 하나뿐인 PC → Laya가 명령에 맞는 PC 선택</div>
                  </button>
                  {sort(tv.options).map((t) => (
                    <div key={t.id} className={`flex items-center rounded hover:bg-accent ${tv.selectedId === t.id ? 'font-medium' : ''}`}>
                      <button type="button" onClick={() => { void targetChoice.choose(t.id); setOpen(null); }} className="min-w-0 flex-1 px-2 py-1.5 text-left">
                        <div className="truncate">{t.name}</div><div className="text-muted-foreground">{t.platform ?? '?'}{t.is_default ? ' · 기본 PC' : ''}</div>
                      </button>
                      <button type="button" aria-label={t.is_default ? `${t.name} 기본 PC 해제` : `${t.name} 기본 PC로 지정`} title={t.is_default ? '기본 PC 해제' : '기본 PC로 지정 (모든 채팅)'} onClick={() => { void targetChoice.setDefault(t.id, !t.is_default); }} className="rounded p-1.5 text-muted-foreground hover:text-foreground">
                        <House size={12} className={t.is_default ? 'fill-amber-400 text-amber-500' : ''} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
            </span>
          ) : null}
          {last.lessons.length ? <span className={chip} title={last.lessons.map((lesson) => `${lesson.trigger} → ${lesson.rule}`).join('\n')}>교훈 {last.lessons.length}</span> : null}
          {chatRoute?.finishedAt && chatRoute.runId ? (
            <span className="inline-flex items-center gap-0.5 text-muted-foreground" title="이 실행 결과를 평가하면 다음 라우팅과 교훈 학습에 반영됩니다">
              <span className="mr-0.5">결과</span>
              <button type="button" aria-label="좋아요" disabled={Boolean(chatRoute.feedback)} onClick={() => { void reportOutcome({ user_feedback: 'up' }, chatRoute.runId); }} className={`rounded p-1 hover:bg-accent disabled:opacity-60 ${chatRoute.feedback === 'up' ? 'text-emerald-600' : ''}`}><ThumbsUp size={12} /></button>
              <button type="button" aria-label="별로예요" disabled={Boolean(chatRoute.feedback)} onClick={() => { void reportOutcome({ user_feedback: 'down' }, chatRoute.runId); }} className={`rounded p-1 hover:bg-accent disabled:opacity-60 ${chatRoute.feedback === 'down' ? 'text-red-600' : ''}`}><ThumbsDown size={12} /></button>
            </span>
          ) : null}
        </>
      )}
      {/* one right-hand group: two auto margins would split the free space and float the latency mid-bar */}
      <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
        {state.mode !== 'off' && last ? <span className="whitespace-nowrap text-muted-foreground">{last.latency_ms ?? '-'}ms{last.device ? ` · ${last.device}` : ''}</span> : null}
        <span className="relative">
          <button type="button" className={chip} onClick={(event) => { event.stopPropagation(); setOpen(open === 'mode' ? null : 'mode', event); }}>{MODES.find((mode) => mode.value === state.mode)?.label}<ChevronDown size={11} /></button>
          {open === 'mode' ? (
            <div className="z-50 rounded-md border border-border bg-popover p-1 shadow-md" style={menuStyle('right', 224)} onClick={(event) => event.stopPropagation()}>
              {MODES.map((mode) => <button key={mode.value} type="button" onClick={() => { routingStore.setMode(mode.value); setOpen(null); }} className={`w-full rounded px-2 py-1.5 text-left hover:bg-accent ${state.mode === mode.value ? 'font-medium' : ''}`}>{mode.label}</button>)}
              {Object.keys(state.overrides).length ? <button type="button" onClick={() => { routingStore.clearOverrides(); setOpen(null); }} className="w-full rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-accent">override 지우기</button> : null}
              {chatCap.defaults && chatCap.ladder ? (
                <div className="mt-1 border-t border-border px-2 pt-1.5" data-testid="effort-cap">
                  <div className="mb-1 text-[11px] text-muted-foreground" title="이 채팅에만 적용됩니다. '기본값'은 설정 → Agents의 기본 상한을 따릅니다. 가장 어려운 작업(D4)은 이 강도로 실행하고, 다른 등급도 이 값을 넘지 않습니다.">이 채팅의 추론 강도 상한</div>
                  {AIDEV_ENGINES.filter((engine) => chatCap.ladder![engine]?.length).map((engine) => (
                    <label key={engine} className="mb-1 flex items-center gap-2">
                      <span className="w-16">{engineName(engine)}</span>
                      <select aria-label={`${engine} 이 채팅 effort 상한`} value={chatCap.cap?.[engine] ?? 'default'} onChange={(event) => { void chatCap.set(engine, event.target.value); }} className="h-6 flex-1 rounded border border-border bg-background px-1">
                        <option value="default">기본값 ({chatCap.defaults![engine] ?? '-'})</option>
                        {chatCap.ladder![engine]!.map((level) => <option key={level} value={level}>{level} · {EFFORT_LABEL[level] ?? level}</option>)}
                      </select>
                    </label>
                  ))}
                  {chatCap.error ? <div className="text-[11px] text-red-600">{chatCap.error}</div> : null}
                </div>
              ) : null}
              {chatFloor.defaults && chatFloor.ladder ? (
                <div className="mt-1 border-t border-border px-2 pt-1.5" data-testid="model-floor">
                  <div className="mb-1 text-[11px] text-muted-foreground" title="이 채팅에만 적용됩니다. '기본값'은 설정 → Agents의 기본 하한을 따릅니다. 라우터가 어떤 깊이로 판정하든 이 모델보다 약한 모델로는 실행하지 않습니다.">이 채팅의 최소 모델</div>
                  {AIDEV_ENGINES.filter((engine) => chatFloor.ladder![engine]?.length).map((engine) => (
                    <label key={engine} className="mb-1 flex items-center gap-2">
                      <span className="w-16">{engineName(engine)}</span>
                      <select aria-label={`${engine} 이 채팅 최소 모델`} value={chatFloor.floor?.[engine] ?? 'default'} onChange={(event) => { void chatFloor.set(engine, event.target.value); }} className="h-6 flex-1 rounded border border-border bg-background px-1">
                        <option value="default">기본값 ({chatFloor.defaults![engine] ? modelName(chatFloor.defaults![engine]!) : '하한 없음'})</option>
                        {chatFloor.ladder![engine]!.map((model) => <option key={model} value={model}>{modelName(model)}</option>)}
                      </select>
                    </label>
                  ))}
                  {chatFloor.error ? <div className="text-[11px] text-red-600">{chatFloor.error}</div> : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </span>
      </span>
    </div>
  );
}
