import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { ClipboardEvent, FormEvent } from 'react';
import { beforeEach, test, vi } from 'vitest';

import type * as AidevRouter from '@/modules/aidev-router';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project } from '@/shared/types';

/**
 * Chat attachments take videos: a file up to 90MB attaches, a larger one is named with the reason instead of
 * vanishing, and each file is uploaded in its own request so several videos never exceed Cloudflare's 100MB.
 */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

const uploads = vi.hoisted(() => ({ forms: [] as FormData[] }));
vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: [] }),
        saveDraft: () => okJson({ success: true }),
        deleteDraft: () => okJson({ success: true }),
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      commands: { list: () => okJson({ success: true, commands: [] }) },
      assets: {
        uploadFiles: (form: FormData) => {
          uploads.forms.push(form);
          const file = form.get('files') as File;
          return okJson({ attachments: [{ path: `/assets/${file.name}`, name: file.name, mimeType: file.type }] });
        },
      },
      files: { search: () => okJson({ success: true, files: [] }) },
    },
  };
});

vi.mock('@/modules/aidev-router', async (importOriginal) => ({
  ...(await importOriginal<typeof AidevRouter>()),
  useAidevRouting: () => ({ beforeSend: async () => null }),
  usePrejudge: () => undefined,
}));

const sized = (name: string, type: string, megabytes: number) => {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: megabytes * 1024 * 1024 });
  return file;
};

const pasteFiles = (files: File[]) => ({ clipboardData: { items: [], files } }) as unknown as ClipboardEvent<HTMLTextAreaElement>;

function renderComposer(sent: Array<Record<string, unknown>>) {
  return renderHook(() => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: { id: 'session-a' },
    currentSessionId: 'session-a',
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: (message: unknown) => { sent.push(message as Record<string, unknown>); },
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }));
}

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  uploads.forms = [];
});

test('a video under the limit attaches; one over it is named with the reason', async () => {
  const view = renderComposer([]);

  await act(async () => { view.result.current.handlePaste(pasteFiles([sized('clip.mp4', 'video/mp4', 40), sized('long.mov', 'video/quicktime', 91)])); });
  assert.deepEqual(view.result.current.attachedFiles.map((file) => file.name), ['clip.mp4']);
  assert.equal(view.result.current.fileErrors.get('long.mov'), 'File too large (max 90MB)');

  await act(async () => { view.result.current.handlePaste(pasteFiles([sized('short.webm', 'video/webm', 5)])); });
  assert.equal(view.result.current.fileErrors.size, 0, 'the next attach clears the last error');
});

test('each attachment is uploaded in its own request', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const view = renderComposer(sent);

  await act(async () => { view.result.current.handlePaste(pasteFiles([sized('a.mp4', 'video/mp4', 60), sized('b.mp4', 'video/mp4', 60)])); });
  await act(async () => { view.result.current.setInput('이 두 영상 비교해줘'); });
  await act(async () => { await view.result.current.handleSubmit({ preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>); });

  await vi.waitFor(() => assert.equal(sent.length, 1));
  assert.deepEqual(uploads.forms.map((form) => (form.getAll('files') as File[]).map((file) => file.name)), [['a.mp4'], ['b.mp4']]);
  assert.match(JSON.stringify(sent[0]), /\/assets\/a\.mp4.*\/assets\/b\.mp4/);
});
