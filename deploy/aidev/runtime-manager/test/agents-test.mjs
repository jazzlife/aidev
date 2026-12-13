// Agent CLI updates (docs/aidev/AGENT-AUTO-UPDATE.md): the agents-update.sh command each request asks for, and its log.
import assert from 'node:assert/strict';
import { agentsArgs, readAgentsLog } from '../dist/agents.js';

assert.deepEqual(agentsArgs('update', {}), ['update'], 'update without an engine updates all of them');
assert.deepEqual(agentsArgs('update', { engine: 'codex' }), ['update', 'codex']);
assert.deepEqual(agentsArgs('rollback', { engine: 'claude' }), ['rollback', 'claude']);
assert.deepEqual(agentsArgs('pin', { engine: 'codex', version: '0.177.4' }), ['pin', 'codex', '0.177.4']);
assert.deepEqual(agentsArgs('pin', { engine: 'agy', version: 'none' }), ['pin', 'agy', 'none']);
assert.throws(() => agentsArgs('rollback', {}), /bad engine/, 'rollback needs an engine');
assert.throws(() => agentsArgs('update', { engine: 'opencode' }), /bad engine/);
assert.throws(() => agentsArgs('pin', { engine: 'codex', version: '$(rm -rf /)' }), /bad version/, 'a version cannot reach the shell');
assert.throws(() => agentsArgs('pin', { engine: 'codex', version: '--help' }), /bad version/);
assert.throws(() => agentsArgs('delete', { engine: 'codex' }), /bad operation/);
console.log('PASS agentsArgs: only the script\'s own commands, known engines and release numbers');

const state = { engines: { codex: { current: '0.177.4' } } };
assert.deepEqual(readAgentsLog(`[agents] codex: 0.153.4 -> 0.177.4\r\nAGENTS_STATE ${JSON.stringify(state)}\r\n`), state);
assert.equal(readAgentsLog('[agents] still installing'), null);
assert.equal(readAgentsLog('AGENTS_STATE {broken'), null);
console.log('PASS readAgentsLog: the last AGENTS_STATE line of a tty log');
