import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { matchLaunch, parseLaunchLog, shimScript } from '@/modules/providers/services/agent-cli-launches.service.js';

test('a wrapper records a CLI an agent ran, never the runtime\'s own, and always runs the real CLI', { skip: process.platform === 'win32' }, async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'agent-cli-')));
  try {
    const real = path.join(dir, 'real-agy');
    await writeFile(real, '#!/bin/sh\necho "real $*"\n');
    await chmod(real, 0o755);
    const log = path.join(dir, 'launches.log');
    const shim = path.join(dir, 'agy');
    await writeFile(shim, shimScript('agy', real, log));
    await chmod(shim, 0o755);
    const work = path.join(dir, 'work');
    spawnSync('mkdir', [work]);
    // run through sh so the wrapper's parent is not this process (an agent's Bash tool)
    const run = (env: Record<string, string>, logPath = log) => {
      if (logPath !== log) spawnSync('sh', ['-c', `sed -i.bak "s#${log}#${logPath}#" "${shim}"`]);
      return spawnSync('sh', ['-c', `cd "${work}" && "${shim}" -p "hello world"`], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
    };

    const byAgent = run({ AIDEV_PARENT_SESSION: 'chat-1', AIDEV_RUNTIME_PID: '1' });
    assert.equal(byAgent.stdout.trim(), 'real -p hello world', 'arguments pass through unchanged');
    const [line] = (await readFile(log, 'utf8')).trim().split('\n');
    const [seconds, chat, command, cwd] = line.split('\t');
    assert.ok(Math.abs(Number(seconds) * 1000 - Date.now()) < 60_000);
    assert.deepEqual([chat, command, cwd], ['chat-1', 'agy', work]);

    // the runtime starting its own engine (this process is the wrapper's parent): nothing recorded
    const own = spawnSync(shim, ['x'], { cwd: work, env: { PATH: process.env.PATH ?? '', AIDEV_PARENT_SESSION: 'chat-1', AIDEV_RUNTIME_PID: String(process.pid) }, encoding: 'utf8' });
    assert.equal(own.stdout.trim(), 'real x');
    // the web terminal: no chat in the environment, nothing recorded
    assert.equal(run({}).stdout.trim(), 'real -p hello world');
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);

    // a log it cannot write (a sandbox): the real CLI still runs, quietly
    const blocked = run({ AIDEV_PARENT_SESSION: 'chat-1', AIDEV_RUNTIME_PID: '1' }, '/nonexistent-dir/launches.log');
    assert.equal(blocked.stdout.trim(), 'real -p hello world');
    assert.equal(blocked.stderr, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a new conversation is filed under the chat whose agent started it: same engine, same folder, just after the launch', () => {
  const now = Date.UTC(2026, 11, 10, 3, 0, 0);
  const seconds = (ms: number) => Math.floor(ms / 1000);
  const launches = parseLaunchLog([
    `${seconds(now - 3600_000)}\tchat-old\tagy\t/w/a`,
    `${seconds(now - 60_000)}\tchat-1\tagy\t/w/a/`,
    `${seconds(now - 30_000)}\tchat-2\tcodex\t/w/a`,
    `${seconds(now - 30 * 3600_000)}\tchat-stale\tagy\t/w/a`,
    'garbage line',
    `${seconds(now)}\tchat-3\tunknown-cli\t/w/a`,
  ].join('\n'), now);
  assert.deepEqual(launches.map((launch) => launch.parentSessionId), ['chat-old', 'chat-1', 'chat-2'], 'stale, malformed and unknown lines are dropped');

  assert.equal(matchLaunch(launches, 'gemini', '/w/a', now), 'chat-1', 'the latest launch before it');
  assert.equal(matchLaunch(launches, 'codex', '/w/a', now), 'chat-2', 'by engine');
  assert.equal(matchLaunch(launches, 'gemini', '/w/b', now), null, 'by folder');
  assert.equal(matchLaunch(launches, 'claude', '/w/a', now), null);
  assert.equal(matchLaunch(launches, 'gemini', '/w/a', now + 20 * 60_000), null, 'too long after any launch');
  assert.equal(matchLaunch(launches, 'gemini', '/w/a', now - 3600_000 - 60_000), null, 'before the launch');
});
