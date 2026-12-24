import { Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { usePasskeyOffer } from '@/modules/auth/hooks/usePasskeyOffer';

/** Rendered by ProtectedRoute over the workbench on a tablet that is not registered for fingerprint / face sign-in yet. */
export default function PasskeyOffer() {
  const { t } = useTranslation('auth');
  const { open, busy, error, register, dismiss } = usePasskeyOffer();
  if (!open) return null;
  return (
    <div role="dialog" aria-label={t('login.passkey.offerTitle')} data-testid="passkey-offer" className="fixed bottom-4 right-4 z-[70] w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-4 shadow-xl">
      <div className="flex items-center gap-2 text-sm font-semibold text-foreground"><Fingerprint className="h-5 w-5 text-primary" />{t('login.passkey.offerTitle')}</div>
      <p className="mt-1 text-sm text-muted-foreground">{t('login.passkey.offerText')}</p>
      {error ? <p role="alert" className="mt-2 text-sm text-destructive">{error}</p> : null}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" disabled={busy} onClick={dismiss} className="h-9 rounded-md px-3 text-sm text-muted-foreground hover:bg-muted">{t('login.passkey.later')}</button>
        <button type="button" disabled={busy} onClick={() => { void register(); }} className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-60">{busy ? t('login.passkey.registering') : t('login.passkey.register')}</button>
      </div>
    </div>
  );
}
