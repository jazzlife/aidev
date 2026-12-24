/**
 * The browser's half of fingerprint / face sign-in (WebAuthn passkeys; the server's half is the gateway's passkeys.ts):
 * asking the device to create or use its key, and what this device remembers about it. Private to the auth module.
 */
import { api } from '@/shared/api';
import { isHandheldDevice } from '@/shared/utils';

type OptionsPayload<T> = { options: T; state: string; error?: string };
type CredentialRef = { id: string; type: 'public-key'; transports?: AuthenticatorTransport[] };
type CreationOptionsJson = Omit<PublicKeyCredentialCreationOptions, 'challenge' | 'user' | 'excludeCredentials'> & {
  challenge: string;
  user: { id: string; name: string; displayName: string };
  excludeCredentials?: CredentialRef[];
};
type RequestOptionsJson = { challenge: string; rpId?: string; timeout?: number; userVerification?: UserVerificationRequirement };

const toBytes = (value: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};
const toBase64Url = (value: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const isDomError = (error: unknown, name: string) => error instanceof DOMException && error.name === name;

/** A phone or tablet with a fingerprint, face or screen lock the browser can ask for. */
export async function canUsePasskey(): Promise<boolean> {
  if (!isHandheldDevice() || typeof PublicKeyCredential === 'undefined') {
    return false;
  }
  return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
}

//----------------- WHAT THIS DEVICE REMEMBERS ------------

// The id of the passkey registered here ('known' when the device already had one but would not say which).
const DEVICE_PASSKEY_KEY = 'aidev-passkey';
const OFFER_DISMISSED_KEY = 'aidev-passkey-offer-dismissed';

export const readDevicePasskey = (): string | null => localStorage.getItem(DEVICE_PASSKEY_KEY);
export const forgetDevicePasskey = (): void => {
  localStorage.removeItem(DEVICE_PASSKEY_KEY);
  localStorage.removeItem(OFFER_DISMISSED_KEY);
};
export const isPasskeyOfferDismissed = (): boolean => localStorage.getItem(OFFER_DISMISSED_KEY) !== null;
export const dismissPasskeyOffer = (): void => localStorage.setItem(OFFER_DISMISSED_KEY, '1');

// The sign-in screen asks by itself once per page load (Safari allows no more without a tap), never after signing out.
let mayPrompt = true;
export const holdPasskeyPrompt = (): void => { mayPrompt = false; };
export const takePasskeyPrompt = (): boolean => {
  const may = mayPrompt && readDevicePasskey() !== null;
  mayPrompt = false;
  return may;
};

// ---------------------------

//----------------- CEREMONIES ------------

/** A name the person recognizes in the list of registered devices. */
function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/iPad|Macintosh/.test(ua)) return 'iPad';
  return /Android.+Mobile/.test(ua) ? 'Android 폰' : 'Android 태블릿';
}

async function readOptions<T>(response: Response): Promise<OptionsPayload<T>> {
  const payload = await response.json().catch(() => null) as OptionsPayload<T> | null;
  if (!response.ok || !payload?.options) {
    throw new Error(payload?.error ?? `HTTP ${response.status}`);
  }
  return payload;
}

/** Registers this device for the signed-in account. False when the person dismissed the device's prompt. */
export async function registerDevicePasskey(): Promise<boolean> {
  const { options, state } = await readOptions<CreationOptionsJson>(await api.auth.passkeys.registerOptions());
  let credential: PublicKeyCredential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: toBytes(options.challenge),
        user: { ...options.user, id: toBytes(options.user.id) },
        excludeCredentials: options.excludeCredentials?.map((key) => ({ ...key, id: toBytes(key.id) })),
      },
    }) as PublicKeyCredential | null;
  } catch (error) {
    if (isDomError(error, 'NotAllowedError')) return false;
    if (isDomError(error, 'InvalidStateError')) {
      // already registered: from Safari before the home-screen app, or on another device sharing the keychain
      localStorage.setItem(DEVICE_PASSKEY_KEY, 'known');
      return true;
    }
    throw error;
  }
  if (!credential) return false;
  const attestation = credential.response as AuthenticatorAttestationResponse;
  const response = await api.auth.passkeys.register(state, {
    id: credential.id,
    rawId: credential.id,
    type: credential.type,
    clientExtensionResults: {},
    response: {
      clientDataJSON: toBase64Url(attestation.clientDataJSON),
      attestationObject: toBase64Url(attestation.attestationObject),
      transports: attestation.getTransports?.() ?? [],
    },
  }, deviceName());
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(payload?.error ?? `HTTP ${response.status}`);
  }
  localStorage.setItem(DEVICE_PASSKEY_KEY, credential.id);
  return true;
}

/** Has the device sign the server's challenge. Null when the person dismissed the prompt or no key is registered here. */
export async function getPasskeyAssertion(): Promise<{ state: string; response: unknown } | null> {
  const { options, state } = await readOptions<RequestOptionsJson>(await api.auth.passkeys.loginOptions());
  let credential: PublicKeyCredential | null;
  try {
    credential = await navigator.credentials.get({
      publicKey: { ...options, challenge: toBytes(options.challenge) },
    }) as PublicKeyCredential | null;
  } catch (error) {
    if (isDomError(error, 'NotAllowedError')) return null;
    throw error;
  }
  if (!credential) return null;
  const assertion = credential.response as AuthenticatorAssertionResponse;
  // remembered here too: a key synced from another device then prompts by itself next time
  localStorage.setItem(DEVICE_PASSKEY_KEY, credential.id);
  return {
    state,
    response: {
      id: credential.id,
      rawId: credential.id,
      type: credential.type,
      clientExtensionResults: {},
      response: {
        clientDataJSON: toBase64Url(assertion.clientDataJSON),
        authenticatorData: toBase64Url(assertion.authenticatorData),
        signature: toBase64Url(assertion.signature),
        userHandle: assertion.userHandle ? toBase64Url(assertion.userHandle) : undefined,
      },
    },
  };
}

// ---------------------------
