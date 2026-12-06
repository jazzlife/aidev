import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, Loader2 } from 'lucide-react';

import { useGeminiLoginFlow } from '@/modules/aidev-router/hooks/useGeminiLoginFlow';

/**
 * Used by provider-auth's login modal (inline) to sign the runtime's Gemini engine (the Antigravity CLI) in
 * with the user's Google account — no terminal, whose wrapped sign-in address cannot be clicked or copied.
 */
export function GeminiLoginPanel({ onClose, onDone }: { onClose?: () => void; onDone?: () => void }) {
  const flow = useGeminiLoginFlow();
  useEffect(() => { if (flow.stage === 'done') onDone?.(); }, [flow.stage, onDone]);
  const [code, setCode] = useState('');
  const button = 'inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-[13px] font-medium disabled:opacity-50';

  return (
    <div className="space-y-3 text-[13px]" data-testid="gemini-login-panel">
      <div className="flex items-center gap-2 font-medium"><KeyRound size={15} className="text-primary" /> Gemini 구독 로그인</div>
      <p className="text-muted-foreground">
        서버의 Gemini 엔진(Antigravity CLI)을 내 Google 계정으로 연결합니다. Google AI 구독의 사용량으로 동작합니다.
      </p>

      {flow.stage === 'idle' || flow.stage === 'error' ? (
        <div className="space-y-2">
          {flow.error ? <div className="text-red-600">{flow.error}</div> : null}
          <button type="button" className={`${button} bg-primary text-primary-foreground`} onClick={() => { setCode(''); void flow.start(); }}>{flow.stage === 'error' ? '다시 시작' : '로그인 시작'}</button>
        </div>
      ) : null}

      {flow.stage === 'starting' ? <div className="flex items-center gap-2 text-muted-foreground"><Loader2 size={14} className="animate-spin" /> 로그인 준비 중…</div> : null}

      {flow.stage === 'awaiting_code' || flow.stage === 'submitting' ? (
        <ol className="list-decimal space-y-3 pl-5">
          <li>
            <a href={flow.url ?? '#'} target="_blank" rel="noreferrer" className={`${button} border border-border hover:bg-accent`}>
              <ExternalLink size={13} /> Google 로그인 페이지 열기
            </a>
            <div className="mt-1 text-[11px] text-muted-foreground">Google 계정으로 로그인하고 허용하면 인증 코드가 표시됩니다.</div>
          </li>
          <li>
            <div className="flex gap-2">
              <input value={code} onChange={(event) => setCode(event.target.value)} placeholder="인증 코드 붙여넣기" autoComplete="off" spellCheck={false}
                className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[12px] outline-none focus:border-primary"
                onKeyDown={(event) => { if (event.key === 'Enter') void flow.submit(code); }} />
              <button type="button" className={`${button} bg-primary text-primary-foreground`} disabled={!code.trim() || flow.stage === 'submitting'} onClick={() => { void flow.submit(code); }}>
                {flow.stage === 'submitting' ? <Loader2 size={13} className="animate-spin" /> : null} 확인
              </button>
            </div>
            {flow.stage === 'submitting' ? <div className="mt-1 text-[11px] text-muted-foreground">로그인을 확인하는 중입니다 (최대 1분 정도).</div> : null}
          </li>
        </ol>
      ) : null}

      {flow.stage === 'done' ? (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-emerald-600"><CheckCircle2 size={15} /> 로그인 완료 — 이제 Gemini를 쓸 수 있습니다.</div>
          {onClose ? <button type="button" className={`${button} border border-border`} onClick={onClose}>닫기</button> : null}
        </div>
      ) : null}
    </div>
  );
}
