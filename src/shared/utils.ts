import { createElement, lazy, Suspense, type ComponentType } from 'react';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

import { AIDEV_ENGINES } from '@/shared/constants';
import type { AidevEngine, Project, ProjectSession, ProviderUsageLimit } from '@/shared/types';

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- OFFERED PROVIDERS ------------

/**
 * Whether a provider id (from storage, a session row, a route plan) is one the platform offers — Claude, Codex or
 * Gemini, not Cursor or OpenCode. Use it before treating such a value as a pickable provider.
 */
export function isAidevEngine(value: unknown): value is AidevEngine {
  return (AIDEV_ENGINES as readonly unknown[]).includes(value);
}

// ---------------------------

//----------------- PROVIDER RUN SIGNALS ------------

/**
 * Narrows the `usageLimit` field of a provider `complete` event, which crosses the
 * websocket untyped. Returns null for anything that is not a limit report, so an
 * ordinary failed run is never mistaken for a refused one.
 */
export function parseProviderUsageLimit(value: unknown): ProviderUsageLimit | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { type?: unknown; resetsAt?: unknown };
  if (typeof candidate.type !== 'string') return null;
  return {
    type: candidate.type as ProviderUsageLimit['type'],
    resetsAt: typeof candidate.resetsAt === 'number' ? candidate.resetsAt : null,
  };
}

// ---------------------------

//----------------- PATH FORMATTING ------------

/**
 * Collapses a project path under the server's workspace root to `~`, dropping the
 * root segment entirely (e.g. `/home/user/workspaces/foo` with root
 * `/home/user/workspaces` becomes `~/foo`). Returns `fullPath` unchanged if `root`
 * is unknown or isn't a prefix of `fullPath`.
 */
export function collapseWorkspacesRoot(fullPath: string, root: string | null): string {
  if (!root) {
    return fullPath;
  }

  const normalizedRoot = root.endsWith('/') ? root.slice(0, -1) : root;
  if (fullPath === normalizedRoot) {
    return '~';
  }
  if (fullPath.startsWith(`${normalizedRoot}/`)) {
    return `~${fullPath.slice(normalizedRoot.length)}`;
  }
  return fullPath;
}

/**
 * The inverse of `collapseWorkspacesRoot` for a path the user typed: `~` and `~/x`
 * become the workspace root and `<root>/x`. Anything else (an absolute path, a
 * bare name) is returned unchanged. With no `root` the text is returned as is.
 */
export function expandWorkspacesRoot(input: string, root: string | null): string {
  if (!root) {
    return input;
  }
  const normalizedRoot = root.endsWith('/') ? root.slice(0, -1) : root;
  if (input === '~') {
    return normalizedRoot;
  }
  if (input.startsWith('~/')) {
    return `${normalizedRoot}/${input.slice(2)}`;
  }
  return input;
}

/**
 * Joins a folder name onto a directory path with the directory's own separator
 * (`\` for a Windows path that has no `/`), dropping trailing separators first.
 * Used by the project-creation wizard for new folders and the clone target.
 */
export function joinFolderPath(directoryPath: string, folderName: string): string {
  const normalizedDirectory = directoryPath.trim().replace(/[\\/]+$/, '');
  const separator = normalizedDirectory.includes('\\') && !normalizedDirectory.includes('/') ? '\\' : '/';
  return `${normalizedDirectory}${separator}${folderName.trim()}`;
}

// ---------------------------

//----------------- PROJECT ORDER ------------

/**
 * Compares two projects by the user's own arrangement (`order`, project ids). Projects it does not hold — added
 * after the user arranged the list — come last, by name. Use it inside each star group, never across them.
 */
export function compareByProjectOrder(
  order: readonly string[],
  a: { projectId: string; displayName: string },
  b: { projectId: string; displayName: string },
): number {
  const rank = (projectId: string) => {
    const index = order.indexOf(projectId);
    return index === -1 ? order.length : index;
  };
  return rank(a.projectId) - rank(b.projectId)
    || (a.displayName || a.projectId).localeCompare(b.displayName || b.projectId);
}

// ---------------------------

//----------------- GITHUB ------------

/**
 * The folder a clone lands in, as the server names it: the URL's last part
 * without trailing slashes and `.git`. Empty when the URL has no usable part.
 */
export function repoFolderName(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop() ?? '';
}

/**
 * Back from "GitHub로 로그인" the gateway appends `?github=connected&account=…` or
 * `?github=error&reason=…` to the page the login started from. Reads that outcome
 * once as a notice and removes it (and the `add`/`settings` markers that reopen the
 * clone tab or the settings) from the address bar. Null when there is no outcome.
 */
