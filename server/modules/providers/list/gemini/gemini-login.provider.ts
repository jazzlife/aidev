import crypto from 'node:crypto';
import os from 'node:os';

import pty, { type IPty } from 'node-pty';

import { buildAgyEnv, getAgyCommand } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import { forgetGeminiAuthStatus, GeminiProviderAuth } from '@/modules/providers/list/gemini/gemini-auth.provider.js';
import { providerUsageLimitsService } from '@/modules/providers/services/provider-usage-limits.service.js';

/**
 * In-app Gemini sign-in (no terminal; the mobile app too). The runtime drives the
 * Antigravity CLI's own login in a private pseudo-terminal: it picks "Google OAuth",
 * hands the sign-in address to the UI, and types the authorization code the user
 * pastes back. agy shows that code on its own page (antigravity.google/oauth-callback)
 * when it runs over SSH, so the login is started as if it did — a container has no
 * browser for a loopback callback. agy draws the address wrapped inside a box, which a
 * terminal can neither click nor copy whole; asked for terminal hyperlinks (OSC 8) it
 * also sends the whole address in the link, which is where it is read from here.
 * One login at a time; an abandoned one is killed after LOGIN_TTL_MS.
 */
type ActiveLogin = { id: string; pty: IPty; output: string; raw: string; url: string | null; timer: NodeJS.Timeout; submitting: boolean };

const LOGIN_TTL_MS = 10 * 60 * 1000;
const URL_WAIT_MS = 45_000;
const SIGN_IN_WAIT_MS = 90_000;
const SIGN_IN_POLL_MS = 2_500;
/** The pause between typing the code and pressing Enter (the CLI takes a paste in as one input first). */
const ENTER_DELAY_MS = 400;
// Tall enough that agy's box shows the whole page without scrolling.
const PTY_COLS = 200;
const PTY_ROWS = 200;

/** agy's login menu, the address's OSC 8 link, and its answers to a wrong code (agy 1.5.25). */
const LOGIN_MENU = /Select login method/;
// up to the link's terminator: output arrives in chunks, and a chunk may end inside the address
const SIGN_IN_LINK = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\x07\x1b\s]+)(?:\x1b\\|\x07)/;
const CODE_REFUSED = /Got an error:[^\n]*|Invalid authorization code[^\n]*|Missing authorization code[^\n]*|login cancelled[^\n]*|cannot sign in[^\n]*/i;

let active: ActiveLogin | null = null;

/** Terminal output → plain text: cursor-forward becomes a space, every other escape is dropped. */
function toPlainText(chunk: string) {
  return chunk
    .replace(/\x1b\[(\d*)C/g, (_match, count: string) => ' '.repeat(Math.min(Number(count || 1), 8)))
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[78=>()]/g, '');
}

function stop(login: ActiveLogin | null) {
  if (!login) return;
  clearTimeout(login.timer);
  try { login.pty.kill(); } catch { /* already gone */ }
  if (active === login) active = null;
}

/**
 * Resolves with the first match of `pattern` in the login's output (`raw`: with its escape sequences), or rejects
 * after `timeoutMs` or when agy exits.
 */
function waitFor(login: ActiveLogin, pattern: RegExp, timeoutMs: number, fromIndex = 0, raw = false): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const match = (raw ? login.raw : login.output).slice(fromIndex).match(pattern);
      if (match) { cleanup(); resolve(match); }
    };
    const onExit = () => { cleanup(); reject(new Error(`로그인 프로세스가 종료되었습니다: ${login.output.slice(-300).replace(/\s+/g, ' ').trim()}`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('시간 초과')); }, timeoutMs);
    const dataSub = login.pty.onData(check);
    const exitSub = login.pty.onExit(onExit);
    function cleanup() { clearTimeout(timer); dataSub.dispose(); exitSub.dispose(); }
    check();
  });
}

/** Whether agy answers as signed in now (asked afresh, not from the status cache). */
async function isSignedIn(): Promise<boolean> {
  forgetGeminiAuthStatus();
  return (await new GeminiProviderAuth().getStatus()).authenticated;
}

