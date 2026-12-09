# 오케스트레이션(지휘자 → 전문 에이전트 위임) — 설계 계획·체크리스트 (2026-12-09)

> 항목 ID(OR-…)로 추적한다. 완료하면 `[x]`, 로컬 확인만 됐으면 `[~]`. **서버에서 확인된 것만 [x]**.
> 여기 없는 일을 하게 되면 먼저 이 문서를 고친다. 이 문서의 사실은 2026-12-09 현재 코드(main `db0504b4`)를 직접 읽고 확인한 것이다.

## 0. 사용자 결정 (2026-12-09)
> "claude와 gemini 에이전트가 서로 다른 에이전트에게 명령을 전달하고 서로 주고받아서 목적을 달성할 때까지 반복해야해" /
> "지휘자가 여러 에이전트에게 각각 일을 맡기는 것 … 현재 명령 구조처럼 전문 에이전트들을 생성하여 작업을 맡기는 방식" /
> "역할에 따라서 모델을 지정해주고 싶은데 … 사용자의 채팅입력으로 판단하여 지정 … 지정하지 않았다면 지휘자와 같은 에이전트에서 강도에 따른 선택" /
> "예를 들어 fable이 지휘하에 디자인은 neon이 하고 코드작업은 opus가 한다" /
> "지정한 엔진의 사용량 한도가 걸리면 사용자에게 알리고 해당 작업은 일시정지 상태가 되고 일정 시간 단위(5분)로 한도 체크를 하여 한도가 풀리면 작업이 재개가 된다. 모델은 사용자 지정이 우선 … 지정하지 않은 역할의 엔진이 한도에 걸려도 기본 엔진을 암묵적으로 지시한 것으로 보고 한도 대처 방안을 따른다" /
> "한도는 모두 같은 대처 방식으로 대응해" / "중요한 점은 기존 사용 서비스에는 전혀 영향을 주지 않아야한다는 것" /
> "세션 시작할 때 설정한 오케스트레이션 토글로 결정이 되어야 해"

- **켜는 단위 = 세션**: 새 채팅을 시작할 때 입력창의 **오케스트레이션 토글**로 정하고, 그 채팅이 끝날 때까지 바뀌지 않는다. 토글을 켜고 시작한 채팅(**오케스트레이션 세션**)에서만 아래 모든 것이 동작한다. 토글을 끄고 시작한 채팅은 계정이 허용돼 있어도 지금과 똑같다.
- **지휘자** = 채팅의 작업자(Claude·Codex·Gemini 중 그 채팅의 엔진). 하위 작업을 `delegate_task`로 전문 에이전트에게 맡기고, 보고를 확인하고, 같은 하위 대화에 다시 지시하며 목표까지 반복한다.
- **작업자(하위 에이전트)** = 지금 명령과 같은 방식으로 게이트웨이 `/route`가 고른 전문가.
- **역할별 모델**은 사용자의 채팅 입력에서 읽는다. 모델 짧은 이름만 말해도 된다(fable, neon, opus).
- **지정 안 한 역할**은 지휘자와 같은 엔진에서 작업 강도(등급)에 맞는 모델.
- **모델은 사용자 지정이 우선**(모델 하한·강도 상한보다).
- **사용량 한도는 모두 같은 방식**: 사용자에게 알림 → 그 작업 일시정지 → 5분마다 한도 확인 → 풀리면 재개. 지휘자·지정한 역할·지정 안 한 역할(지휘자 엔진을 암묵 지정한 것으로 봄) 모두. 다른 엔진으로 넘기지 않는다.
- **기존 서비스 무영향이 최우선**(§1).

## 1. 최우선 원칙 — 기존 서비스 무영향
오케스트레이션 세션이 아닌 모든 채팅(토글을 끄고 시작한 채팅, 허용되지 않은 계정, 옛 앱이 시작한 채팅)과 모든 기능은 이 작업 전과 **바이트 단위로 같은 동작**을 해야 한다. 아래 불변 조건을 지키고, 각 조건마다 테스트로 증명한다(§13).

