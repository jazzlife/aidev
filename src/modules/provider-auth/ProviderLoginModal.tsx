import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { StandaloneShell } from '@/modules/standalone-shell';
import { ClaudeLoginPanel, GeminiLoginPanel, OpenCodeLoginPanel } from '@/modules/aidev-router';
import { IS_PLATFORM } from '@/shared/utils';
import type { LLMProvider } from '@/shared/types';

/**
 * For empty shell instances where no project is provided,
 * we use a default project object to ensure the shell can still function.
 * This prevents errors related to missing project data.
 *
 * `projectId` is set to a well-known sentinel ('default') because the empty
 * shell doesn't correspond to any real project row in the database; any API
 * call that routes through this placeholder must tolerate a missing match.
 */
const DEFAULT_PROJECT_FOR_EMPTY_SHELL = {
  projectId: 'default',
  displayName: 'default',
  fullPath: IS_PLATFORM ? '/workspace' : '',
  path: IS_PLATFORM ? '/workspace' : '',
};

type ProviderLoginModalProps = {
  isOpen: boolean;
  onClose: () => void;
  provider?: LLMProvider;
  onComplete?: (exitCode: number) => void;
  customCommand?: string;
  isAuthenticated?: boolean;
};

const getProviderCommand = ({
  provider,
  customCommand,
  isAuthenticated: _isAuthenticated,
}: {
  provider: LLMProvider;
  customCommand?: string;
  isAuthenticated: boolean;
}) => {
  if (customCommand) {
    return customCommand;
  }

  if (provider === 'claude') {
    return 'claude --dangerously-skip-permissions /login';
  }

  if (provider === 'cursor') {
    return 'cursor-agent login';
  }

  if (provider === 'codex') {
    // A web runtime cannot receive Codex's loopback OAuth callback from the
    // user's browser. Device authorization keeps the login entirely on the
    // public auth page and prints a one-time code in this terminal.
    return 'codex login --device-auth';
  }

  if (provider === 'opencode') {
    return 'opencode auth login';
  }

  if (provider === 'gemini') {
    // only with a custom command: the modal signs Gemini in through its in-app panel
    return 'agy';
  }

  return 'claude --dangerously-skip-permissions /login';
};

const getProviderTitle = (provider: LLMProvider) => {
  if (provider === 'claude') return 'Claude 로그인';
  if (provider === 'cursor') return 'Cursor CLI Login';
  if (provider === 'codex') return 'Codex CLI Login';
  if (provider === 'opencode') return 'OpenCode 로그인';
  if (provider === 'gemini') return 'Gemini 로그인';
  return 'Claude CLI Login';
};

/** Used by the onboarding and settings modules to run a provider's CLI login command in an embedded shell. */
export default function ProviderLoginModal({
  isOpen,
  onClose,
  provider = 'claude',
  onComplete,
  customCommand,
  isAuthenticated = false,
}: ProviderLoginModalProps) {
  const { t } = useTranslation();
  // OpenCode: the API-key panel first; its terminal login only when the user asks for it (an account sign-in)
  const [openCodeTerminal, setOpenCodeTerminal] = useState(false);
  if (!isOpen) {
    return null;
  }

  const command = getProviderCommand({ provider, customCommand, isAuthenticated });
  const title = getProviderTitle(provider);

  // closing returns OpenCode to its API-key panel for the next time the modal opens
  const close = () => { setOpenCodeTerminal(false); onClose(); };

  const handleComplete = (exitCode: number) => {
    onComplete?.(exitCode);
    // Keep the modal open so users can read terminal output before closing.
  };

  return (
    <div
      data-escape-layer
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black bg-opacity-50 max-md:items-stretch max-md:justify-stretch"
    >
      <div className="flex h-3/4 w-full max-w-4xl flex-col rounded-lg bg-white shadow-xl dark:bg-gray-800 max-md:m-0 max-md:h-full max-md:max-w-none max-md:rounded-none md:m-4 md:h-3/4 md:max-w-4xl md:rounded-lg">
        <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h3>
          <button
            onClick={close}
            className="text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-300"
            aria-label={t('common:misc.closeLoginModal')}
          >
            <X className="h-6 w-6" />
          </button>
        </div>

        {/* Nado AI Dev: Claude signs in through the in-app subscription login (1-year token stored by
            the runtime) instead of `claude /login` in a terminal, whose refresh-based login expires. */}
        {provider === 'claude' && !customCommand ? (
          <div className="flex-1 overflow-auto p-4"><ClaudeLoginPanel onClose={close} onDone={() => handleComplete(0)} /></div>
        ) : provider === 'gemini' && !customCommand ? (
          // Nado AI Dev: Gemini signs in through agy's own login driven by the runtime (address + pasted code)
          <div className="flex-1 overflow-auto p-4"><GeminiLoginPanel onClose={close} onDone={() => handleComplete(0)} /></div>
        ) : provider === 'opencode' && !customCommand && !openCodeTerminal ? (
          // Nado AI Dev: OpenCode signs in with a provider's API key; the terminal list hides OpenCode Go behind a search
          <div className="flex-1 overflow-auto p-4"><OpenCodeLoginPanel onClose={close} onDone={() => handleComplete(0)} onUseTerminal={() => setOpenCodeTerminal(true)} /></div>
        ) : (
          <div className="flex-1 overflow-hidden">
            <StandaloneShell project={DEFAULT_PROJECT_FOR_EMPTY_SHELL} command={command} onComplete={handleComplete} minimal={true} />
          </div>
        )}
      </div>
    </div>
  );
}
