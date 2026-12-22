import { useEffect, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useVoiceConfig } from '@/modules/settings/hooks/useVoiceConfig';
import { api, readApiJson } from '@/shared/api';
import { useUiPreferences, useSetUiPreference } from '@/shared/context/UiPreferencesContext';
import { Button } from '@/shared/ui/Button';

const inputClass =
  'w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';

type VoiceAccess = 'off' | 'admin' | 'on';
/** The gateway's answer: `configured` and `access` come only to administrators. */
type ServerVoiceStatus = { allowed: boolean; configured?: boolean; access?: VoiceAccess };

function Field({ label, ...props }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <input className={inputClass} {...props} />
    </label>
  );
}

/** Administrators: the server's OpenAI key (never shown back) and which accounts may use it. */
function ServerVoiceAdmin({ status, onSaved }: { status: ServerVoiceStatus; onSaved: (next: ServerVoiceStatus) => void }) {
  const { t } = useTranslation('settings');
  // A new key being typed; empty keeps the saved one.
  const [apiKey, setApiKey] = useState('');
  // The switch as chosen in the form, saved together with the key.
  const [access, setAccess] = useState<VoiceAccess>(status.access ?? 'off');
  // The save in flight and its failure, shown under the button.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await readApiJson<ServerVoiceStatus>(await api.serverVoice.save({ ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), access }));
      setApiKey('');
      onSaved(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection title={t('voiceSettings.serverAdminTitle')} description={t('voiceSettings.serverAdminDescription')}>
      <div className="space-y-4 rounded-lg border border-border p-3">
        <Field
          label={status.configured ? t('voiceSettings.serverKeySaved') : t('voiceSettings.serverKeyMissing')}
          type="password"
          autoComplete="off"
          placeholder="sk-…"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
        <label className="block space-y-1">
          <span className="text-sm font-medium text-foreground">{t('voiceSettings.serverAccess')}</span>
          <select className={inputClass} value={access} onChange={(e) => setAccess(e.target.value as VoiceAccess)}>
            <option value="off">{t('voiceSettings.serverAccessOff')}</option>
            <option value="admin">{t('voiceSettings.serverAccessAdmin')}</option>
            <option value="on">{t('voiceSettings.serverAccessOn')}</option>
          </select>
        </label>
        <Button type="button" disabled={busy || (!apiKey.trim() && access === status.access)} onClick={() => void save()}>
          {busy ? t('voiceSettings.saving') : t('voiceSettings.save')}
        </Button>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    </SettingsSection>
  );
}

/** Rendered by Settings for the "voice" tab: the voice switch, whether the server's voice serves this account, and an optional own backend. */
export default function VoiceSettingsTab() {
  const { t } = useTranslation('settings');
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  const { config, update } = useVoiceConfig();
  const voiceEnabled = preferences.voiceEnabled;
  // Whether the gateway's OpenAI key serves this account (null until known or when the gateway does not answer).
  const [server, setServer] = useState<ServerVoiceStatus | null>(null);

  useEffect(() => {
    let alive = true;
    api.serverVoice.status()
      .then((response) => readApiJson<ServerVoiceStatus>(response))
      .then((status) => { if (alive) setServer(status); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  const ownBackend = Boolean(config.baseUrl.trim());

  return (
    <div className="space-y-8">
      <SettingsSection title={t('voiceSettings.title')} description={t('voiceSettings.description')}>
        <div className="flex items-center justify-between rounded-lg border border-border p-3">
          <div className="pr-3">
            <div className="text-sm font-medium text-foreground">{t('voiceSettings.enable')}</div>
            <div className="text-xs text-muted-foreground">{t('voiceSettings.enableDescription')}</div>
          </div>
          <SettingsToggle
            checked={voiceEnabled}
            onChange={(v) => setPreference('voiceEnabled', v)}
            ariaLabel={t('voiceSettings.enable')}
          />
        </div>
        {server && (
          <div className="rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
            {ownBackend
              ? t('voiceSettings.statusOwnBackend')
              : server.allowed
                ? t('voiceSettings.statusServer')
                : t('voiceSettings.statusUnavailable')}
          </div>
        )}
      </SettingsSection>

      {server?.access !== undefined && <ServerVoiceAdmin status={server} onSaved={setServer} />}

      {voiceEnabled && (
        <details open={ownBackend} className="space-y-3">
          <summary className="cursor-pointer text-sm font-semibold uppercase tracking-wider text-muted-foreground">
            {t('voiceSettings.backendTitle')}
          </summary>
          <div className="mt-3 space-y-4">
            <p className="text-sm text-muted-foreground">{t('voiceSettings.backendDescription')}</p>
            <Field
              label={t('voiceSettings.baseUrl')}
              placeholder="https://api.openai.com/v1"
              value={config.baseUrl}
              onChange={(e) => update({ baseUrl: e.target.value })}
            />
            <Field
              label={t('voiceSettings.apiKey')}
              type="password"
              autoComplete="off"
              placeholder="sk-…"
              value={config.apiKey}
              onChange={(e) => update({ apiKey: e.target.value })}
            />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
              <Field
                label={t('voiceSettings.sttModel')}
                placeholder="gpt-transcribe"
                value={config.sttModel}
                onChange={(e) => update({ sttModel: e.target.value })}
              />
              <Field
                label={t('voiceSettings.ttsModel')}
                placeholder="gpt-realtime-2.1-mini"
                value={config.ttsModel}
                onChange={(e) => update({ ttsModel: e.target.value })}
              />
              <Field
                label={t('voiceSettings.voice')}
                placeholder="marin"
                value={config.ttsVoice}
                onChange={(e) => update({ ttsVoice: e.target.value })}
              />
              <Field
                label={t('voiceSettings.format')}
                placeholder="mp3"
                value={config.ttsFormat}
                onChange={(e) => update({ ttsFormat: e.target.value })}
              />
            </div>
            <p className="text-xs text-muted-foreground">{t('voiceSettings.note')}</p>
          </div>
        </details>
      )}
    </div>
  );
}