| ID | 불변 조건 | 어떻게 지키나 | 증명 |
|---|---|---|---|
| I-1 | 두 겹으로 꺼져 있다 | ① 운영 스위치 `app_kv.delegation`(없음·`off`=아무도, `admin`=관리자만, `on`=전체)이 허용한 계정에만 토글이 보인다. ② 그 계정에서도 **토글을 켜고 시작한 세션**만 오케스트레이션 세션이 된다. 토글 기본값은 꺼짐 | 스위치 off·토글 off 각각에서 새 코드가 한 줄도 실행되지 않음을 테스트 |
| I-2 | 전송 경로 불변 | 게이트웨이는 오케스트레이션 세션의 `/route` 응답에만 `orchestration:true`를 넣고, 앱은 그때만 aidev payload에 `delegation:true`를 더한다. 옛 앱·토글 off 세션은 그 필드가 없어 아무것도 바뀌지 않는다. 런타임은 그 필드가 `true`일 때만 MCP에 `AIDEV_DELEGATE=1`을 준다 | 필드 없음 → MCP `tools/list`·지시문·환경 변수가 지금과 동일 |
| I-3 | 라우팅 불변 | 역할 해석은 **오케스트레이션 세션의 명령에서만**, 하위 작업 분기(`subtask`)·재개(`resume`)는 그 입력이 있을 때만 동작. 일반 세션의 명령은 이름 감지조차 하지 않는다. 판정 모델 프롬프트·판정 캐시·Laya 질문은 손대지 않는다 | 일반 세션의 `/route` 응답이 지금과 동일 + 기존 라우팅 테스트 전체 + `judge-eval` 동일 |
| I-4 | 학습·통계 불변 | 하위 run(`parent_run_id` 있음)은 예시 학습·교훈 반영·다음 조치·검증·교훈 정리·알림에서 빠진다. `/route`의 `subtask` 모드는 `addExamples`·`enqueueCreate`·백그라운드 설계·제안 알림을 하지 않는다 | 게이트웨이 테스트: 하위 run 결과가 agent_examples·lessons·next_action·verification을 바꾸지 않음 |
| I-5 | 데이터는 추가만 | `ADD COLUMN`(nullable)·`CREATE TABLE IF NOT EXISTS`만. 기존 행·기존 칸의 의미를 바꾸지 않는다. 롤백에 되돌릴 마이그레이션이 없다 | 마이그레이션 테스트(기존 DB 사본에 적용 → 기존 질의 결과 동일) |
| I-6 | 채팅 목록 불변 | 하위 대화는 저장하지 않는다(Claude `persistSession:false`, Gemini는 닫을 때 대화 삭제, Codex는 `threadSource:'subagent'` — 동기화가 이미 건너뜀). 동기화 코드는 고치지 않는다 | 하위 작업 뒤 sessions 표·`~/.claude/projects`에 새 세션 없음 |
| I-7 | 기존 기능 동작 불변 | `opencode_task`·`remote_agent`·독립 검증기·인계·Fable→Opus 대체·앱의 한도 자동 인계(`handoffOnUsageLimit`)·escalation은 **오케스트레이션 세션이 아니면** 그대로. 다르게 도는 것은 §7의 한도 처리뿐이고, 그것도 오케스트레이션 세션에서만 | 각 기능의 기존 테스트 전체 통과 + "일반 세션" 경로 테스트 |
| I-8 | MCP 중단 처리는 새 도구에만 | 입력 종료·`notifications/cancelled`에 진행 중 호출을 끊는 처리는 **`delegate_task` 호출에만** 적용. `remote_exec` 등 기존 도구의 진행 중 호출은 지금처럼 끝까지 간다 | MCP 프로세스 테스트: 기존 도구 호출은 입력 종료 뒤에도 응답을 받는다 |
| I-9 | 자원 상한 | 런타임당 동시 하위 턴 3, 살아 있는 하위 세션 4(20분 미사용 시 정리), 지휘자 run당 하위 run 12 | 상한 테스트 |
| I-10 | 배포 불변 | 하위 턴은 지휘자 run 안에서 돌아 drain이 미룬다. 중단 전파로 고아 프로세스가 없다. 일시정지 기록은 런타임 DB에 있어 재시작 뒤에도 이어진다 | 실제 서버: 정지·재시작 시나리오(§13.3) |

**의도된 영향(무영향의 예외가 아님)** — 문서에 남겨 둔다:
- 하위 에이전트도 사용자의 구독 사용량을 쓴다. 그래서 같은 계정의 다른 채팅이 한도에 더 빨리 닿을 수 있다. 사용자가 토글을 켠 세션에서만 쓰이고, 상한(I-9)으로 줄인다.
- 하위 run이 한도에 걸리면 그 기록(`usage_limit_resets_at`)이 계정의 엔진 한도 상태가 된다. 그 엔진은 실제로 막혀 있으므로 다른 채팅의 라우팅이 그 엔진을 건너뛰는 것은 지금과 같은 정상 동작이다.
- 하위 run도 `agents.uses`를 올린다(그 전문가가 실제로 쓰였으므로).

