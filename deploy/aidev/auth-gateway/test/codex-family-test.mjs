// Codex routes on its model families (2026-12-13, docs/aidev/AGENT-AUTO-UPDATE.md): luna, terra, sol, astra each run
// the newest model of the family the runtime's CLI lists. Stored concrete names move to their family once, a concrete
// name given to the settings is taken as its family, and orchestration still runs an exact model when the user names it.
//   npm run build && node test/codex-family-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

const { claudeAlias, codexFamily, ladderName, MODEL_LADDER } = await import('../dist/store-aidev.js');
const { TIER_TABLE, modelRank } = await import('../dist/routing.js');
const { openStore } = await import('../dist/store.js');
const { seedAgents } = await import('../dist/seed-agents.js');
const { resolveName, namesModels, nameDictionary } = await import('../dist/orchestration.js');

assert.equal(codexFamily('gpt-6.3-astra'), 'astra');
assert.equal(codexFamily('gpt-5.6-luna'), 'luna');
assert.equal(codexFamily('gpt-6.10-sol'), 'sol');
assert.equal(codexFamily('gpt-5.5'), 'gpt-5.5', 'not a family model: unchanged');
assert.equal(codexFamily('gpt-5.6-sol-pro'), 'gpt-5.6-sol-pro');
assert.equal(ladderName('claude', 'gpt-6-astra'), 'gpt-6-astra', 'only Codex names map');
assert.deepEqual(MODEL_LADDER.codex, ['luna', 'terra', 'sol', 'astra']);
assert.deepEqual([0, 1, 2, 3, 4].map((d) => TIER_TABLE[d].codex.model), ['luna', 'terra', 'terra', 'sol', 'astra']);
assert.equal(modelRank('codex', 'gpt-6.3-astra'), 4, 'a concrete model ranks as its family');
assert.equal(modelRank('codex', 'gpt-5.6-sol'), 3);
// a Claude version the user picked (2026-12-13) ranks, and meets floors, as its alias
assert.equal(claudeAlias('claude-opus-5-5'), 'opus');
assert.equal(claudeAlias('claude-fable-5-2'), 'best');
assert.equal(claudeAlias('claude-sonnet-4-6'), 'sonnet');
assert.equal(claudeAlias('opus'), 'opus');
assert.equal(modelRank('claude', 'claude-opus-5-5'), modelRank('claude', 'opus'));
assert.equal(modelRank('claude', 'claude-fable-5-2'), 4);
console.log('PASS the Codex ladder is its families; a concrete name ranks as its family');

// ---- stored names from before move to their family once ------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-codex-family-'));
const file = path.join(dir, 'auth.db');
let store = openStore(file);
store.seedAgents(seedAgents);
await store.add('alice', 'pw1234pw', 'u' + 'a'.repeat(24), 1);
const uid = store.account('alice').id;
const agent = store.addAgent({ name: 'codex-pinned', description: 'A specialist pinned to a Codex model', prompt: 'You are a specialist pinned to a Codex model.', model: 'gpt-6-astra', ownerId: uid, source: 'user' });
store.close?.();
{
  const db = new Database(file);
  db.prepare('UPDATE accounts SET model_floor=?, model_ceiling=?, model_ladder=? WHERE id=?').run(
    JSON.stringify({ claude: 'opus', codex: 'gpt-5.6-terra' }), JSON.stringify({ codex: 'gpt-6-astra' }), JSON.stringify({ codex: ['gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-sol', 'gpt-6-astra'] }), uid);
  db.prepare('INSERT INTO session_settings(user_id,session_id,model_floor,updated_at) VALUES(?,?,?,?)').run(uid, 's1', JSON.stringify({ codex: 'gpt-5.6-sol' }), Date.now());
  db.prepare("INSERT INTO tier_policy(domain,depth,engine,model,effort) VALUES('web',3,'codex','gpt-6-astra','high')").run();
  db.prepare("INSERT INTO model_scores(engine,model,effort,aa_ref,coding) VALUES('codex','gpt-5.6-sol','high','gpt-5-6-sol',50),('codex','gpt-6-sol','high','gpt-6-sol',60),('codex','gpt-6-astra','high','gpt-6-astra',70)").run();
  db.prepare("DELETE FROM app_kv WHERE k='codex.family-names'").run();
  db.close();
}
store = openStore(file);
assert.deepEqual(store.modelFloor(uid), { claude: 'opus', codex: 'terra' });
assert.deepEqual(store.modelCeiling(uid), { codex: 'astra' });
assert.deepEqual(store.modelLadder(uid), { codex: ['terra', 'sol', 'astra'] }, 'two Sol models become one rung');
assert.deepEqual(store.sessionModelFloor(uid, 's1'), { codex: 'sol' });
assert.equal(store.tierPolicyRow('web', 3, 'codex').model, 'astra');
const scores = store.modelScoreRows().filter((r) => r.engine === 'codex').map((r) => `${r.model}|${r.effort}|${r.aa_ref}`).sort();
assert.deepEqual(scores, ['astra|high|gpt-6-astra', 'sol|high|gpt-5-6-sol'], 'one score row per family and effort');
assert.equal(store.agent(uid, 'codex-pinned').model, 'astra');
assert.ok(agent);
console.log('PASS floors, ceilings, ladders, chat floors, tier overrides, scores and agent pins moved to the families');

// ---- a concrete name given to the settings is its family ----------------------------------------------------------
store.setModelFloor(uid, { codex: 'gpt-6.3-astra' });
assert.equal(store.modelFloor(uid).codex, 'astra');
store.setModelFloor(uid, { codex: null });
store.setProviderPolicy(uid, 'codex', { ladder: ['gpt-6.1-terra', 'gpt-6.2-sol'], floor: 'gpt-6.1-terra', ceiling: 'gpt-6.2-sol' });
assert.deepEqual(store.modelLadder(uid).codex, ['terra', 'sol']);
assert.deepEqual([store.modelFloor(uid).codex, store.modelCeiling(uid).codex], ['terra', 'sol']);
assert.deepEqual(store.effectiveModelFloor(uid, null, { codex: 'gpt-6-astra' }).floor.codex, 'astra', 'a new chat\'s inline floor too');
assert.throws(() => store.setModelFloor(uid, { codex: 'gpt-5.5' }), /model must be one of/);
console.log('PASS a concrete Codex name in the settings is taken as its family');

// ---- orchestration: family names, and an exact model when the user names one ----------------------------------------
assert.deepEqual(resolveName(store, uid, 'astra').spec, { engine: 'codex', model: 'astra' });
assert.deepEqual(resolveName(store, uid, '아스트라').spec, { engine: 'codex', model: 'astra' });
assert.deepEqual(resolveName(store, uid, 'gpt-6.3-astra').spec, { engine: 'codex', model: 'gpt-6.3-astra' });
assert.ok(resolveName(store, uid, 'gpt-6.3-astra', 'claude').note, 'not a Claude model');
assert.ok(namesModels('gpt-6.3-astra로 지휘해 줘', nameDictionary(store, uid)));
assert.ok(namesModels('codex astra 6.3으로 지휘', nameDictionary(store, uid)));
assert.deepEqual(resolveName(store, uid, 'claude-opus-5-5').spec, { engine: 'claude', model: 'claude-opus-5-5' }, 'an exact Claude version');
assert.ok(namesModels('claude-opus-5-5로 검증해 줘', nameDictionary(store, uid)));
console.log('PASS orchestration takes the family names and an exact Codex model');

fs.rmSync(dir, { recursive: true, force: true });
