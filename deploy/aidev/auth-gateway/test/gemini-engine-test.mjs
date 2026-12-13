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
// by family (2026-12-13): gemini-hydrogen runs the newest Gemini Hydrogen the runtime lists
assert.deepEqual(policy.catalog.map((m) => m.model), ['gemini-hydrogen']);
assert.deepEqual(policy.ladder, ['gemini-hydrogen'], 'with no ladder set, the family of the model it starts on');

// settings stored before 2026-12-13 named versions: they move to the family once, and a version given later is its family
store.db.prepare("UPDATE accounts SET model_floor=?, model_ladder=? WHERE id=?").run(JSON.stringify({ gemini: 'gemini-4-hydrogen', claude: 'opus' }), JSON.stringify({ gemini: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator'] }), uid);
store.db.prepare("INSERT INTO engine_models(engine,model,level,updated_at) VALUES('gemini','gemini-4-hydrogen',3,0)").run();
store.db.prepare("DELETE FROM app_kv WHERE k='gemini.family-names'").run();
store.db.close();
store = openStore(dbPath);
const migrated = store.db.prepare('SELECT model_floor, model_ladder FROM accounts WHERE id=?').get(uid);
assert.deepEqual(JSON.parse(migrated.model_floor), { gemini: 'gemini-hydrogen', claude: 'opus' });
assert.deepEqual(JSON.parse(migrated.model_ladder), { gemini: ['gemini-neon', 'gemini-hydrogen', 'gemini-pro-orchestrator'] }, 'an unversioned model stays as it is');
assert.equal(store.catalog(uid, 'gemini').find((m) => m.model === 'gemini-hydrogen').level, 3, 'a measured level moves with its family');
store.setModelFloor(uid, { gemini: 'gemini-4-hydrogen' });
assert.equal(store.modelFloor(uid).gemini, 'gemini-hydrogen', 'a version given to the settings is taken as its family');
store.db.close();
console.log('gemini-engine-test: PASS');
