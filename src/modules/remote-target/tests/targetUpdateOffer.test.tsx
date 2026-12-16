import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as SharedApi from '@/shared/api';

/** "원격 대상": a runner release shipped while the panel stays open is offered as an update (2026-12-16). */
const { json, served } = vi.hoisted(() => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const file = (version: string) => ({ name: `aidev-runner-${version}-win-x64.exe`, platform: 'win-x64', version, size: 1, sha256: null });
  return { json, served: { files: [file('0.23.1')], file } };
});

vi.mock('@/shared/api', async (original) => {
  const real = await original<typeof SharedApi>();
  return {
    ...real,
    api: {
      ...real.api,
      targets: {
        ...real.api.targets,
        list: async () => json({ targets: [{
          id: 1, name: 'office', description: '', platform: 'windows', arch: 'x64', policy: 'full', paired: true, online: true, status: 'online',
          is_default: 0, shared_by: null, last_seen: Date.now(), pairing_code: null, pairing_expires: null, allowed_roots: [],
          capabilities: { runner: '0.23.1', os: 'windows' },
        }] }),
        runnerDownloads: async () => json({ files: served.files }),
        shares: async () => json({ shares: [] }),
      },
    },
  };
});
const { TargetsPanel } = await import('@/modules/remote-target/TargetsPanel');

class RO { observe() {} disconnect() {} }
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = RO;
afterEach(() => { vi.useRealTimers(); });

describe('TargetsPanel update offer', () => {
  it('offers a runner release that shipped after the panel opened', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TargetsPanel />);
    expect(await screen.findByText('office')).toBeTruthy();
    expect(screen.queryByText('업데이트 가능')).toBeNull();

    served.files = [served.file('0.23.2')];
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(await screen.findByText('업데이트 가능')).toBeTruthy();
  });
});
