import { useCallback, useEffect, useState } from 'react';

import { canUsePasskey, dismissPasskeyOffer, forgetDevicePasskey, readDevicePasskey, registerDevicePasskey } from '@/modules/auth/passkey';
import { api } from '@/shared/api';

type Passkey = { id: string; name: string; createdAt: number; lastUsedAt: number | null };

/**
 * Used by the mobile settings and the workbench's account panel: the devices registered for fingerprint / face
 * sign-in, adding this one and removing any (a lost phone is removed from another device).
 */
export function usePasskeys() {
  // the account's registered devices; null until loaded, and where the server has no passkeys
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  // whether this device can be registered
  const [available, setAvailable] = useState(false);
  // a request or the device's prompt is open: the buttons wait
  const [busy, setBusy] = useState(false);
  // why the last action failed
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await api.auth.passkeys.list();
    if (response.ok) {
      setPasskeys((await response.json() as { passkeys: Passkey[] }).passkeys);
    }
  }, []);
  useEffect(() => {
    void load().catch(() => undefined);
    void canUsePasskey().then(setAvailable);
  }, [load]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : String(caughtError));
    } finally {
      setBusy(false);
    }
  };
  const register = () => run(registerDevicePasskey);
  const remove = (id: string) => run(async () => {
    const response = await api.auth.passkeys.remove(id);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (id === readDevicePasskey()) {
      forgetDevicePasskey();
      // taken off on purpose: the next start must not offer it again
      dismissPasskeyOffer();
    }
  });

  const deviceId = readDevicePasskey();
  return { passkeys, available, busy, error, register, remove, deviceId };
}
