import { useEffect, useState } from 'react';

import { useGeminiLoginFlow } from '@/modules/aidev-router';
import { BottomSheet } from '@m/components/BottomSheet';

/** Mobile sheet body: the shared Gemini login flow in the mobile look (mounted only while the sheet is open). */
function GeminiLoginBody({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const flow = useGeminiLoginFlow();
  const [code, setCode] = useState('');
  useEffect(() => { if (flow.stage === 'done') onDone(); }, [flow.stage, onDone]);
  const primary = 'w-full h-11 rounded-xl bg-accent text-accent-ink text-[15px] font-medium disabled:opacity-50';
  return (
    <div className="space-y-4 text-[14px]" data-testid="gemini-login-sheet">
      <p className="text-muted text-[13px]">서버의 Gemini 엔진(Antigravity CLI)을 내 Google 계정으로 연결합니다. Google AI 구독의 사용량으로 동작합니다.</p>
      {flow.error ? <div className="text-danger text-[13px]">{flow.error}</div> : null}
      {flow.stage === 'idle' || flow.stage === 'error' ? <button type="button" className={primary} onClick={() => { setCode(''); void flow.start(); }}>{flow.stage === 'error' ? '다시 시작' : '로그인 시작'}</button> : null}
      {flow.stage === 'starting' ? <div className="text-muted m-pulse">로그인 준비 중…</div> : null}
      {flow.stage === 'awaiting_code' || flow.stage === 'submitting' ? (
        <div className="space-y-3">
          <a href={flow.url ?? '#'} target="_blank" rel="noreferrer" className="block w-full h-11 leading-[44px] text-center rounded-xl border border-line bg-surface text-[15px]">1. Google 로그인 페이지 열기</a>
          <div className="text-[12px] text-muted">Google 계정으로 로그인하고 허용하면 인증 코드가 표시됩니다. 복사해서 아래에 붙여넣으세요.</div>
          <input value={code} onChange={(event) => setCode(event.target.value)} placeholder="2. 인증 코드 붙여넣기" autoComplete="off" autoCapitalize="off" spellCheck={false}
            className="w-full h-11 rounded-xl border border-line bg-bg px-3 font-mono text-[13px] outline-none focus:border-accent" />
          <button type="button" className={primary} disabled={!code.trim() || flow.stage === 'submitting'} onClick={() => { void flow.submit(code); }}>{flow.stage === 'submitting' ? '확인 중… (최대 1분)' : '확인'}</button>
        </div>
      ) : null}
      {flow.stage === 'done' ? (
        <div className="space-y-3">
          <div className="text-ok">로그인 완료 — 이제 Gemini를 쓸 수 있습니다.</div>
          <button type="button" className={primary} onClick={onClose}>닫기</button>
        </div>
      ) : null}
    </div>
  );
}

/** Used by SettingsScreen: Gemini's sign-in (agy's Google login driven by the runtime); `onDone` refreshes the engine rows. */
export function GeminiLoginSheet({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  return (
    <BottomSheet open={open} onClose={onClose} title="Gemini 로그인">
      {open ? <GeminiLoginBody onClose={onClose} onDone={onDone} /> : null}
    </BottomSheet>
  );
}