## 2. 현재 코드에서 확인한 사실
| 사실 | 위치 | 설계 영향 |
|---|---|---|
| 런타임의 `/internal/aidev/*`는 사용자 API와 같은 처리기로 간다 | `auth-gateway.ts:559` | 런타임이 `/route`·`/runs`를 그대로 부른다 |
| `/route`는 전문가 정의·엔진·모델·교훈·지식을 돌려주고 판정 기록만 남긴다(run은 안 만듦) | `routing.ts:968~` | 앱의 `route → POST /runs` 순서를 런타임에서 재현 |
| `/route`의 부수효과: `addExamples`(첫 명령·판정 확정), `enqueueCreate`, 백그라운드 `designAgent`, 제안 알림 | `routing.ts:663, 754`, `aidev-api.ts:566~575` | `subtask` 모드에서 끈다(I-4) |
| 결과 처리: `decideNext`·`applyLessonOutcome`·예시 학습; 검증·교훈 정리는 `session_id` 없으면 안 돎 | `aidev-api.ts:299~355` | 하위 run 분기(I-4) |
| 엔진 세 개의 별도 턴 실행 코드가 있다 | `agent-designer.service.ts:118~160` | 실행부 재사용 |
| Claude 세션을 저장하면 사용자 채팅으로 등록된다 | `claude-session-synchronizer.provider.ts:40~75` | 하위 대화는 메모리 세션(I-6) |
| Gemini 별도 턴은 끝날 때 대화를 지운다. ACP는 `resume·load·close`를 지원 | `gemini-side-turn.ts:117`, GEMINI-ENGINE-PLAN §2 | 열린 ACP 클라이언트에 `session/prompt`를 다시 보내 이어 감(OR-01 실측) |
| MCP 프로세스는 입력이 끝나도 진행 중 호출을 기다리고 `notifications/cancelled`를 무시 | `aidev-tools-mcp.ts:609, 622, 664` | 그대로면 지휘자를 멈춰도 하위 에이전트가 최대 45분 돈다 → `delegate_task`에만 중단 처리(I-8) |
| 도구 호출 상한: 런타임 45분, Codex `tool_timeout_sec` 2700 | `aidev-tools-mcp.ts:66`, `codex-runtime.provider.ts:310` | 일시정지를 도구 호출 안에서 기다릴 수 없다 → §7 |
| 사용량 실시간 읽기: `providerUsageLimitsService.snapshotLive`(Claude·Codex·Gemini, 엔진별 캐시) | `provider-usage-limits.service.ts:339` | 5분 확인에 그대로 사용 |
| 브라우저 없이 채팅에 턴을 보내는 `runDetachedChatTurn`(예약 메시지가 사용) | `chat-websocket.service.ts:623` | 재개 턴 발송 |
| Fable 주간 몫이 소진되면 런타임이 자동으로 opus로 바꿔 이어 간다 | `claude-runtime.provider.js:1020~1029` | 사용자가 fable을 지정한 오케스트레이션 세션에서만 끄고 일시정지(§7.4) |
| 앱은 한도 차단 시 자동으로 다른 엔진에 인계(`handoffOnUsageLimit`) | `ChatInterface.tsx:121~125`, `useEscalation.ts:180` | 오케스트레이션 세션에서만 건너뜀(§7.3) |
| 앱은 모르는 `next.action`을 받으면 카드 문구가 없고 실행 시 `dismiss` | `useEscalation.ts:137, 268~273` | 새 action `pause_limit`이 옛 앱에서 무해 |
| jazzlife의 Gemini 목록(12-09): `gemini-4-neon`(기본)·`gemini-4-carbon`·`gemini-4-hydrogen`·`gemini-pro-orchestrator(-neon/-argon)`·`claude-opus-5-5`·`claude-sonnet-5-5` | 게이트웨이 `user_engine_models` | 이름 사전·모호성 규칙(§4.3) |
| 새 채팅의 채팅별 설정(강도 상한·모델 하한)은 앱이 들고 있다가 첫 메시지와 함께 `/route`로 보내고, 채팅 id가 생기면 `session_settings`에 저장 | `useChatEffortCap.ts`, `useAidevRouting.ts:178~179`, `routing.ts:99~100` | 오케스트레이션 토글도 같은 수명(§4.0) |
| `fable`은 게이트웨이에서 `best`의 별칭 | `routing.ts:199` | 이름 사전 |
| 로그아웃된 Gemini의 대체 목록이 계정 목록을 덮어쓰던 버그 | (수정 `db0504b4`, 배포됨) | 선행 조건 해결 |

## 3. 전체 구조
```
새 채팅 시작: 입력창 오케스트레이션 토글(허용 계정에만 보임) ─▶ 첫 메시지와 함께 /route {orchestration:true}
                                                              ─▶ 채팅 id가 생기면 session_settings.orchestration에 고정
오케스트레이션 세션의 명령 ─▶ 앱 beforeSend ─▶ 게이트웨이 /route
                                 ├ (모델 이름 감지) 역할 해석 턴 ─▶ session_settings.orchestration.roles
                                 └ plan(지휘자 엔진·모델) + orchestration:true ─▶ payload delegation:true
일반 세션의 명령 ─▶ 지금과 똑같음(새 단계 없음)
             ─▶ 지휘자 턴(기존 전송 경로) ── MCP delegate_task{role?|agent?|engine?, task, mode, depth?, sessionId?}
                                              ▼
                       런타임 delegate.service
                         ① 세션·스위치·상한 확인 ② /route {subtask, parent_run_id, 역할 해석 결과}
                         ③ POST /runs {parent_run_id} ④ 엔진 별도 턴(전문가 프롬프트·교훈·지식, 플랫폼 MCP 없음)
                         ⑤ PATCH /runs/:id/outcome(기록만) ⑥ {status, report, sessionId, …}
                         한도 ─▶ status:"paused" + 일시정지 기록(런타임 DB) ─▶ 5분 확인 ─▶ runDetachedChatTurn(재개)
```

## 4. 세션 토글과 역할별 모델 지정
### 4.0 오케스트레이션 토글 (세션 시작 때 결정)
- **보이는 곳**: 새 채팅의 입력창(웹 작업대·모바일). 운영 스위치가 허용한 계정에만 보인다. 기본값은 꺼짐.
- **수명(기존 채팅별 설정과 같은 방식)**: 새 채팅에서 고른 값은 앱이 들고 있다가 첫 메시지와 함께 `/route {orchestration:true}`로 보낸다. 채팅 id가 생기면 앱이 `PUT /session-settings/:sid/orchestration`으로 저장한다.
- **고정**: 그 채팅에 run이 하나라도 생긴 뒤에는 바꿀 수 없다(게이트웨이가 거부, 409). 진행 중 채팅의 입력창에는 토글 대신 "오케스트레이션 세션" 표시만 보인다(읽기 전용). 오케스트레이션을 쓰려면 새 채팅을 토글을 켜고 시작한다.
- **이어지는 세션**: 지휘자 엔진을 바꾸는 인계(§4.4 `switch_back`)·재개 턴처럼 이 시스템이 이어서 만드는 세션은 원래 세션의 토글과 역할표를 물려받는다. 사용자가 일반 세션에서 시작한 인계(한도 자동 인계 등)는 지금처럼 일반 세션이다.
- **판정 기준**: 게이트웨이의 `session_settings.orchestration.enabled === true`인 세션만 오케스트레이션 세션이다. `/route`는 그 세션에만 `orchestration:true`를 돌려주고, 이 값이 §4.1~§7 모든 분기의 유일한 기준이다.

