import assert from 'node:assert/strict';
import test from 'node:test';

import { parseRoleAssignment } from '@/modules/aidev-tools/role-assign.service.js';

test('the role assignment keeps the names as the user wrote them and drops what is malformed', () => {
  assert.deepEqual(parseRoleAssignment('{"conductor":{"name":"fable","engine":null,"effort":null},"roles":[{"role":"디자인","name":"neon","engine":"Gemini","effort":"HIGH"},{"role":"코드작업","name":"opus"},{"role":"","name":"x"},{"role":"테스트"}],"clear":["리뷰"],"clear_all":false} 이상입니다'), {
    conductor: { name: 'fable', engine: null, effort: null },
    roles: [{ role: '디자인', name: 'neon', engine: 'gemini', effort: 'high' }, { role: '코드작업', name: 'opus', engine: null, effort: null }],
    clear: ['리뷰'],
    clear_all: false,
  });
  assert.deepEqual(parseRoleAssignment('{"conductor":null,"roles":[],"clear":[],"clear_all":true}'), { conductor: null, roles: [], clear: [], clear_all: true });
  assert.equal(parseRoleAssignment('모델 지정이 없습니다'), null);
});
