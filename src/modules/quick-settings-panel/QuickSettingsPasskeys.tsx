import { Fingerprint, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { usePasskeys } from '@/modules/auth';

/** Rendered by QuickSettingsPanelView above the account: the devices that sign in with a fingerprint or face, adding a tablet and removing any. */
export default function QuickSettingsPasskeys() {
  const { t } = useTranslation('auth');
  const { passkeys, available, busy, error, register, remove, deviceId } = usePasskeys();
  const registeredHere = deviceId === 'known' || Boolean(passkeys?.some((key) => key.id === deviceId));
  const canRegister = available && !registeredHere;
  if (!passkeys || (passkeys.length === 0 && !canRegister)) return null;
  return (
    <div className="border-t border-border px-4 py-3" data-testid="quick-settings-passkeys">
      <div className="mb-1 flex items-center gap-1.5 text-xs text-muted-foreground"><Fingerprint className="h-3.5 w-3.5" />{t('login.passkey.devices')}</div>
      {passkeys.map((key) => (
        <div key={key.id} className="flex items-center gap-2 text-sm text-foreground">
          <span className="min-w-0 flex-1 truncate">{key.name}{key.id === deviceId ? ` (${t('login.passkey.thisDevice')})` : ''}</span>
          <button type="button" disabled={busy} aria-label={t('login.passkey.remove', { name: key.name })} onClick={() => { void remove(key.id); }} className="flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"><X className="h-4 w-4" /></button>
        </div>
      ))}
      {canRegister ? <button type="button" disabled={busy} onClick={() => { void register(); }} className="h-8 text-sm text-primary disabled:opacity-60">{busy ? t('login.passkey.registering') : t('login.passkey.register')}</button> : null}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
