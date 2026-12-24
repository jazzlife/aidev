import { usePasskeyOffer } from '@/modules/chat-core';
import { BottomSheet } from '@m/components/BottomSheet';

/** Mounted once around the signed-in screens: offers to register this phone for fingerprint / face sign-in. */
export function PasskeyOffer() {
  const { open, busy, error, register, dismiss } = usePasskeyOffer();
  return (
    <BottomSheet open={open} onClose={dismiss} title="다음부터 지문·얼굴로 로그인">
      <div className="text-muted">이 기기를 등록하면 비밀번호 대신 지문·얼굴이나 화면 잠금으로 로그인합니다. 설정에서 언제든 바꿀 수 있습니다.</div>
      {error ? <div className="mt-2 text-danger" role="alert">{error}</div> : null}
      <div className="mt-4 flex gap-2">
        <button type="button" disabled={busy} onClick={dismiss} className="h-12 flex-1 rounded-xl border border-line text-[15px]">나중에</button>
        <button type="button" disabled={busy} onClick={() => { void register(); }} className="h-12 flex-1 rounded-xl bg-accent text-[15px] font-semibold text-accent-ink disabled:opacity-50">{busy ? '등록하는 중…' : '이 기기 등록'}</button>
      </div>
    </BottomSheet>
  );
}
