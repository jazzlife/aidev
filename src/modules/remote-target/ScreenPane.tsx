import { useCallback, useEffect, useState } from 'react';
import { AppWindow, Camera, MousePointer2, Pause, Play, RefreshCw } from 'lucide-react';

import { controlButton, isWholeScreen, RemoteConsole, RemoteSoundControl, screenSocketUrl, streamStatsDetail, streamStatusLine, useRemoteScreen, useScreenSources, type ScreenOptions } from '@/modules/remote-screen';
import { SCREEN_REQUEST_EVENT, takeScreenRequest } from '@/modules/remote-target/utils/screenRequest';
import { api, readApiJson } from '@/shared/api';
import { useTargetOrder } from '@/shared/hooks/useTargetOrder';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';
import type { RemoteConsoleSource, RemoteScreenSource, RemoteWindow } from '@/shared/types';

/**
 * ScreenPane (IMPLEMENTATION-PLAN §3.12, F-07/F-07b/F-07c): one program on a PC in the workbench. The
 * source is a program window (live H.264 from the runner's built-in encoder, decoded with WebCodecs, or
 * JPEG; paused = the last picture, snapshots on demand) or a console program running through the runner
 * (its terminal, live and typeable). With control on, mouse, wheel and keyboard on the window's picture
 * drive that window on the PC (the owner's `consent control on` is required; every session is recorded). It opens on the
 * PC picked last (remembered for the account) paused on one picture; streaming starts with "스트리밍". One person
 * controls a PC at a time (PCs shared between accounts): the others ask, the holder hands over, the owner takes it back.
 * While streaming, the PC's sound plays here too (volume and mute in the toolbar, remembered for the account).
 */
type Target = { id: number; name: string; online: boolean; shared_by?: string | null; capabilities: { screen?: boolean; control?: boolean; features?: string[] } | null };
const QUALITY: Array<{ id: string; label: string; opts: Omit<ScreenOptions, 'window' | 'display'> }> = [
  { id: 'hq', label: '고화질 (1920 · 30fps)', opts: { mode: 'video', fps: 30, maxWidth: 1920, bitrate: 8000 } },
  { id: 'std', label: '기본 (1440 · 30fps)', opts: { mode: 'video', fps: 30, maxWidth: 1440, bitrate: 4000 } },
  { id: 'smooth', label: '부드럽게 (1280 · 60fps)', opts: { mode: 'video', fps: 60, maxWidth: 1280, bitrate: 6000 } },
  { id: 'low', label: '저대역 (960 · 15fps)', opts: { mode: 'video', fps: 15, maxWidth: 960, bitrate: 1200 } },
  { id: 'jpeg', label: '이미지 (변할 때만 · 2fps)', opts: { mode: 'jpeg', fps: 2, maxWidth: 1440, bitrate: 0 } },
];

const windowLabel = (w: RemoteWindow) => `${w.focused ? '● ' : ''}${w.app || '앱'}${w.title && w.title !== w.app ? ` — ${w.title.length > 60 ? `${w.title.slice(0, 60)}…` : w.title}` : ''}`;
const consoleLabel = (c: RemoteConsoleSource) => `${c.pty ? '⌨ ' : ''}${c.cmd.length > 70 ? `${c.cmd.slice(0, 70)}…` : c.cmd}`;
const sourceKey = (s: RemoteScreenSource | null) => (!s ? '' : s.kind === 'window' ? `w:${s.id}` : s.kind === 'console' ? `c:${s.streamId}` : `d:${s.id}`);