export function takeGithubReturn(): { text: string; error: boolean } | null {
  const params = new URLSearchParams(window.location.search);
  const result = params.get('github');
  if (!result) {
    return null;
  }
  const account = params.get('account');
  const notice = result === 'connected'
    ? { text: `GitHub 계정이 연결되었습니다${account ? ` (@${account})` : ''}`, error: false }
    : { text: `GitHub 로그인 실패: ${params.get('reason') || '알 수 없는 오류'}`, error: true };
  for (const key of ['github', 'account', 'reason', 'add', 'settings']) {
    params.delete(key);
  }
  const query = params.toString();
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  return notice;
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

// ---------------------------

//----------------- iOS HOME-SCREEN APP ------------

/**
 * True in an iPhone/iPad web app opened from the home screen. It has no browser chrome, so a page or file that
 * opens in the app's own window (a same-origin link, a download) replaces the app with no way back. Used by chat
 * to open such links in an in-app viewer and to save attachments through the share sheet instead.
 */
export function isIosHomeScreenApp(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) {
    return true;
  }
  // iPadOS reports itself as a Mac; the touch points tell it apart.
  return window.matchMedia?.('(display-mode: standalone)').matches === true
    && /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent)
    && navigator.maxTouchPoints > 1;
}

// ---------------------------

//----------------- PHONES AND TABLETS ------------

/**
 * True on a phone or a tablet, whatever its browser calls itself: an iPad's user agent is a Mac's and an Android
 * tablet's is often desktop Linux's, so the touch points decide between those. A touch-screen Windows PC is not one.
 * Used by the API helper to ask for the longer login, and by the auth module to offer fingerprint / face sign-in.
 */
export function isHandheldDevice(): boolean {
  return typeof navigator !== 'undefined'
    && /Android|iPhone|iPad|iPod|Macintosh|X11; Linux/.test(navigator.userAgent)
    && navigator.maxTouchPoints > 1;
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'NadoVibe';

/**
 * Resolves the human-readable label for a session, accounting for Cursor sessions that
 * carry a `name` instead of the summary the other providers return.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  if (session.__provider === 'cursor') {
    return (session.name as string) || 'Untitled Session';
  }

  return (session.summary as string) || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

// ---------------------------

//----------------- LAZY COMPONENTS ------------

/**
 * Wraps a heavy component so its code (and the libraries it pulls in, e.g. CodeMirror or xterm)
 * downloads the first time it renders instead of with the app's first screen. Renders nothing
 * while the code loads; props pass through unchanged. Call it once at module level, with a
 * PURE annotation so an app that never renders the result drops it, and render the result in
 * place of the eager component.
 */
export function lazyComponent<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const Loaded = lazy(async () => ({ default: await load() })) as unknown as ComponentType<P>;
  return function LazyComponent(props: P) {
    return createElement(Suspense, { fallback: null }, createElement(Loaded, props));
  };
}

// ---------------------------

//----------------- MICROPHONE ------------

/**
 * Opens the computer's own default input. Left to choose, Chromium prefers the microphone it used before (its own
 * ranking) over the system's, so a newly connected headset lost to a laptop's built-in one — silent under a closed lid
 * (2026-12-23). Only an exact 'default' overrides that; browsers without that id (Safari, Firefox) choose as before.
 * Call it from the user's click; dictation and voice chat both record through it.
 */
export async function openMicrophone(): Promise<MediaStream> {
  const audio = { echoCancellation: true, noiseSuppression: true };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: 'default' } } });
  } catch (error) {
    if ((error as { name?: string })?.name !== 'OverconstrainedError') throw error;
    return navigator.mediaDevices.getUserMedia({ audio });
  }
}

// About -50 dB: well under quiet speech, above what a covered or muted microphone gives.
const SILENCE_PEAK = 0.003;
// Long enough for a Bluetooth headset to switch to its microphone and for the user to start speaking.
const SILENCE_WARNING_MS = 4000;

/** Calls onSilent once when nothing is heard in the first seconds of a recording. Call the returned clean-up when it ends. */
export function warnWhenSilent(stream: MediaStream, onSilent: () => void): () => void {
  let context: AudioContext;
  let analyser: AnalyserNode;
  try {
    context = new AudioContext();
    analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
  } catch {
    return () => {}; // the recording matters more than this check
  }
  const samples = new Float32Array(analyser.fftSize);
  let silentMs = 0;
  const stop = () => {
    clearInterval(timer);
    if (context.state !== 'closed') void context.close();
  };
  const timer = setInterval(() => {
    // a context the browser has not started reads as zeros: that says nothing about the microphone
    if (context.state !== 'running') return;
    analyser.getFloatTimeDomainData(samples);
    if (samples.some((sample) => Math.abs(sample) > SILENCE_PEAK)) { stop(); return; }
    silentMs += 100;
    if (silentMs >= SILENCE_WARNING_MS) { stop(); onSilent(); }
  }, 100);
  return stop;
}
