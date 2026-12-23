import assert from 'node:assert/strict';

import { test } from 'vitest';

import { answerToLastCommand, correctsRunningWork, currentStep, describeWaiting, isRiskyCommand, spokenKey, spokenSummary } from '@/modules/voice-live/utils/spokenCommands';

test('commands that destroy or publish wait for the screen; ordinary work does not', () => {
  for (const risky of ['저장소 초기화해.', '저장소를 싹 지워 줘', 'DB 테이블 삭제해 줘', '강제로 푸시해', 'git reset --hard 해 줘', '배포해', '배포해 줘', '지금 바로 배포 진행해', '브랜치 삭제하고 새로 만들어']) {
    assert.equal(isRiskyCommand(risky), true, risky);
  }
  for (const ordinary of ['로그인 버튼 삭제해 줘', '배포 스크립트 고쳐 줘', '배포 상태 알려 줘', '배포하지 마', '초기화 버튼 색 바꿔 줘', '저장소 구조 설명해 줘', '커밋해 줘', 'PR 올려 줘', '방금 거 취소하고 원래대로 돌려 놔', '데이터 불러오는 코드 고쳐 줘']) {
    assert.equal(isRiskyCommand(ordinary), false, ordinary);
  }
});

test('words that change the running work cut in', () => {
  for (const text of ['아니, 버튼은 그대로 두고 글자만 키워', '잠깐만, 그건 나중에 하고', '그거 말고 두 번째 안으로', '멈추고 테스트부터 해']) assert.equal(correctsRunningWork(text), true, text);
  for (const text of ['이거 끝나면 README도 써 줘', '아니메 페이지 만들어 줘', '테스트 돌려 줘']) assert.equal(correctsRunningWork(text), false, text);
});

test('an answer is read as whole sentences without code, tables or links', () => {
  assert.equal(spokenSummary('## 결과\n**버튼**을 `Button.tsx`에서 고쳤습니다.\n```ts\nconst x = 1;\n```\n| a | b |\n|---|---|\n- [문서](https://x.y/z) 참고'), '결과. 버튼을 Button.tsx에서 고쳤습니다. 문서 참고');
  const long = spokenSummary(`${'첫 문장은 이만큼 깁니다. '.repeat(30)}`);
  assert.ok(long.length <= 220 && long.endsWith('.'), long);
  assert.equal(spokenKey('배포, 해 줘!'), '배포해줘');
});

test('the answer and the step belong to the last command', () => {
  const rows = [{ kind: 'user' as const }, { kind: 'agent' as const, text: '옛 답' }, { kind: 'user' as const }];
  assert.equal(answerToLastCommand(rows), '');
  assert.equal(answerToLastCommand([...rows, { kind: 'agent', text: '새 답' }, { kind: 'tool', toolName: 'Bash' }]), '새 답');
  assert.equal(currentStep([...rows, { kind: 'tool', toolName: 'Edit', toolInput: '{"file_path":"/a/b/Chat.tsx"}' }]), 'Edit Chat.tsx');
  assert.equal(currentStep(rows), null);
});

test('what waits on the screen is said in words', () => {
  assert.equal(describeWaiting(undefined), null);
  assert.equal(describeWaiting({ requestId: '1', toolName: 'AskUserQuestion', input: { questions: [{ question: '어느 색으로 할까요?' }] } }), '여쭤볼 것이 있습니다. 어느 색으로 할까요?');
  assert.equal(describeWaiting({ requestId: '1', toolName: 'Bash' }), 'Bash 실행 허락을 기다립니다.');
});
