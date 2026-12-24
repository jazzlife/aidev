import { useCallback, useEffect, useState } from 'react';

import { useAuth } from '@/modules/auth/context/AuthContext';
import { canUsePasskey, takePasskeyPrompt } from '@/modules/auth/passkey';

/**
 * Used by both sign-in screens (LoginForm and the mobile LoginScreen): the fingerprint / face button's state. On a
 * device registered before, the device's prompt opens by itself when the login has run out.
 */
export function usePasskeyLogin() {
  const { loginWithPasskey } = useAuth();
  // whether this device has a sensor or screen lock to ask: no button without one
  const [available, setAvailable] = useState(false);
  // the device's prompt is open or its answer is being checked: the button waits
  const [busy, setBusy] = useState(false);
  // why the last try failed, in the server's words; empty after a dismissed prompt
  const [error, setError] = useState('');

  const signIn = useCallback(async () => {
    setBusy(true);
    setError('');
    const result = await loginWithPasskey();
    setBusy(false);
    if (!result.success) {
      setError(result.error);
    }
  }, [loginWithPasskey]);

  useEffect(() => {
    void canUsePasskey().then((usable) => {
      setAvailable(usable);
      if (usable && takePasskeyPrompt()) {
        void signIn();
      }
    });
    // once, when the sign-in screen opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { available, busy, error, signIn };
}