### 4.1 사용자 입력에서 읽기 (2단계, 오케스트레이션 세션의 명령에서만)
1. **1차 — 규칙 감지(모델 호출 없음)**: 명령에서 이름 사전(§4.2)의 단어를 찾는다. 하나도 없으면 아무것도 하지 않는다. 일반 세션의 명령은 1차도 하지 않는다(I-3).
2. **2차 — 역할 해석 턴**: 이름이 있을 때만, 판정 모델과 **동시에** 짧은 턴을 돌린다(판정 프롬프트는 건드리지 않음, I-3). 런타임 `/api/aidev-tools/role-assign`, 엔진은 판정과 같은 순서(Claude sonnet → Codex terra). 결과:
   `{ conductor: {name, effort?} | null, roles: [{role, name, effort?}], clear: boolean }` — `name`은 사용자가 쓴 모델 이름 그대로.
3. **게이트웨이 확정**: 각 `name`을 이름 사전으로 엔진·모델로 바꾸고 검증한다(허용·로그인 엔진, 그 엔진 목록에 있는 모델). 실패 항목은 버리고 이유를 남긴다(엔진이 로그아웃이면 "Gemini 로그인이 풀려 있습니다", 사전에 없으면 "neon이라는 모델을 찾지 못했습니다").
4. 감지가 잘못 걸려도("네온사인 디자인") 2차 해석이 지정이 아니라고 판단하면 끝 — 짧은 턴 한 번만 늘 뿐 잘못된 배정은 없다. 해석이 실패·시간 초과면 "지정 없음"으로 진행하고 전송을 막지 않는다.

### 4.2 이름 사전 (계정마다)
- 고정 목록: Claude `haiku·sonnet·opus·best`(별칭 `fable`), Codex `gpt-5.6-luna·terra·sol`, `gpt-6-astra`(짧은 이름 `luna·terra·sol·astra`).
- 계정의 실제 목록(`user_engine_models`, Gemini): id의 마지막 조각이 짧은 이름(`gemini-4-neon` → `neon`).
- 한글 표기(고정 목록): 페이블·오퍼스·소넷·하이쿠·솔·테라·루나·아스트라.
- 엔진 이름: claude·클로드, codex·코덱스, gemini·제미나이(엔진만 지정한 역할에 사용).

### 4.3 이름 → 엔진·모델 규칙
1. **원래 엔진 우선**: opus·sonnet·fable은 Claude 엔진. Gemini 목록의 `claude-opus-5-5` 등은 사용자가 엔진까지 말했을 때만("제미나이로 opus").
2. **기본 계열 우선**: `neon`은 `gemini-<버전>-neon`(강도 있는 기본 계열)이 orchestrator 변형보다 먼저, 같으면 계정 기본 모델. → `gemini-4-neon`. orchestrator 모델은 "orchestrator"라고 말했을 때만.
3. 그래도 하나로 안 정해지면 추측하지 않고 지휘자를 통해 사용자에게 되묻는다.
4. 엔진만 지정한 역할("구현은 제미나이")은 엔진만 고정, 모델은 그 엔진 안에서 강도로.

### 4.4 저장과 적용
- 저장: 게이트웨이 `session_settings.orchestration`(TEXT JSON, 채팅 단위) = `{ enabled: true, conductor, roles: {역할: {engine, model?, effort?}}, since, inherited_from? }`. `enabled`는 세션 시작 때 고정(§4.0). 역할표는 세션 안에서 누적된다: 같은 역할은 최신 값으로 교체, "역할 지정 해제"(`clear`)면 삭제, 역할을 말하지 않은 명령은 저장된 역할표를 그대로 쓴다.
- **지휘자**: 새 채팅이면 이번 전송의 plan(engine·model·effort)으로. 진행 중 채팅에서 같은 엔진이면 모델만 바꾸고, 엔진이 다르면 기존 `plan.switch_back`(인계) 경로로 새 세션에서 이어 간다(앱의 기존 처리 재사용).
- **작업자**: 지휘자 지시문에 역할표를 넣는다. 지휘자는 `delegate_task{role:"디자인"}`처럼 **역할 이름만** 넘기고, 엔진·모델은 게이트웨이가 저장된 역할표에서 정한다 → 지휘자가 사용자가 말하지 않은 모델을 쓸 수 없다.

### 4.5 우선순위 (작업자)
| 순위 | 근거 | 엔진 |
|---|---|---|
| 1 | 사용자가 그 역할에 지정한 엔진·모델·강도 | 지정한 엔진 |
| 2 | 지휘자가 준 `depth`(0~4) → 그 엔진의 등급표/계정 모델 범위 | 지휘자 엔진 |
| 3 | 하위 작업 판정 등급 | 지휘자 엔진 |
- 사용자가 이름으로 지정한 모델·강도는 하한·상한보다 우선(입력창 직접 지정과 같은 동작, `routing.ts:866~867`). 지정 없는 항목에만 하한·상한 적용.
- 지휘자는 모델 이름을 직접 줄 수 없다(역할 또는 `depth`만) — 사용자 범위 우회 방지.

예: "fable이 지휘하에 디자인은 neon이 하고 코드작업은 opus가 한다" → 지휘자 Claude/best(fable), 디자인 Gemini/gemini-4-neon, 코드작업 Claude/opus, 그 밖의 하위 작업 Claude(강도별).