/** Used by WorkbenchLayout (desktop bottom panel "화면", tablet pane) to watch and control a program on a remote PC. */
export function ScreenPane({ isVisible = true }: { isVisible?: boolean }) {
  const { sort } = useTargetOrder();
  const [targets, setTargets] = useState<Target[]>([]);
  const [targetId, setTargetId] = useState<number | null>(null);
  // the user's pick, remembered per target (another target starts from its focused window)
  const [chosen, setChosen] = useState<{ targetId: number | null; source: RemoteScreenSource | null }>({ targetId: null, source: null });
  const [quality, setQuality] = useState('std');
  // paused when the pane opens (one picture), live once the user starts it or an agent shows a window
  const [streaming, setStreaming] = useState(false);
  const [snapNote, setSnapNote] = useState<string | null>(null);
  const sources = useScreenSources(targetId, isVisible, chosen.targetId === targetId ? chosen.source : null);
  const { windows, consoles, displays, perWindow, refresh, source, parse } = sources;
  const q = QUALITY.find((x) => x.id === quality) ?? QUALITY[1];
  const watching = source?.kind === 'window' || source?.kind === 'display';
  const opts: ScreenOptions = { ...q.opts, window: source?.kind === 'window' ? source.id : null, display: source?.kind === 'display' ? source.id : 1 };
  const screen = useRemoteScreen({ targetId, live: isVisible && streaming && watching, opts, url: screenSocketUrl });
  const { canvasRef, keysRef, state, control, zoom, sound } = screen;

  useEffect(() => {
    if (!isVisible) return;
    void (async () => {
      try {
        const r = await readApiJson<{ targets: Target[] }>(await api.targets.list());
        setTargets(r.targets ?? []);
        const last = readUserPreference<number | null>('remoteScreenTarget', null);
        setTargetId((current) => current ?? r.targets.find((t) => t.id === last)?.id ?? r.targets.find((t) => t.online && t.capabilities?.screen)?.id ?? r.targets.find((t) => t.online)?.id ?? r.targets[0]?.id ?? null);
      } catch { /* the targets panel shows the error */ }
    })();
  }, [isVisible]);

  // an agent asked to show this PC (app control): its window, or the whole screen once the list has it
  const [wantFull, setWantFull] = useState<number | null>(null);
  useEffect(() => {
    const apply = () => {
      const r = takeScreenRequest();
      if (!r) return;
      setTargetId(r.targetId);
      setStreaming(true);
      if (r.window === 'full') setWantFull(r.targetId);
      else setChosen({ targetId: r.targetId, source: { kind: 'window', id: r.window } });
    };
    apply();
    window.addEventListener(SCREEN_REQUEST_EVENT, apply);
    return () => window.removeEventListener(SCREEN_REQUEST_EVENT, apply);
  }, []);
  useEffect(() => {
    if (wantFull === null || wantFull !== targetId) return;
    const full = windows.find((w) => isWholeScreen(w.id));
    if (!full) return;
    setChosen({ targetId: wantFull, source: { kind: 'window', id: full.id } });
    setWantFull(null);
  }, [wantFull, targetId, windows]);

  // a stream that ended (window closed or minimized) → the list is probably stale
  useEffect(() => { if (state.error) void refresh(); }, [state.error, refresh]);


  // paused: one fresh picture of the window on demand, drawn where the stream was
  const snapshot = useCallback(async () => {
    if (!targetId || !canvasRef.current || !source || source.kind === 'console') return;
    setSnapNote('가져오는 중…');
    try {
      const where = source.kind === 'window' ? { window: source.id } : { display: source.id };
      const r = await readApiJson<{ image: string; width: number; height: number }>(await api.targets.screenshot(targetId, { ...where, maxWidth: q.opts.maxWidth }));
      const bmp = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${r.image}`)).blob());
      const c = canvasRef.current; c.width = bmp.width; c.height = bmp.height; c.getContext('2d')?.drawImage(bmp, 0, 0); bmp.close();
      setSnapNote(null);
    } catch (error) { setSnapNote(error instanceof Error ? error.message : '화면을 가져오지 못했습니다'); }
  }, [targetId, source, q.opts.maxWidth, canvasRef]);
  // paused (as the pane opens, or stopped): one fresh picture of the chosen window
  useEffect(() => { if (isVisible && !streaming && watching) void snapshot(); }, [isVisible, streaming, watching, snapshot]);

  const target = targets.find((t) => t.id === targetId) ?? null;
  const win = source?.kind === 'window' ? windows.find((w) => w.id === source.id) ?? null : null;
  const save = () => {
    const c = canvasRef.current; if (!c || !c.width) return;
    const a = document.createElement('a'); a.href = c.toDataURL('image/png'); a.download = `${target?.name ?? 'screen'}-${win?.app ?? 'window'}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`; a.click();
  };
  const canControl = streaming && state.controlAvailable && (source?.kind === 'window' || (source?.kind === 'display' && source.id === 1));
  const button = controlButton(state);
  const controlTitle = !state.controlAvailable ? '이 PC에서 원격 제어가 꺼져 있습니다 — 러너를 최신으로 업데이트하면 자동으로 켜집니다 (직접 껐다면 PC에서 aidev-runner consent control on)' : source?.kind === 'display' && source.id !== 1 ? '제어는 주 화면(1번)에서만 됩니다' : button.hint ?? (state.control ? '제어 끄기' : '이 창을 마우스·키보드로 제어');
  // the first who asked, for the holder to answer
  const asker = state.control ? state.requests[0] ?? null : null;
  const controlLine = state.controlNote ?? (button.op === 'on' || button.op === 'off' ? null : button.hint);
  // why the PC's sound does not play (an older runner, this browser, the capture), or that it waits for a click
  const soundLine = state.status !== 'live' ? null : !state.audio || !state.audioBlocked ? state.audioNote : '원격 PC의 소리를 들으려면 화면을 한 번 클릭하세요';
  const empty = !sources.loading && !windows.length && !consoles.length && perWindow;

  return (
    <div className="flex h-full min-h-0 flex-col text-xs">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5">
        <AppWindow size={13} className="text-muted-foreground" />
        <select aria-label="원격 대상" value={targetId ?? ''} onChange={(event) => { const id = Number(event.target.value) || null; setTargetId(id); if (id) writeUserPreference('remoteScreenTarget', id); }} className="h-7 rounded border border-border bg-background px-1">
          {sort(targets).map((t) => <option key={t.id} value={t.id}>{t.name}{t.shared_by ? ` · ${t.shared_by} 공유` : ''}{t.online ? '' : ' (오프라인)'}{t.capabilities?.screen ? '' : ' · 화면 미허용'}</option>)}
        </select>
        <select aria-label="프로그램" value={sourceKey(source)} onChange={(event) => setChosen({ targetId, source: parse(event.target.value) })} className="h-7 max-w-[22rem] rounded border border-border bg-background px-1">
          {!source ? <option value="">{sources.loading ? '불러오는 중…' : '프로그램 없음'}</option> : null}
          {windows.some((w) => isWholeScreen(w.id)) ? <optgroup label="전체 화면">{windows.filter((w) => isWholeScreen(w.id)).map((w) => <option key={w.id} value={`w:${w.id}`}>{w.title || '화면'} · {w.width}×{w.height}</option>)}</optgroup> : null}
          {windows.some((w) => !isWholeScreen(w.id)) ? <optgroup label="프로그램 창">{windows.filter((w) => !isWholeScreen(w.id)).map((w) => <option key={w.id} value={`w:${w.id}`}>{windowLabel(w)}</option>)}</optgroup> : null}
          {consoles.length ? <optgroup label="콘솔 (러너로 실행 중)">{consoles.map((c) => <option key={c.streamId} value={`c:${c.streamId}`}>{consoleLabel(c)}</option>)}</optgroup> : null}
          {!perWindow ? <optgroup label="디스플레이 (러너 0.7 미만)">{(displays.length ? displays : [{ id: 1, name: '주 화면' }]).map((d) => <option key={d.id} value={`d:${d.id}`}>{d.id}. {d.name ?? '디스플레이'}</option>)}</optgroup> : null}
        </select>
        <button type="button" title="창 목록 새로 고침" aria-label="창 목록 새로 고침" onClick={() => { void refresh(); }} className="rounded p-1 text-muted-foreground hover:bg-muted"><RefreshCw size={14} className={sources.loading ? 'animate-spin' : ''} /></button>
        {watching ? (
          <>
            <select aria-label="화질" value={quality} onChange={(event) => setQuality(event.target.value)} className="h-7 rounded border border-border bg-background px-1">
              {QUALITY.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
            <button type="button" onClick={() => setStreaming((v) => !v)} className={`flex h-7 items-center gap-1 rounded px-2 ${streaming ? 'bg-muted text-foreground' : 'bg-primary text-primary-foreground'}`}>{streaming ? <><Pause size={13} /> 정지</> : <><Play size={13} /> 스트리밍</>}</button>
            {!streaming ? <button type="button" title="지금 화면 가져오기" aria-label="지금 화면 가져오기" onClick={() => { void snapshot(); }} className="rounded px-1.5 py-1 text-muted-foreground hover:bg-muted">새로 찍기</button> : null}
            <button type="button" title={controlTitle} aria-pressed={state.control} disabled={!canControl} onClick={() => control(button.op)}
              className={`flex h-7 items-center gap-1 rounded px-2 disabled:opacity-40 ${button.active ? 'bg-rose-600 text-white' : 'border border-border hover:bg-muted'}`}><MousePointer2 size={13} />{button.label}</button>
            {streaming ? <RemoteSoundControl state={state} sound={sound} className="text-muted-foreground" /> : null}
            <button type="button" title="현재 화면 저장" aria-label="현재 화면 저장" onClick={save} className="rounded p-1 text-muted-foreground hover:bg-muted"><Camera size={14} /></button>
            <span className="ml-auto text-muted-foreground" title={streaming ? streamStatsDetail(state) : undefined}>{streaming ? `${streamStatusLine(state)}${state.width ? ` · ${state.width}×${state.height}` : ''}` : '정지됨 — 마지막 화면'}</span>
          </>
        ) : null}
      </div>
      {watching && state.control ? <div className="shrink-0 border-b border-border bg-rose-600/10 px-2 py-1 text-rose-700 dark:text-rose-300">원격 제어 중 — 화면 위의 마우스·휠·키보드가 {target?.name ?? 'PC'}의 {win ? `“${win.app}” 창` : '화면'}으로 전달됩니다 (Esc도 전달). 끝나면 “제어 중”을 눌러 해제하세요.</div> : null}
      {watching && asker ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-amber-500/10 px-2 py-1 text-amber-800 dark:text-amber-300">
          <span>{asker.name} 님이 제어권을 요청했습니다{state.requests.length > 1 ? ` (대기 ${state.requests.length}명)` : ''}</span>
          <button type="button" onClick={() => control('grant', asker.id)} className="h-6 rounded bg-primary px-2 text-primary-foreground">넘겨주기</button>
          <button type="button" onClick={() => control('deny', asker.id)} className="h-6 rounded border border-border px-2 hover:bg-muted">계속 사용</button>
        </div>
      ) : null}
      {watching && streaming && controlLine ? <div className="shrink-0 border-b border-border bg-muted/30 px-2 py-1 text-muted-foreground">{controlLine}</div> : null}
      {watching && streaming && soundLine ? <div className="shrink-0 border-b border-border bg-muted/30 px-2 py-1 text-muted-foreground">{soundLine}</div> : null}
      {watching && state.note ? <div className="shrink-0 border-b border-border bg-muted/30 px-2 py-1 text-amber-700 dark:text-amber-300">{state.note}</div> : null}
      {(watching && (state.error || snapNote)) || sources.error ? <div className="shrink-0 border-b border-border bg-muted/30 px-2 py-1 text-rose-600">{(watching ? state.error ?? snapNote : null) ?? sources.error}</div> : null}
      {source?.kind === 'console' && targetId ? (
        <div className="min-h-0 flex-1"><RemoteConsole key={`${targetId}:${source.streamId}`} targetId={targetId} streamId={source.streamId} /></div>
      ) : (
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/85">
          <canvas ref={canvasRef} className={`max-h-full max-w-full ${state.control ? 'cursor-none outline outline-2 outline-rose-500' : ''}`} style={{ touchAction: 'none' }} />
          {zoom.scale > 1 ? <button type="button" title="원래 크기로 (Ctrl+스크롤·두 손가락으로 확대/축소)" onClick={zoom.reset} className="absolute right-2 top-2 rounded bg-black/60 px-2 py-0.5 text-white">×{zoom.scale.toFixed(1)} ⟲</button> : null}
          {/* keyboard sink: keeps focus while controlling, receives IME text */}
          <textarea ref={keysRef} aria-label="원격 키보드 입력" autoCapitalize="off" autoCorrect="off" spellCheck={false} className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0" />
          {!state.width && streaming ? (
            <div className="absolute max-w-md px-4 text-center leading-6 text-muted-foreground">
              {target && !target.capabilities?.screen ? '이 PC에서 화면 보기가 꺼져 있습니다. 러너를 최신으로 업데이트하면 첫 실행에서 자동으로 켜집니다 (직접 껐다면 PC에서 `aidev-runner consent screen on`).'
                : empty ? '보이는 프로그램 창이 없습니다 (최소화된 창은 목록에 나오지 않습니다).'
                  : state.status === 'connecting' || state.status === 'live' ? '화면을 기다리는 중…' : '연결되지 않음'}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