/** Used by the provider routes for the in-app Gemini login (`/api/providers/gemini/login/*`). */
export const geminiLoginService = {
  /** Starts agy's login and returns the Google sign-in address the user must open. */
  async start(): Promise<{ loginId: string; url: string }> {
    stop(active);
    // a signed-in agy opens its chat screen, not the login menu; switching accounts starts with a logout
    if (await isSignedIn().catch(() => false)) {
      throw new Error('이미 Gemini에 로그인되어 있습니다. 다른 계정으로 바꾸려면 먼저 로그아웃하세요.');
    }
    console.log('[GeminiProvider] in-app login started');
    const env = buildAgyEnv({
      TERM: 'xterm-256color',
      // nothing to open here; agy prints the address instead
      BROWSER: 'true',
      // agy shows the code on its own page (and asks for it back) when it runs over SSH
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 22',
      SSH_TTY: '/dev/pts/0',
      // the address in full, as a terminal hyperlink
      AGY_CLI_FORCE_OSC8: '1',
    }) as Record<string, string>;
    delete env.DISPLAY;
    const child = pty.spawn(getAgyCommand(), [], { name: 'xterm-256color', cols: PTY_COLS, rows: PTY_ROWS, cwd: os.homedir(), env });
    const login: ActiveLogin = { id: crypto.randomUUID(), pty: child, output: '', raw: '', url: null, timer: setTimeout(() => stop(login), LOGIN_TTL_MS), submitting: false };
    child.onData((chunk) => {
      login.output += toPlainText(chunk);
      if (login.output.length > 200_000) login.output = login.output.slice(-100_000);
      // only until the address is known: what comes after is matched in plain text
      if (!login.url) login.raw = (login.raw + chunk).slice(-200_000);
    });
    child.onExit(() => { if (active === login) { clearTimeout(login.timer); active = null; } });
    active = login;
    try {
      const link = waitFor(login, SIGN_IN_LINK, URL_WAIT_MS, 0, true);
      link.catch(() => undefined);
      const opened = await Promise.race([
        waitFor(login, LOGIN_MENU, URL_WAIT_MS).then(() => 'menu' as const),
        link.then(() => 'url' as const),
      ]);
      if (opened === 'menu') {
        // "Google OAuth" is the first entry and already selected
        login.pty.write('\r');
      }
      const url = (await link)[1];
      login.url = url;
      login.raw = '';
      return { loginId: login.id, url };
    } catch (error) {
      stop(login);
      throw new Error(`로그인 주소를 받지 못했습니다 (${error instanceof Error ? error.message : String(error)})`);
    }
  },

  /** Types the pasted authorization code and waits until agy answers as signed in. */
  async submitCode(loginId: string, code: string): Promise<{ authenticated: true }> {
    const login = active;
    if (!login || login.id !== loginId) throw new Error('로그인 세션이 없거나 만료되었습니다. 다시 시작하세요.');
    const trimmed = code.trim();
    if (!trimmed || trimmed.length > 2000 || /\s/.test(trimmed)) throw new Error('인증 코드 형식이 올바르지 않습니다.');
    // one code per attempt: a second request (a double click) would type the code into the CLI again
    if (login.submitting) throw new Error('이미 인증 코드를 확인하는 중입니다.');
    login.submitting = true;
    const from = login.output.length;
    login.pty.write(trimmed);
    await new Promise((resolve) => setTimeout(resolve, ENTER_DELAY_MS));
    login.pty.write('\r');
    let polling = true;
    try {
      // agy's screen after a good code is not a fixed text; whether it now answers as signed in is
      const signedIn = (async () => {
        const deadline = Date.now() + SIGN_IN_WAIT_MS;
        while (polling && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, SIGN_IN_POLL_MS));
          if (polling && await isSignedIn().catch(() => false)) return true;
        }
        throw new Error('시간 초과');
      })();
      const refusal = waitFor(login, CODE_REFUSED, SIGN_IN_WAIT_MS, from).then((failure) => { throw new Error(failure[0].trim()); });
      // the losing waiter rejects when the pty is stopped below; that is expected, not an error
      signedIn.catch(() => undefined);
      refusal.catch(() => undefined);
      await Promise.race([signedIn, refusal]);
      // perhaps another account: the drawer's numbers of the one before do not carry over
      providerUsageLimitsService.forget('gemini');
      console.log('[GeminiProvider] in-app login completed');
      return { authenticated: true };
    } catch (error) {
      // what agy showed after the code (no address, no code), so a login that did not go through can be told apart
      const shown = login.output.slice(from).replace(/https:\/\/\S+/g, '(url)').replace(trimmed, '(code)').replace(/\s+/g, ' ').trim().slice(-300);
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[GeminiProvider] in-app login did not complete: ${reason}${shown ? ` — CLI: ${shown}` : ''}`);
      if (reason === '시간 초과') throw new Error(`Gemini가 ${SIGN_IN_WAIT_MS / 1000}초 안에 로그인을 마치지 않았습니다${shown ? ` (CLI 화면: ${shown.slice(-160)})` : ''}. 다시 시작해 주세요.`);
      throw new Error(`${reason} — 「다시 시작」으로 새 로그인 페이지를 열어 그 페이지의 코드를 붙여 넣어 주세요.`);
    } finally {
      polling = false;
      stop(login);
    }
  },

  cancel(loginId: string) {
    if (active?.id === loginId) stop(active);
  },
};