## 5. `delegate_task` 도구
- 노출: `AIDEV_DELEGATE=1`일 때만 `tools/list`에 포함(I-2). 하위 에이전트 턴에는 플랫폼 MCP 자체가 없다(재위임·원격 PC 조작 불가).
- 입력: `task`(필수, 자기완결적 지시, ≤ 60000자), `mode`(`read`|`edit`, 기본 read), `role?`, `agent?`(전문가 이름), `engine?`(역할이 없을 때만, 지휘자 엔진이 기본), `depth?`(0~4), `sessionId?`(이어 가기), `timeoutSec?`(30~2400, 기본 900).
- 출력: `{ status, role, agent, engine, model, effort, seconds, report, sessionId, runId, message? }`
  - `done` 보고 완료 / `paused` 사용량 한도로 일시정지(§7) / `expired` 하위 세션이 사라짐(런타임 재시작·20분 미사용) — 요약을 담아 새로 보낼 것 / `busy` 수정 잠금 중 / `unavailable` 스위치 꺼짐·오케스트레이션 세션 아님·엔진 로그아웃·지정 모델 없음 / `refused` 권한(§6.3)·상한 초과 / `failed` 실행 오류.
- 지휘자 지시문(`composeAgentInstructions`에 오케스트레이션 세션의 턴만 추가): 역할표, 위임 규칙(자기완결 지시·보고 재확인·수정 위임 중 직접 수정 금지), `paused`를 받으면 받은 결과까지 정리하고 사용자에게 일시정지를 알린 뒤 턴을 마칠 것.

## 6. 하위 작업 실행 (런타임 `delegate-task.service.ts`)
### 6.1 순서
1. 지휘자 세션이 오케스트레이션 세션인지·운영 스위치·상한을 게이트웨이에서 확인(매 호출 — 스위치를 끄면 즉시 막힘).
2. `POST /internal/aidev/route { text: task, subtask: { parent_run_id, role?, agent?, engine?, depth? }, projectPath }` — 부수효과 없음(I-4). 역할이 지정됐으면 엔진·모델 고정, 아니면 지휘자 엔진(`engineStrict`, 한도여도 다른 엔진으로 안 넘김).
3. `POST /internal/aidev/runs { …, parent_run_id }`.
4. 엔진 별도 턴: Claude `query`(`persistSession:false`, 이어 가기는 스트리밍 입력), Codex `startThread({threadSource:'subagent'})`(이어 가기는 같은 thread), Gemini ACP 클라이언트를 열어 둔 채 같은 세션에 `session/prompt`. 지시문 = 하위 에이전트 규칙 + 전문가 프롬프트·교훈·지식.
5. `PATCH /runs/:id/outcome`(exit_code, tool_errors, usage_limit, verify:false) — 하위 run은 기록만(I-4).
6. 결과 반환(보고는 마지막 20000자).

### 6.2 메모리 세션
- `sessionId` → 살아 있는 하위 세션. 20분 미사용·지휘자 run 종료·런타임 종료 시 닫는다. 런타임당 최대 4개(초과 시 가장 오래된 것부터).
- 런타임 재시작 등으로 사라지면 `expired`. 저장하지 않으므로 채팅 목록 오염 없음(I-6).

### 6.3 권한
- `read`: 각 엔진의 읽기 전용(Claude plan·Codex read-only·Gemini read 종류만).
- `edit`: 프로젝트 안 수정·명령 실행. 하위 에이전트 규칙으로 삭제·push·배포·설치·reset 금지.
- `edit`는 **지휘자 채팅의 권한 모드가 수정을 자동 허용할 때만**(acceptEdits·auto·bypassPermissions, Codex approval never, Gemini accept-edits·auto). 아니면 `refused`. 세 엔진 런타임이 aidev-tools MCP 환경에 `AIDEV_PERMISSION_MODE`를 넘긴다(오케스트레이션 세션의 턴만).

### 6.4 동시성
- 프로젝트 폴더당 수정 잠금: `edit`는 하나씩, 잠겨 있으면 `busy`. `read`는 동시 3개까지.
- 병렬 수정(하위 작업별 worktree 격리·병합)은 2단계(§15).

### 6.5 중단 전파 (I-8, I-10)
```
사용자 정지 → 엔진 CLI 종료 → MCP 입력 종료 / notifications/cancelled
  → MCP가 delegate_task 호출의 fetch만 중단 → 런타임 요청 연결 끊김 → 하위 턴 중단
    (Claude abortController / Codex 중단 / Gemini client.close) → 하위 run exit_code=130, verify:false
런타임 SIGTERM → 진행 중 하위 턴 전부 중단
```

## 7. 사용량 한도 — 모두 같은 방식(알림 → 일시정지 → 5분 확인 → 재개)
### 7.1 적용 대상
오케스트레이션 세션(§4.0)의 **모든 턴**: 지휘자, 지정한 역할, 지정 안 한 역할(지휘자 엔진 암묵 지정). 일반 세션은 지금 동작 그대로(I-7).

