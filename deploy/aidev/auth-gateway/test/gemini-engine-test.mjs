// Gemini as a default engine (2026-12-06): new accounts start with it, existing accounts get it once (an
// administrator's later choice is kept; OpenCode, gone from the apps, is switched off), and it routes like any engine without a fixed catalog once signed in.
//   npm run build && node test/gemini-engine-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-gemini-'));
const dbPath = path.join(dir, 'auth.db');
const { openStore } = await import('../dist/store.js');
const { EFFORT_LADDER, MODEL_LADDER } = await import('../dist/store-aidev.js');

let store = openStore(dbPath);
await store.add('newbie', 'pw1234pw', 'u' + 'a'.repeat(24), 1);
assert.deepEqual(store.accountEngines(store.account('newbie').id).engines, ['claude', 'codex', 'gemini'], 'a new account starts with Gemini');

// an account from before Gemini, and one an administrator gave OpenCode (the apps no longer show it)
store.db.prepare("UPDATE accounts SET engines='claude,codex' WHERE username='newbie'").run();
await store.add('occy', 'pw1234pw', 'u' + 'b'.repeat(24), 1);
store.db.prepare("UPDATE accounts SET engines='claude,opencode' WHERE username='occy'").run();
store.db.prepare("DELETE FROM app_kv WHERE k='engines.gemini-on'").run();
store.db.close();

store = openStore(dbPath);
assert.deepEqual(store.accountEngines(store.account('newbie').id).engines, ['claude', 'codex', 'gemini'], 'migrated once');
assert.deepEqual(store.accountEngines(store.account('occy').id).engines, ['claude', 'gemini'], 'OpenCode gave its place to Gemini');
// changed afterwards: a restart does not change it back
store.setAccountEngines('newbie', ['claude', 'codex']);
store.setAccountEngines('occy', ['claude', 'gemini', 'opencode']);
store.db.close();
store = openStore(dbPath);
assert.deepEqual(store.accountEngines(store.account('newbie').id).engines, ['claude', 'codex'], 'the migration runs once');
assert.deepEqual(store.accountEngines(store.account('occy').id).engines, ['claude', 'gemini', 'opencode'], 'an administrator may turn OpenCode back on');

// no fixed ladder: the account's own models (the runtime's /api/providers/gemini/models) with agy's thinking levels
assert.deepEqual(MODEL_LADDER.gemini, []);
assert.deepEqual(EFFORT_LADDER.gemini, ['low', 'medium', 'high', 'xhigh']);
const uid = store.account('occy').id;
store.setUserEngineModels(uid, 'gemini', [{ model: 'gemini-4-hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] }], 'gemini-4-hydrogen');
const policy = store.providerPolicy(uid, 'gemini');
assert.deepEqual(policy.catalog.map((m) => m.model), ['gemini-4-hydrogen']);
assert.deepEqual(policy.ladder, ['gemini-4-hydrogen'], 'with no ladder set, the model it starts on');

store.db.close();
console.log('gemini-engine-test: PASS');
