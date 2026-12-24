import { Fingerprint, X } from 'lucide-react';

import { usePasskeys } from '@/modules/chat-core';

/** Used by the settings screen: the devices that sign in with a fingerprint or face, adding this one and removing any. */
export function PasskeySection() {
  const { passkeys, available, busy, error, register, remove, deviceId } = usePasskeys();
  if (!passkeys) return null;
  const registeredHere = deviceId === 'known' || passkeys.some((key) => key.id === deviceId);
  return (
    <section data-testid="passkey-settings">
      <div className="text-[12px] uppercase tracking-wide text-muted mb-2">지문·얼굴 로그인</div>
      <div className="rounded-xl2 border border-line bg-surface divide-y divide-line">
        {passkeys.map((key) => (
          <div key={key.id} className="flex items-center gap-2 pl-4 pr-1 py-1.5">
            <Fingerprint size={16} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate text-[15px]">{key.name}{key.id === deviceId ? ' (이 기기)' : ''} <span className="text-[12px] text-muted">{new Date(key.lastUsedAt ?? key.createdAt).toLocaleDateString('ko-KR')}</span></span>
            <button type="button" aria-label={`${key.name} 등록 해제`} disabled={busy} onClick={() => { void remove(key.id); }} className="m-touch flex shrink-0 items-center justify-center text-muted"><X size={16} /></button>
          </div>
        ))}
        {passkeys.length === 0 ? <div className="px-4 py-3 text-[13px] text-muted">등록된 기기가 없습니다. 등록하면 비밀번호 없이 로그인합니다.</div> : null}
        {available && !registeredHere ? <button type="button" disabled={busy} onClick={() => { void register(); }} className="w-full px-4 py-3 text-left text-[15px] text-accent disabled:opacity-50">{busy ? '등록하는 중…' : '이 기기 등록'}</button> : null}
      </div>
      {error ? <div className="mt-2 text-[13px] text-danger" role="alert">{error}</div> : null}
    </section>
  );
}