### 7.2 하위 작업이 한도를 만나면
1. 하위 턴의 한도 응답을 `providerUsageLimitsService.recordBlock`에 기록하고, 하위 run 결과에 `usage_limit`을 보고한다.
2. `delegate_task`가 바로 `status:"paused"`(엔진·모델·해제 예상 시각·역할·작업)를 돌려준다. 하위 세션은 닫는다.
3. 런타임 DB `delegate_pauses`에 기록: `{ id, session_id(지휘자 채팅), parent_run_id, kind:'subtask', role, engine, model, effort, task, last_report, blocked_until, created_at, expires_at }`.
4. 게이트웨이 알림(새 코드 `delegate.paused`): "디자인(Gemini neon) 작업이 사용량 한도로 일시정지됐습니다 — 해제되면 자동으로 이어 갑니다".
5. 지휘자는 다른 엔진의 하위 작업은 계속할 수 있고, 지시문대로 정리 후 턴을 마친다.

### 7.3 지휘자 자신이 한도를 만나면
1. 런타임이 턴 종료 때 그 턴의 payload가 `delegation:true`(= 오케스트레이션 세션)이면 `delegate_pauses`에 `kind:'conductor'`로 기록(마지막 사용자 명령·지휘자 엔진·모델).
2. 게이트웨이 `decideNext`: 오케스트레이션 세션의 run이면 `switch_engine` 대신 `action:'pause_limit'`. 옛 앱은 이 action을 모르므로 카드 문구 없이 무시(§2 확인 — 무해).
3. 새 앱: `handoffOnUsageLimit` 앞에서 그 채팅이 오케스트레이션 세션이면(세션 설정의 `orchestration.enabled`) 자동 인계를 건너뛰고 "일시정지됨 — 해제되면 자동 재개" 카드(취소 버튼)를 보인다. 일반 세션은 지금처럼 인계(I-7).
4. 알림 `delegate.paused`.

### 7.4 Fable(모델별 주간 몫)
- 지금: Fable 몫이 소진되면 런타임이 opus로 바꿔 이어 간다(`claude-runtime.provider.js:1020`).
- 오케스트레이션 세션에서 **사용자가 fable을 지정한 턴**(지휘자 또는 역할)만 aidev 옵션 `strictModel:true`로 이 대체를 끄고, Fable 몫 소진을 한도로 보고 §7.2/7.3과 같이 일시정지한다. 그 밖의 모든 턴은 지금처럼 opus 대체(I-7).

### 7.5 5분 확인과 재개 (런타임)
- `delegate_pauses`에 행이 있을 때만 5분 타이머가 돈다(행이 없으면 타이머 없음). 런타임 시작 시 행이 있으면 다시 켠다(재시작에도 이어짐).
- 확인: `providerUsageLimitsService.snapshotLive`(엔진별 캐시가 이미 호출 빈도를 제한) → 그 엔진의 `blockedUntil`이 null이고, 모델별 몫이었다면 그 창(`seven_day_fable` 등)이 풀렸으면 해제.
- 재개: `runDetachedChatTurn`(지휘자 채팅, `interruptActiveRun` 없음 — 채팅이 바쁘면 다음 확인 때 다시). 재개 턴의 aidev payload는 런타임이 만든다: `/route { text: 재개 메시지, sessionId, resume:true }`(지휘자 전문가·엔진 고정, 판정·학습 생략) → `POST /runs` → payload.
  - 하위 작업 재개 메시지: "[재개] 사용량 한도로 멈췄던 '디자인'(Gemini neon) 작업을 이어서 진행하세요. 작업: … 마지막 보고: …" → 지휘자가 같은 역할로 다시 위임(새 하위 세션, 요약으로 시작).
  - 지휘자 재개 메시지: "[재개] 사용량 한도로 멈췄던 작업을 이어서 진행하세요. 마지막 명령: …".
- 알림 `delegate.resumed`. 재개한 행은 지운다.
- 만료: `expires_at` = 생성 + 8일(주간 창 + 여유). 지나면 지우고 `delegate.expired` 알림.
- 취소: 앱의 일시정지 카드 취소 → 런타임 `DELETE /api/aidev-tools/delegate-pauses/:id`. 사용자가 그 채팅에 새 명령을 보내도 기록은 남고, 재개는 채팅이 한가할 때 들어간다.

### 7.6 로그아웃은 한도가 아니다
지정한 엔진이 로그아웃이면 `unavailable`("Gemini 로그인이 풀려 있습니다")로 돌려주고 지휘자가 사용자에게 알린다(일시정지 대상 아님). 다시 로그인한 뒤 사용자가 이어서 지시한다.

## 8. 게이트웨이 변경 (`deploy/aidev/auth-gateway`)
- OR-10 운영 스위치 `app_kv.delegation`(`off`|`admin`|`on`, 없음=off). `/engines` 응답에 계정 기준 `delegation_allowed:boolean`(앱이 토글을 보일지 결정).
- OR-18 세션 토글: `RouteInput.orchestration`(새 채팅의 첫 메시지, 허용 계정만 유효), `PUT /session-settings/:sid/orchestration`(그 채팅에 run이 없을 때만, 있으면 409), 인계·재개로 이어지는 세션의 상속(`inherited_from`). `ADD COLUMN orchestration TEXT`. `/route` 응답에 `orchestration:boolean`(오케스트레이션 세션에서만 true).
- OR-11 `/route`의 `subtask` 입력: 부수효과 생략(I-4), 역할·agent·engine·depth 적용, `engineStrict`(한도여도 다른 엔진 금지 → 한도면 `plan.limited`로 알려 런타임이 바로 `paused`).
- OR-12 `/route`의 `resume` 입력: 지휘자 전문가·엔진 고정, 판정·학습 생략.
- OR-13 역할 해석: 1차 감지(이름 사전), 2차 런타임 `/api/aidev-tools/role-assign` 호출(판정과 병렬, 상한 시간), 확정·검증, `session_settings.orchestration` 저장(`ADD COLUMN orchestration TEXT`). 지휘자 지정은 plan에, 엔진이 다르면 `switch_back`.
- OR-14 `runs.parent_run_id INTEGER`(ADD COLUMN). `POST /runs`가 받고 부모 소유권 확인(아니면 400). 지휘자 run당 하위 run 상한(기본 12, 초과 409).
- OR-15 결과 처리 분기: `parent_run_id` 있으면 기록만(I-4). 오케스트레이션 세션 run의 한도 실패는 `decideNext` → `pause_limit`.
- OR-16 알림 코드 `delegate.paused`·`delegate.resumed`·`delegate.expired`(notify.ts 문구 추가 — 기존 코드 불변). 런타임 → 게이트웨이 `POST /delegation/notify`.
- OR-17 `GET /session-settings/:sid`에 `orchestration` 필드 추가(앱의 토글 표시·한도 처리 분기용).

