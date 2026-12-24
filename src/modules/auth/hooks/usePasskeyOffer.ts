import { useEffect, useState } from 'react';

import { canUsePasskey, dismissPasskeyOffer, isPasskeyOfferDismissed, readDevicePasskey, registerDevicePasskey } from '@/modules/auth/passkey';
import { api } from '@/shared/api';

/**
 * Used by both apps' signed-in shells: offers, once per device, to register a phone or tablet for fingerprint / face
 * sign-in. "Later" is remembered; the settings keep the choice.
 */
export function usePasskeyOffer() {
  // whether the offer is on screen
  const [open, setOpen] = useState(false);
  // the device's prompt is open: the buttons wait
  const [busy, setBusy] = useState(false);
  // why registering failed
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (readDevicePasskey() || isPasskeyOfferDismissed()) return;
    // the list request tells whether this server has passkeys at all
    void canUsePasskey()
      .then(async (usable) => { if (usable && (await api.auth.passkeys.list()).ok) setOpen(true); })
      .catch(() => undefined);
  }, []);

  const dismiss = () => { dismissPasskeyOffer(); setOpen(false); };
  const register = async () => {
    setBusy(true);
    setError(null);
    try {
      if (await registerDevicePasskey()) setOpen(false);
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : String(caughtError));
    } finally {
      setBusy(false);
    }
  };
  return { open, busy, error, register, dismiss };
}
