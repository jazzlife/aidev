import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runAgy } from '@/modules/providers/list/gemini/gemini-acp.client.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

/**
 * agy keeps its sign-in in the OS keyring (or an encrypted file where there is
 * none), so the status cannot be read off a file. `agy usage --json` is the
 * lightest call that needs the sign-in: it answers the account's quota, or
 * "Please sign in …" without one. It goes over the network, so the answer is
 * kept for a minute.
 */
const STATUS_CACHE_MS = 60_000;
const SIGNED_OUT = /sign in|log ?in|not authenticated|unauthenticated/i;

type CredentialStatus = { authenticated: boolean; email: string | null; error?: string };

let installedCache: { at: number; installed: boolean } | null = null;
let credentialCache: { at: number; status: CredentialStatus } | null = null;

/**
 * The signed-in account's email, read from agy's own log (`applyAuthResult: email=…`)
 * — the only place the CLI records it. Newest log first; null when none says.
 */
async function readSignedInEmail(): Promise<string | null> {
  const logDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'log');
  let files: string[];
  try {
    files = (await readdir(logDir)).filter((name) => name.endsWith('.log'));
  } catch {
    return null;
  }
  const dated = await Promise.all(files.map(async (name) => {
    const filePath = path.join(logDir, name);
    return { filePath, mtime: await stat(filePath).then((info) => info.mtimeMs).catch(() => 0) };
  }));
  dated.sort((a, b) => b.mtime - a.mtime);
  for (const { filePath } of dated.slice(0, 30)) {
    const content = await readFile(filePath, 'utf8').catch(() => '');
    const matches = [...content.matchAll(/applyAuthResult: email=([^,\s]+)/g)];
    const email = matches.at(-1)?.[1];
    if (email) {
      return email;
    }
  }
  return null;
}

/** Drops the cached sign-in answer; used after a logout and by the in-app login flow when it finishes. */
export function forgetGeminiAuthStatus(): void {
  credentialCache = null;
}

export class GeminiProviderAuth implements IProviderAuth {
  private async checkInstalled(): Promise<boolean> {
    if (installedCache && Date.now() - installedCache.at < STATUS_CACHE_MS) {
      return installedCache.installed;
    }
    const result = await runAgy(['--version'], 10_000);
    const installed = result.code === 0;
    installedCache = { at: Date.now(), installed };
    return installed;
  }

  private async checkCredentials(): Promise<CredentialStatus> {
    if (credentialCache && Date.now() - credentialCache.at < STATUS_CACHE_MS) {
      return credentialCache.status;
    }
    const result = await runAgy(['usage', '--json'], 20_000);
    const output = `${result.stdout}\n${result.stderr}`.trim();
    let status: CredentialStatus;
    if (result.code === 0) {
      status = { authenticated: true, email: (await readSignedInEmail()) ?? 'Authenticated' };
    } else if (SIGNED_OUT.test(output)) {
      status = { authenticated: false, email: null, error: 'Gemini is not signed in' };
    } else {
      status = { authenticated: false, email: null, error: output.split('\n').filter(Boolean).at(-1) || 'Cannot reach Gemini' };
    }
    credentialCache = { at: Date.now(), status };
    return status;
  }

  async getStatus(): Promise<ProviderAuthStatus> {
    const installed = await this.checkInstalled();
    if (!installed) {
      return { installed, provider: 'gemini', authenticated: false, email: null, method: null, error: 'Antigravity CLI (agy) is not installed' };
    }
    const credentials = await this.checkCredentials();
    return {
      installed,
      provider: 'gemini',
      authenticated: credentials.authenticated,
      email: credentials.email,
      method: credentials.authenticated ? 'google_account' : null,
      error: credentials.authenticated ? undefined : credentials.error,
    };
  }

  /** agy's own `/logout` clears the stored sign-in (keyring or its fallback file). */
  async logout(): Promise<void> {
    await runAgy(['-p', '/logout'], 30_000);
    forgetGeminiAuthStatus();
  }
}