## 9. 런타임 변경 (`server/`, backend-module-standards 준수)
- OR-20 `aidev-tools/delegate-task.service.ts`: §6 전체(엔진 실행부, 메모리 세션, 잠금, 상한, 중단).
- OR-21 `aidev-tools/delegate-pause.service.ts` + DB 표 `delegate_pauses`(CREATE IF NOT EXISTS): §7.5 기록·타이머·재개·만료·취소.
- OR-22 `aidev-tools-mcp.ts`: `delegate_task` 정의(`AIDEV_DELEGATE=1`일 때만), 이 도구 호출에만 입력 종료·cancelled 중단(I-8).
- OR-23 `aidev-tools-mcp.routes.ts`: `delegate_task` 파싱 → 서비스, 요청 연결 끊김 → 중단. `aidev-tools.routes.ts`: `role-assign`, `delegate-pauses` 조회·취소.
- OR-24 `sanitizeAidevOptions`: `delegation`·`strictModel`·`roles` 필드(없으면 지금과 동일). `getMcpServerConfig`: payload `delegation:true`인 턴(오케스트레이션 세션)만 `AIDEV_DELEGATE`·`AIDEV_PERMISSION_MODE`.
- OR-25 `composeAgentInstructions`: 오케스트레이션 세션의 턴만 역할표·위임 규칙 추가.
- OR-26 Claude 런타임: `strictModel`이면 Fable→Opus 대체 대신 한도로 끝냄(§7.4). 세 엔진 런타임: 오케스트레이션 세션 턴(payload `delegation:true`)의 한도 종료를 `delegate-pause`에 알림.
- OR-27 role-assign 턴(판정 모델과 같은 엔진 순서, 도구 없음, 짧은 시간 상한).

## 10. 앱 변경 (`src/`, frontend-module-standards 준수, 웹·모바일 공통 hook)
- OR-30 `buildAidevPayload`에 `delegation: route.delegation === true`(+ 서버가 준 `strictModel`·`roles` 전달).
- OR-31 한도 처리: `handoffOnUsageLimit` 앞에서 오케스트레이션 세션이면 건너뛰고 일시정지 카드. `next.action === 'pause_limit'` 문구.
- OR-32 일시정지 카드(취소 버튼) — 웹 ChatInterface·모바일 ChatScreen.
- OR-33 세션 토글 UI: 새 채팅 입력창의 오케스트레이션 토글(`delegation_allowed`인 계정만, 기본 꺼짐), 채팅별 강도 상한과 같은 수명(`useChatEffortCap` 방식: 새 채팅은 앱이 보관 → 첫 메시지로 전송 → id가 생기면 저장). 진행 중 채팅은 읽기 전용 표시. 웹·모바일.
- 전용 UI(지휘자·하위 작업 트리)는 2단계. 1단계의 하위 작업 보고는 기존 MCP 도구 결과 카드로 보인다.

## 11. 데이터 변경 (모두 추가만, I-5)
| 위치 | 변경 |
|---|---|
| 게이트웨이 `runs` | `parent_run_id INTEGER` |
| 게이트웨이 `session_settings` | `orchestration TEXT` |
| 게이트웨이 `app_kv` | 행 `delegation` |
| 런타임 DB | 표 `delegate_pauses` |

## 12. 위험과 대응
| 위험 | 대응 |
|---|---|
| 지휘자를 멈춰도 하위 에이전트가 계속 파일 수정 | §6.5 중단 전파 + 실제 서버 정지 시나리오 |
| 수정 충돌 | 폴더당 수정 잠금, 병렬은 읽기만 |
| 재위임 루프·사용량 폭주 | 하위 에이전트에 플랫폼 MCP 없음, run당 하위 run 12, 호출당 시간 상한 |
| 채팅 목록 오염 | 하위 대화 미저장(I-6) + 테스트 |
| 라우팅·학습 오염 | `subtask`·`resume` 모드, 하위 run 분기(I-4) |
| 권한 우회 | 지휘자 권한 모드에 따른 `edit` 거부(§6.3) |
| 일시정지 중 런타임 재시작 | `delegate_pauses`는 DB, 시작 시 타이머 복구 |
| 재개 턴이 사용자의 작업과 겹침 | 채팅이 한가할 때만 재개(끼어들지 않음) |
| 옛 앱이 열린 기기에서 오케스트레이션 세션을 자동 인계 | 기존 인계 동작(파괴적이지 않음). 옛 앱은 토글이 없어 오케스트레이션 세션을 새로 만들 수 없다. 새 앱 배포와 함께 켜고, A단계에서 관찰 |
| 토글을 켠 줄 모르고 시작 | 기본 꺼짐, 진행 중 채팅에 "오케스트레이션 세션" 표시 |
| 역할 해석 오판 | 2차 해석 + 게이트웨이 검증 + 모호하면 되묻기, 실패면 지정 없음 |
| 기존 기능 회귀 | I-1~I-10과 §13의 무영향 테스트, 기본 꺼짐 상태로 먼저 배포 |

## 13. 테스트·검증
### 13.1 무영향 테스트(이 작업의 관문)
- OR-40 스위치 off: `/route` 응답이 변경 전과 동일(새 필드 `orchestration:false` 외), 역할 해석 턴 0회, 토글 안 보임.
- OR-41 스위치 on + 토글 off로 시작한 세션: 모델 이름이 있는 명령이어도 응답 동일, 역할 해석 턴 0회, `delegate_task` 없음.
- OR-41b 토글 고정: run이 생긴 채팅의 토글 변경은 409, 일반 세션이 도중에 오케스트레이션 세션이 될 수 없다.
- OR-42 payload에 `delegation` 없음: MCP `tools/list` 동일, 지시문 동일, MCP 환경 변수 동일.
- OR-43 MCP: 기존 도구의 진행 중 호출은 입력 종료 뒤에도 응답을 받는다(I-8).
- OR-44 일반 세션: 한도 → `switch_engine`·자동 인계, Fable → opus 대체가 지금과 같다.
- OR-45 마이그레이션: 운영 DB 사본에 적용 → 기존 질의 결과 동일.
- OR-46 기존 테스트 전체: 게이트웨이 `run-all.mjs`(38), 서버 `npm test`, `test:client`, typecheck, lint, `judge-eval`.

### 13.2 기능 테스트
- 게이트웨이(`delegation-test.mjs`): subtask 부수효과 없음, 부모 소유권, 하위 run 학습·검증 제외, 상한, 역할 해석 확정·검증·모호성(neon/opus 실제 목록), 사용자 지정 우선, `pause_limit`, 알림 코드.
- 런타임(vitest/node:test): 엔진 실행부 대체 테스트, 이어 가기·만료, 잠금, 상한, 중단 전파, 미저장, 권한 거부, `delegate_pauses` 타이머·재개·만료·취소·재시작 복구, `strictModel`.
- 앱: 토글 노출 조건·수명·고정, payload 필드, 오케스트레이션 세션의 한도 분기, 일시정지 카드.

### 13.3 실제 서버 시나리오(jazzlife, 스위치 admin)
토글 off로 시작한 채팅이 지금과 같은지 먼저 확인 → 토글 on으로 새 채팅 시작 → Claude 지휘 → Gemini neon 읽기 위임 → 이어 가기 3회 → opus 수정 위임 → 중간 정지(고아 프로세스 0) → 한도 강제(시험용 차단 기록) → 일시정지·알림 → 5분 확인 → 재개 → 런타임 재시작 중 일시정지 유지 → 채팅 목록 오염 0 → 토글 off로 시작한 다른 채팅 동작 동일.

## 14. 진행 단계
| 단계 | 내용 | 끝 조건 |
|---|---|---|
| OR-01 사전 실측(코드 변경 없음) | Claude SDK 스트리밍 입력+`persistSession:false` 여러 턴, agy ACP 같은 세션 재프롬프트, Claude Code·agy의 MCP 도구 호출 제한 시간(≥15분), `snapshotLive`로 한도 해제 판별 | 안 되는 엔진은 이어 가기 제외로 문서 갱신 |
| OR-02 게이트웨이 | OR-10~18 + 테스트 | 무영향 + 기능 테스트 통과 |
| OR-03 런타임 | OR-20~27 + 테스트 | 같음 |
| OR-04 앱 | OR-30~33 + 테스트 | 같음 |
| OR-05 배포(스위치 off) | ship | `verify-b`·기존 기능 회귀 0 |
| OR-06 A단계 | `delegation=admin`(jazzlife) | §13.3 전부 |
| OR-07 B단계 | 며칠 관찰: 하위 run, 고아 0, 목록 오염 0, 메모리, 일시정지·재개 기록 | 이상 없음 |
| OR-08 C단계 | `delegation=on` | 같음 |
- 각 단계는 별도 커밋. 끄기: `app_kv delegation=off` 한 줄(즉시, 런타임이 매 호출 확인). 코드 롤백도 데이터 되돌림이 필요 없다.

## 15. 2단계(범위 밖)
- 수정 병렬: 하위 작업별 worktree(`server/modules/worktrees` 재사용 여부는 착수 때 확인)와 병합·충돌 처리.
- 지휘자·하위 작업 트리 UI, 하위 작업 문장으로 새 전문가 설계(지금은 범용 에이전트로 처리).
- `opencode_task` 정리(지금은 손대지 않음).

## 16. 체크리스트
- [x] OR-00 선행: 로그아웃된 Gemini의 대체 목록이 계정 모델 목록을 덮어쓰던 버그 수정(`db0504b4`, 서버 확인)
- [ ] OR-01 사전 실측
- [ ] OR-10~18 게이트웨이
- [ ] OR-20~27 런타임
- [ ] OR-30~33 앱
- [ ] OR-40~46 무영향 테스트
- [ ] OR-05 배포(스위치 off)
- [ ] OR-06 A단계 / OR-07 B단계 / OR-08 C단계
