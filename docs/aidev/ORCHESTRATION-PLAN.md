# 오케스트레이션(지휘자 → 전문 에이전트 위임) — 설계 계획·체크리스트 (2026-12-09)

> 항목 ID(OR-…)로 추적한다. 완료하면 `[x]`, 로컬 확인만 됐으면 `[~]`. **서버에서 확인된 것만 [x]**.
> 여기 없는 일을 하게 되면 먼저 이 문서를 고친다. 이 문서의 사실은 2026-12-09 현재 코드(main `db0504b4`)를 직접 읽고 확인한 것이다.
> 같은 날 재검증으로 고친 논리 오류는 §17에 모았다(본문은 고친 뒤의 설계).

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
| I-1 | 두 겹으로 꺼져 있다 | ① 운영 스위치 `app_kv.delegation`(없음·`off`=아무도, `admin`=관리자만, `on`=전체)이 허용한 계정에만 토글이 보인다. ② 그 계정에서도 **토글을 켜고 시작한 세션**만 오케스트레이션 세션이 된다. 토글 기본값은 꺼짐 | 스위치 off·토글 off 각각에서 새 분기가 값싼 확인 한 번으로 빠지고 응답·데이터가 같음을 테스트 |
| I-2 | 전송 경로 불변 | 게이트웨이는 오케스트레이션 세션의 `/route` 응답에만 `orchestration`을 넣고(아니면 필드 자체가 없음 — 응답 바이트 동일), 앱은 그때만 aidev payload에 `delegation:true`를 더한다. `/engines`의 `delegation_allowed`도 true일 때만 넣는다. 옛 앱·토글 off 세션은 그 필드가 없어 아무것도 바뀌지 않는다. 런타임은 그 필드가 `true`일 때만 MCP에 `AIDEV_DELEGATE=1`을 준다 | 필드 없음 → `/route`·`/engines` 응답, MCP `tools/list`·지시문·환경 변수가 지금과 동일 |
| I-3 | 라우팅 불변 | 역할 해석은 **오케스트레이션 세션의 명령에서만**, 하위 작업 분기(`subtask`)·재개(`resume`)는 그 입력이 있을 때만 동작. 일반 세션의 명령은 이름 감지조차 하지 않는다. 판정 모델 프롬프트·판정 캐시·Laya 질문은 손대지 않는다 | 일반 세션의 `/route` 응답이 지금과 동일 + 기존 라우팅 테스트 전체 + `judge-eval` 동일 |
| I-4 | 학습·통계 불변 | 하위 run(`parent_run_id` 있음)은 예시 학습·교훈 반영·다음 조치·검증·교훈 정리·알림에서 빠진다. `/route`의 `subtask` 모드는 `addExamples`·`enqueueCreate`·백그라운드 설계·제안 알림을 하지 않는다 | 게이트웨이 테스트: 하위 run 결과가 agent_examples·lessons·next_action·verification을 바꾸지 않음 |
| I-5 | 데이터는 추가만 | `ADD COLUMN`(nullable)·`CREATE TABLE IF NOT EXISTS`만. 기존 행·기존 칸의 의미를 바꾸지 않는다. 기존 표 `session_settings`에는 칸을 더하지 않는다(그 표의 정리 DELETE 네 곳이 새 칸을 모르고 행을 지운다 — §17-2). 롤백에 되돌릴 마이그레이션이 없다 | 마이그레이션 테스트(기존 DB 사본에 적용 → 기존 질의 결과 동일) |
| I-6 | 채팅 목록 불변 | 하위 대화는 저장하지 않는다(Claude `persistSession:false`, Gemini는 닫을 때 대화 삭제, Codex는 `threadSource:'subagent'` — 동기화가 이미 건너뜀). 동기화 코드는 고치지 않는다 | 하위 작업 뒤 sessions 표·`~/.claude/projects`에 새 세션 없음 |
| I-7 | 기존 기능 동작 불변 | `opencode_task`·`remote_agent`·독립 검증기·인계·Fable→Opus 대체·앱의 한도 자동 인계(`handoffOnUsageLimit`)·escalation은 **오케스트레이션 세션이 아니면** 그대로. 다르게 도는 것은 §7의 한도 처리뿐이고, 그것도 오케스트레이션 세션에서만 | 각 기능의 기존 테스트 전체 통과 + "일반 세션" 경로 테스트 |
| I-8 | MCP 프로세스 동작 불변 | MCP 프로세스의 입력 종료·`notifications/cancelled` 처리는 고치지 않는다. 하위 작업의 수명은 MCP 호출이 아니라 **지휘자 run**에 묶는다(§6.5: 지휘자 run이 그 채팅의 진행 중 run이 아니게 되면 런타임이 중단) | MCP 프로세스 기존 테스트 그대로 통과, 새 도구 2개 외 `tools/list` 동일 |
| I-9 | 자원 상한 | 런타임당 동시 하위 턴 3, 살아 있는 하위 세션 4(20분 미사용 시 정리), 지휘자 run당 하위 run 12 | 상한 테스트 |
| I-10 | 배포 불변 | 하위 턴은 지휘자 run 안에서만 돈다(지휘자 run이 끝나면 중단 — drain이 지휘자 run을 기다리는 동안만 산다). 런타임 종료(SIGTERM) 때 남은 하위 턴을 모두 닫는다. 일시정지 기록은 런타임 DB에 있어 재시작 뒤에도 이어진다 | 실제 서버: 정지·재시작 시나리오(§13.3) |

**의도된 영향(무영향의 예외가 아님)** — 문서에 남겨 둔다:
- 하위 에이전트도 사용자의 구독 사용량을 쓴다. 그래서 같은 계정의 다른 채팅이 한도에 더 빨리 닿을 수 있다. 사용자가 토글을 켠 세션에서만 쓰이고, 상한(I-9)으로 줄인다.
- 하위 run은 `session_id` 없이 `parent_run_id`로만 지휘자 run에 묶인다 — 채팅의 run을 읽는 모든 코드(채팅 전문가 유지·등급 하한·검증·판정)가 하위 run을 보지 않는다.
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
| 앱은 모르는 `next.action`을 받으면 카드 문구가 없고 실행 시 `dismiss` | `useEscalation.ts:137, 268~273` | 그래도 새 action은 만들지 않는다(§17-4) |
| jazzlife의 Gemini 목록(12-09): `gemini-4-neon`(기본)·`gemini-4-carbon`·`gemini-4-hydrogen`·`gemini-pro-orchestrator(-neon/-argon)`·`claude-opus-5-5`·`claude-sonnet-5-5` | 게이트웨이 `user_engine_models` | 이름 사전·모호성 규칙(§4.3) |
| 새 채팅의 채팅별 설정(강도 상한·모델 하한)은 앱이 들고 있다가 첫 메시지와 함께 `/route`로 보내고, 채팅 id가 생기면 `session_settings`에 저장 | `useChatEffortCap.ts`, `useAidevRouting.ts:178~179`, `routing.ts:99~100` | 오케스트레이션 토글도 같은 수명(§4.0) |
| `fable`은 게이트웨이에서 `best`의 별칭 | `routing.ts:199` | 이름 사전 |
| 새 채팅의 첫 run은 `session_id` 없이 만들어지고, 턴이 끝날 때 런타임의 끝 보고(`reportRunEnd`, 모든 settled run)가 세션 id를 붙인다. 앱도 `complete`를 보면 같은 보고를 하고, 게이트웨이는 먼저 온 보고만 센다 | `server/index.ts:73`, `aidev-tools.service.ts:794`, `aidev-api.ts:971~1015` | 토글 저장은 PUT이 아니라 결정 기록 + 한 번만 쓰기(§4.0, §17-1) |
| 사용자가 끼어들어 밀려난(`superseded`) run은 settled 알림이 없어 끝 보고도 없다 | `chat-run-registry.service.ts:162~170` | 하위 작업 수명은 settled 알림이 아니라 감시로(§6.5) |
| run의 `usage_limit_resets_at`은 계정의 **엔진 전체** 한도가 된다(`engineLimitedUntil`, 다른 채팅 라우팅이 그 엔진을 건너뜀) | `store-aidev.ts:968` | Fable 몫 소진은 `usage_limit`으로 보고하면 안 된다(§7.4, §17-3) |
| 실패(exit≠0) run은 `decideNext`·`applyLessonOutcome`·교훈 정리를 탄다. exit 0 + `verify:false`(중단)은 outcome `unknown`으로 아무것도 배우지 않는다 | `aidev-api.ts:299~330, 1003~1015` | 일시정지는 실패가 아니라 중단으로 끝낸다(§7.4) |
| `session_settings` 행 정리 DELETE 네 곳이 `effort_cap·target_id·model_floor·pinned_engine`이 모두 NULL이면 행을 지운다 | `store-aidev.ts:404, 421, 454, 487` | 오케스트레이션 설정은 별도 표(§11, §17-2) |
| 런타임은 턴마다 `cwd`·`permissionMode`·`toolsSettings`·aidev payload를 `dispatchRun`에서 받는다 | `chat-websocket.service.ts:289~353` | 지휘자 맥락을 거기서 기록 → 권한 모드를 MCP 환경으로 넘길 필요 없음(§6.3) |
| 기존 긴 도구는 `waitSec`로 기다리고 끝나지 않으면 id를 돌려준다(`platform_ship_status` ≤600, `remote_logs`) | `aidev-tools-mcp.ts:156~245` | `delegate_task`도 같은 방식(§5) — 엔진별 MCP 호출 제한 시간에 기대지 않음 |
| 모바일에는 한도 자동 인계가 없다(결과 보고만) | `src-mobile/screens/ChatScreen.tsx:226~230` | 한도 분기는 웹에만, 모바일은 표시만 |
| 로그아웃된 Gemini의 대체 목록이 계정 목록을 덮어쓰던 버그 | (수정 `db0504b4`, 배포됨) | 선행 조건 해결 |

## 3. 전체 구조
```
새 채팅 시작: 입력창 오케스트레이션 토글(허용 계정에만 보임) ─▶ 첫 메시지와 함께 /route {orchestration:true}
                                                              ─▶ 결정에 표시 → 그 run에 세션 id가 붙는 순간 session_orchestration에 한 번만 기록
오케스트레이션 세션의 명령 ─▶ 앱 beforeSend ─▶ 게이트웨이 /route
                                 ├ (모델 이름 감지) 역할 해석 턴 ─▶ session_settings.orchestration.roles
                                 └ plan(지휘자 엔진·모델) + orchestration:true ─▶ payload delegation:true
일반 세션의 명령 ─▶ 지금과 똑같음(새 단계 없음)
             ─▶ 지휘자 턴(기존 전송 경로, dispatchRun이 지휘자 맥락 기록) ── MCP delegate_task{role?|agent?, task, mode, depth?, sessionId?, waitSec?}
                                              ▼                                    delegate_result{taskId, waitSec?}
                       런타임 delegate-task.service
                         ① 지휘자 맥락(AIDEV_RUN_ID)·상한 확인 ② /route {subtask:{parent_run_id, role?, …}} (게이트웨이가 세션·스위치 확인)
                         ③ POST /runs {parent_run_id} ④ 엔진 별도 턴(전문가 프롬프트·교훈·지식, 플랫폼 MCP 없음)
                         ⑤ PATCH /runs/:id/outcome(기록만) ⑥ {status, report, sessionId, taskId, …}
                         지휘자 run이 끝나면(정지·밀려남·완료) 남은 하위 턴 중단
                         한도 ─▶ status:"paused" + 일시정지 기록(런타임 DB) ─▶ 5분 확인 ─▶ runDetachedChatTurn(재개)
```

## 4. 세션 토글과 역할별 모델 지정
### 4.0 오케스트레이션 토글 (세션 시작 때 결정)
- **보이는 곳**: 새 채팅의 입력창(웹 작업대·모바일). 운영 스위치가 허용한 계정에만 보인다. 기본값은 꺼짐.
- **수명**: 새 채팅에서 켠 값은 앱이 들고 있다가 첫 메시지와 함께 `/route {orchestration:true}`로 보낸다(세션 id 없음). 게이트웨이는 허용 계정이면 그 판정 기록(`decision_log.orchestration`, JSON `{conductor, roles}` — 값이 있으면 오케스트레이션 판정)에 표시하고 응답에 `orchestration`을 넣는다. 앱은 채팅 id가 생기면 그 표시를 그 id로 옮겨(`useChatEffortCap`의 `chatCap`과 같은 방식) 그 채팅의 다음 전송에도 `orchestration:true`를 보낸다.
- **저장(한 번만 쓰기)**: 게이트웨이가 `session_orchestration` 행을 만든다. ① 결과 보고(PATCH outcome)가 표시된 판정의 run에 세션 id를 붙일 때(런타임이 모든 run 끝에 보고 — 앱이 닫혀도 저장됨), ② 세션 id가 있는 `/route {orchestration:true, orchestrationDecision}`일 때(첫 run이 밀려나 끝 보고가 없었던 경우 — 앱이 첫 전송의 판정 id를 함께 보내 그 판정의 지휘자·역할로 기록). 둘 다 **그 세션에 표시 없는 최상위 run이 하나도 없을 때만** 쓴다 → 일반 채팅은 도중에 오케스트레이션 세션이 될 수 없다. 행은 지우거나 끄는 경로가 없다(세션 끝까지 고정). PUT 끝점은 두지 않는다(§17-1).
- **표시**: 진행 중 채팅의 입력창에는 토글 대신 "오케스트레이션 세션" 표시만 보인다(읽기 전용, `GET /session-settings/:sid`의 `orchestration`). 오케스트레이션을 쓰려면 새 채팅을 토글을 켜고 시작한다.
- **지휘자 엔진은 세션 동안 고정**: 오케스트레이션 세션의 `/route`는 `switch_back`(다른 엔진 새 세션으로 인계)을 내지 않고 plan 엔진을 그 채팅의 엔진으로 둔다. 같은 엔진 안의 모델 변경만 반영한다. 다른 엔진으로 지휘자를 바꾸는 것은 2단계(§15). 재개 턴은 같은 세션이라 상속이 필요 없다.
- **판정 기준**: `session_orchestration` 행이 있거나(세션 id가 있을 때) 이번 요청이 허용 계정의 새 채팅 `orchestration:true`일 때만 오케스트레이션 턴이다. `/route` 응답의 `orchestration`이 §4.1~§7 모든 분기의 유일한 기준이다.

### 4.1 사용자 입력에서 읽기 (2단계, 오케스트레이션 세션의 명령에서만)
1. **1차 — 규칙 감지(모델 호출 없음)**: 명령에서 이름 사전(§4.2)의 단어를 찾는다. 하나도 없으면 아무것도 하지 않는다. 일반 세션의 명령은 1차도 하지 않는다(I-3).
2. **2차 — 역할 해석 턴**: 이름이 있을 때만, 판정 모델과 **동시에** 짧은 턴을 돌린다(판정 프롬프트는 건드리지 않음, I-3). 런타임 `/api/aidev-tools/role-assign`, 엔진은 판정과 같은 순서(Claude sonnet → Codex terra). 결과:
   `{ conductor: {name, effort?} | null, roles: [{role, name, effort?}], clear: boolean }` — `name`은 사용자가 쓴 모델 이름 그대로.
3. **게이트웨이 확정**: 각 `name`을 이름 사전으로 엔진·모델로 바꾸고 검증한다(허용·로그인 엔진, 그 엔진 목록에 있는 모델). 실패 항목은 버리고 이유를 남긴다(엔진이 로그아웃이면 "Gemini 로그인이 풀려 있습니다", 사전에 없으면 "neon이라는 모델을 찾지 못했습니다").
4. 감지가 잘못 걸려도("네온사인 디자인") 2차 해석이 지정이 아니라고 판단하면 끝 — 짧은 턴 한 번만 늘 뿐 잘못된 배정은 없다. 해석이 실패·시간 초과면 "지정 없음"으로 진행하고 전송을 막지 않는다.

### 4.2 이름 사전 (계정마다)
- 고정 목록: Claude `haiku·sonnet·opus·best`(별칭 `fable`), Codex 계열 `luna·terra·sol·astra`(각 계열의 최신 모델로 돈다, 2026-12-13 [AGENT-AUTO-UPDATE.md](AGENT-AUTO-UPDATE.md)). Codex 모델을 정확히 쓰면(`gpt-6.3-astra`) 그 모델로 돈다.
- 계정의 실제 목록(`user_engine_models`, Gemini): id의 마지막 조각이 짧은 이름(`gemini-4-neon` → `neon`).
- 한글 표기(고정 목록): 페이블·오퍼스·소넷·하이쿠·솔·테라·루나·아스트라.
- 엔진 이름: claude·클로드, codex·코덱스, gemini·제미나이(엔진만 지정한 역할에 사용).

### 4.3 이름 → 엔진·모델 규칙
1. **원래 엔진 우선**: opus·sonnet·fable은 Claude 엔진. Gemini 목록의 `claude-opus-5-5` 등은 사용자가 엔진까지 말했을 때만("제미나이로 opus").
2. **기본 계열 우선**: `neon`은 `gemini-<버전>-neon`(강도 있는 기본 계열)이 orchestrator 변형보다 먼저, 같으면 계정 기본 모델. → `gemini-4-neon`. orchestrator 모델은 "orchestrator"라고 말했을 때만.
3. 그래도 하나로 안 정해지면 추측하지 않고 지휘자를 통해 사용자에게 되묻는다.
4. 엔진만 지정한 역할("구현은 제미나이")은 엔진만 고정, 모델은 그 엔진 안에서 강도로.

### 4.4 저장과 적용
- 저장: 게이트웨이 새 표 `session_orchestration(user_id, session_id, conductor TEXT, roles TEXT, created_at, updated_at)`(행이 있으면 오케스트레이션 세션, §4.0). 역할표 JSON = `{역할: {engine, model?, effort?}}`. 새 채팅의 첫 명령에서 읽은 지휘자·역할은 판정 기록(`decision_log.orchestration`)에 두었다가 행을 만들 때 옮긴다. 역할표는 세션 안에서 누적된다: 같은 역할은 최신 값으로 교체, "역할 지정 해제"(`clear`)면 삭제, 역할을 말하지 않은 명령은 저장된 역할표를 그대로 쓴다. 한 일에 여러 모델을 지정하면("opus, astra, neon이 상의해서 계획") 모델마다 역할 하나 — `계획(opus)`·`계획(astra)`·`계획(neon)`(역할 22자+모델 16자, 런타임의 40자 안) — 로 두고 지휘자는 그 일을 모두에게 맡긴다; 그 역할을 다시 지정하거나 해제하면 모델별 항목도 함께 바뀐다(12-21: 역할당 키 하나라 마지막 neon만 남던 것). 같은 모델들이 함께 맡는 일은 하나만 둔다(12-27: "기능과 UI 등 모든 부분을 opus와 astra가 상의해"가 네 역할 × 두 모델 = 8명이 되던 것) — 역할 읽기 지시문이 상의를 역할 하나로 묶고, 게이트웨이 `onePerGroup`이 같은 모델 조합의 나머지를 뺀다(새 지정이 우선, 합쳐진 이름으로 맡겨도 같은 모델로 돈다). 여럿이 하는 것은 상의·계획뿐이고 그 뒤의 실행은 작업마다 한 명이다. 역할표는 모델 지정이지 에이전트가 아니다: 입력창의 미니미는 맡은 일이 있는 동안만 있고 끝나면 퇴장한다(12-18의 "쉬는 역할도 서 있기"를 바꿈).
- **지휘자**: 새 채팅이면 이번 전송의 plan(engine·model·effort)으로. 진행 중 채팅에서는 같은 엔진 안의 모델만 바꾼다(§4.0 — 엔진 변경은 2단계, 해석 결과에 "지휘자 엔진은 새 채팅에서만 바꿀 수 있습니다"를 남겨 지휘자가 알린다).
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
- 노출: `AIDEV_DELEGATE=1`일 때만 `tools/list`에 `delegate_task`·`delegate_result` 두 개를 더한다(I-2). 하위 에이전트 턴에는 플랫폼 MCP 자체가 없다(재위임·원격 PC 조작 불가).
- `delegate_task` 입력: `task`(필수, 자기완결적 지시, ≤ 60000자), `mode`(`read`|`edit`, 기본 read), `role?`, `agent?`(전문가 이름), `depth?`(0~4), `sessionId?`(같은 지휘자 run 안의 하위 대화 이어 가기), `waitSec?`(0~600, 기본 240).
- `delegate_result` 입력: `taskId`, `waitSec?`(0~600, 기본 240). 기존 `platform_ship_status`처럼 끝날 때까지 이어서 기다린다 — 엔진별 MCP 호출 제한 시간에 기대지 않고, 읽기 작업 여러 개를 먼저 맡기고 나중에 모아 받는 병렬도 된다.
- 엔진별 MCP 호출 제한: Codex 45분(`tool_timeout_sec 2700`)·OpenCode 45분(설정값), **agy(Gemini)는 3분**(12-09 실측, "MCP tool call … timed out after 3m0s"; ACP로 넘기는 서버 설정엔 제한 시간 칸이 없다) → Gemini 지휘자는 호출당 최대 150초만 기다리고 `running`을 돌려준다(`MAX_WAIT_SEC_BY_ENGINE`).
- 출력: `{ status, taskId, role, agent, engine, model, effort, seconds, report, sessionId, runId, message? }`
  - `running` 아직 진행 중(`delegate_result`로 이어서) / `done` 보고 완료 / `paused` 사용량 한도로 일시정지(§7) / `expired` 하위 세션이 사라짐(지휘자 run 종료·런타임 재시작·20분 미사용) — 요약을 담아 새로 보낼 것 / `busy` 수정 잠금 중 / `unavailable` 스위치 꺼짐·오케스트레이션 세션 아님·엔진 로그아웃·지정 모델 없음 / `refused` 권한(§6.3)·상한 초과 / `failed` 실행 오류 / `cancelled` 지휘자 run이 끝나 중단됨.
- 지휘자 지시문(`composeAgentInstructions`에 오케스트레이션 세션의 턴만 추가): 역할표, 위임 규칙(자기완결 지시·보고 재확인·수정 위임 중 직접 수정 금지; 12-18부터 지휘자는 작업을 직접 하지 않는다 — 역할표의 역할은 지휘자와 같은 모델이어도 그 역할로, 그 밖의 일은 role 없이 맡기고, 만족할 결과까지 확인·재지시; 12-21부터 지휘자는 결정·명령만 한다 — task는 정확한 명령(목표·대상·할 일·하지 말 것·완료 기준·보고), 파악·검증도 하위 에이전트에게(검증은 그 일을 하지 않은 하위 에이전트), 하위 에이전트는 범위 밖의 일을 하지 않고 보고의 "지휘자에게 요청"으로 올리며 지휘자가 하나씩 결정, 사용자 승인이 필요한 명령만 승인 뒤 지휘자가 실행), `paused`를 받으면 받은 결과까지 정리하고 사용자에게 일시정지를 알린 뒤 턴을 마칠 것.

## 6. 하위 작업 실행 (런타임 `delegate-task.service.ts`)
### 6.1 순서
1. MCP 환경의 `AIDEV_RUN_ID`로 지휘자 맥락(§6.3)을 찾는다. 없으면(오케스트레이션 턴이 아님) `unavailable`. 런타임 상한(§6.4) 확인.
2. `POST /internal/aidev/route { text: task, sessionId: 지휘자 채팅, subtask: { parent_run_id, role?, agent?, depth? }, projectPath }` — 게이트웨이가 매 호출 운영 스위치·오케스트레이션 세션·부모 run 소유권·하위 run 상한을 확인(스위치를 끄면 즉시 막힘). 부수효과 없음(I-4). 역할이 지정됐으면 엔진·모델 고정, 아니면 지휘자 엔진(`engineStrict`, 한도여도 다른 엔진으로 안 넘김).
3. `POST /internal/aidev/runs { …, parent_run_id }`.
4. 엔진 별도 턴(호출마다 한 턴, 끝나면 프로세스 없음): Claude `query`(`persistSession:false`, `settingSources:[]`), Codex `startThread({threadSource:'subagent'})`, Gemini `askGeminiSideTurn`(끝나면 대화 삭제). 지시문 = 하위 에이전트 규칙 + 전문가 프롬프트·교훈·지식. 하위 턴에는 플랫폼 MCP가 없다.
5. `PATCH /runs/:id/outcome`(exit_code, tool_errors, usage_limit, verify:false) — 하위 run은 기록만(I-4).
6. 결과 반환(보고는 마지막 20000자).

### 6.2 하위 대화 이어 가기 (구현: 상태 없는 요약 재전송)
- `sessionId` → 그 하위 대화의 앞선 작업·보고 쌍(최근 6개)을 런타임 메모리에 두고, 이어 가는 호출은 그것을 프롬프트 앞에 다시 실어 **새 턴**으로 보낸다. 호출 사이에 살아 있는 엔진 프로세스가 없으므로 고아 프로세스가 생길 수 없고, 엔진별 이어 가기 실측(OR-01)이 필요 없다.
- 그 지휘자 run 안에서만 유효. 20분 미사용·지휘자 run 종료·런타임 종료 시 지운다. 런타임당 최대 4개(초과 시 가장 오래된 것부터). 사라졌으면 `expired`. 저장하지 않으므로 채팅 목록 오염 없음(I-6).

### 6.3 권한
- `read`: 각 엔진의 읽기 전용(Claude plan·Codex read-only·Gemini read 종류만).
- `edit`: 프로젝트 안 수정·명령 실행. 하위 에이전트 규칙으로 삭제·push·배포·설치·reset 금지. 권한은 지휘자 턴의 모드를 그대로 따른다: `bypassPermissions`·`skipPermissions` → 모두 허용(Claude bypass, Codex danger-full-access, Gemini check), `acceptEdits`·`auto` → 수정만 자동(Claude는 같은 모드 + 사용자에게 물어야 하는 도구는 거부, Codex workspace-write — Landlock 서버에서는 채팅과 같이 danger-full-access, Gemini는 읽기+edit·move만). 하위 턴은 사용자 승인 카드를 띄울 수 없다.
- `edit`는 **지휘자 턴의 권한 모드가 수정을 자동 허용할 때만**(`acceptEdits`·`auto`·`bypassPermissions`, 또는 설정 `skipPermissions`이면서 `plan`이 아님 — 앱의 권한 모드는 세 엔진 공통 값). 아니면 `refused`.
- 지휘자 맥락: `dispatchRun`이 aidev payload `delegation:true`인 턴(만)에서 `{ runId, sessionId, provider, cwd, permissionMode, skipPermissions, model, effort }`를 런타임 메모리에 기록한다(그 run이 끝나면 지움). 세 엔진 런타임·MCP 환경은 고치지 않는다(§17-6).

### 6.4 동시성
- 프로젝트 폴더당 수정 잠금: `edit`는 하나씩, 잠겨 있으면 `busy`. `read`는 동시 3개까지.
- 병렬 수정(하위 작업별 worktree 격리·병합)은 2단계(§15).

### 6.5 중단 전파 (I-8, I-10)
```
하위 턴이 도는 동안 10초마다: 그 지휘자 run(runId)이 여전히 채팅의 진행 중 run인가? (chatRunRegistry.activeConductor — 런타임 메모리)
  아니면(사용자 정지·끼어들어 밀려남·지휘자가 기다리지 않고 턴 종료) → 하위 턴 중단
    (Claude abortController / Codex AbortSignal / Gemini client.close) → 하위 run exit_code=130, verify:false, status cancelled
지휘자 run의 settled 알림 → 그 run의 하위 턴·하위 세션 즉시 정리(감시는 settled가 없는 밀려남까지 덮는 안전망)
런타임 SIGTERM(shutdownRuntimeServices) → 진행 중 하위 턴·세션 전부 닫기
```
- MCP 프로세스는 고치지 않는다(I-8). 기다리던 `delegate_task`/`delegate_result` 호출은 엔진이 끝나며 함께 버려진다.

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
1. 런타임: 지휘자 run의 settled 알림에 한도(`usageLimit`, 또는 §7.4의 `modelLimit`)가 있고 그 run에 지휘자 맥락(§6.3)이 있으면 `delegate_pauses`에 `kind:'conductor'`로 기록(지휘자 엔진·모델·강도·권한 모드·작업 폴더 — 재개 턴 옵션).
2. 게이트웨이 `settleOutcome`: 오케스트레이션 세션 run의 한도 실패에는 `decideNext`를 부르지 않는다(next 없음 → 옛 앱·새 앱 모두 다른 엔진 제안 카드가 없다). 새 action은 만들지 않는다(§17-4). 한도 기록(`usage_limit_resets_at`)·교훈 처리는 지금과 같다.
3. 새 웹 앱: `handoffOnUsageLimit` 앞에서 그 채팅이 오케스트레이션 세션이면(그 채팅의 route 응답 또는 `GET /session-settings/:sid`의 `orchestration`) 자동 인계를 건너뛴다. 일반 세션은 지금처럼 인계(I-7). 모바일은 원래 자동 인계가 없다.
4. 일시정지 카드: 웹·모바일이 오케스트레이션 세션을 열 때와 그 채팅의 `complete` 뒤에 런타임 `GET /api/aidev-tools/delegate-pauses?session=`을 읽어 "일시정지됨 — 해제되면 자동 재개"(취소 버튼)를 보인다 — 지휘자·하위 작업·Fable 일시정지를 한 목록으로.
5. 알림 `delegate.paused`.

### 7.4 Fable(모델별 주간 몫)
- 지금: Fable 몫이 소진되면 런타임이 opus로 바꿔 이어 간다(`claude-runtime.provider.js:1020~1029, 1277, 1405, 1442`). 그 거절은 `complete`에 한도로 싣지 않는다(계정은 여유가 있으므로).
- 오케스트레이션 세션에서 **사용자가 fable을 지정한 턴**(지휘자 또는 역할)만 aidev 옵션 `strictModel:true`로 이 대체를 끄고 일시정지한다. 그 밖의 모든 턴은 지금처럼 opus 대체(I-7).
- 지휘자 턴의 Fable 일시정지는 `complete { exitCode:0, aborted:true, modelLimit:{model:'fable', resetsAt} }`로 끝낸다. ① `usageLimit`으로 싣지 않는다 — 게이트웨이가 Claude 엔진 전체를 막아 다른 일반 채팅의 라우팅이 바뀐다(§2, §17-3). ② exit 1로 끝내지 않는다 — 실패로 세어 `decideNext`·교훈을 탄다. 중단(exit 0, verify:false)은 outcome `unknown`으로 아무것도 배우지 않는다. 채팅에는 "Fable 주간 한도 — 일시정지, 해제되면 자동으로 이어 갑니다" 상태 문구를 보낸다. `recordBlock`도 하지 않는다(엔진 차단 아님).
- 하위 작업의 Fable 일시정지: 하위 run 결과에 `usage_limit`을 싣지 않고(같은 이유) exit 0·`verify:false`로 기록, `delegate_task`는 `paused`.
- 해제 판별: Fable 창은 SDK가 이름을 주지 않으므로(`claude-runtime.provider.js:707`) 기억한 해제 시각(`fableLimitedUntil`/거절의 `resetsAt`)이 지났으면 재개를 시도한다. 다시 거절되면 다시 일시정지(같은 행 갱신).
- 다른 모델 몫(Opus 주간 등, `rate_limit_event`에 `seven_day_<모델>`로 이름이 옴, 12-09 추가): 오케스트레이션 세션의 턴이 그 거절로 오류로 끝나면(던진 오류 또는 `is_error` 결과) 지휘자·하위 작업 모두 같은 방식으로 일시정지 — `modelLimit:{model, resetsAt}`(시각이 없으면 5시간 뒤), 계정 한도로 싣지 않음. 일반 세션은 지금처럼 오류 문구("다른 Claude 모델로 다시 보내세요").

### 7.5 5분 확인과 재개 (런타임)
- `delegate_pauses`에 행이 있을 때만 5분 타이머가 돈다(행이 없으면 타이머 없음). 런타임 시작 시 행이 있으면 다시 켠다(재시작에도 이어짐).
- 확인(구현): 행의 `blocked_until`(알면)이 지났고, 계정 한도면 `providerUsageLimitsService.snapshot()`의 그 엔진 `blockedUntil`이 null일 때 해제(창의 재설정 시각, 시각을 모르는 거절은 5시간 뒤 풀린다 — 외부 호출 없음). 모델 몫(Fable)은 §7.4의 해제 시각만. 한 채팅의 풀린 기록은 재개 메시지 하나로 묶는다.
- 재개: `runDetachedChatTurn`(지휘자 채팅, `interruptActiveRun` 없음 — 채팅이 바쁘면 다음 확인 때 다시). 옵션은 일시정지 기록의 지휘자 맥락(model·effort·permissionMode·cwd). 재개 턴의 aidev payload는 런타임이 만든다: `/route { text: 재개 메시지, sessionId, resume:true }`(지휘자 전문가·엔진 고정, 판정·학습 생략, 오케스트레이션 세션이 아니면 거부) → `POST /runs` → payload(`delegation:true`). 재개 run의 끝 보고는 기존 settled 경로가 한다(`aidevRunId`).
  - 하위 작업 재개 메시지: "[재개] 사용량 한도로 멈췄던 '디자인'(Gemini neon) 작업을 이어서 진행하세요. 작업: … 마지막 보고: …" → 지휘자가 같은 역할로 다시 위임(새 하위 세션, 요약으로 시작).
  - 지휘자 재개 메시지: "[재개] 사용량 한도로 멈췄던 작업을 이어서 진행하세요. 마지막 명령: …".
- 알림 `delegate.resumed`. 재개한 행은 지운다.
- 만료: `expires_at` = 생성 + 8일(주간 창 + 여유). 지나면 지우고 `delegate.expired` 알림.
- 취소: 앱의 일시정지 카드 취소 → 런타임 `DELETE /api/aidev-tools/delegate-pauses/:id`. 사용자가 그 채팅에 새 명령을 보내도 기록은 남고, 재개는 채팅이 한가할 때 들어간다.

### 7.6 로그아웃은 한도가 아니다
지정한 엔진이 로그아웃이면 `unavailable`("Gemini 로그인이 풀려 있습니다")로 돌려주고 지휘자가 사용자에게 알린다(일시정지 대상 아님). 다시 로그인한 뒤 사용자가 이어서 지시한다.

## 8. 게이트웨이 변경 (`deploy/aidev/auth-gateway`)
- OR-10 운영 스위치 `app_kv.delegation`(`off`|`admin`|`on`, 없음=off). `/engines` 응답에 허용 계정만 `delegation_allowed:true`(아니면 필드 없음 — 앱이 토글을 보일지 결정).
- OR-18 세션 토글(§4.0): `RouteInput.orchestration`(허용 계정만 유효), 판정 기록 `decision_log.orchestration`(ADD COLUMN TEXT), 새 표 `session_orchestration`, 한 번만 쓰기 두 곳(① outcome PATCH가 표시된 판정의 run에 세션 id를 붙일 때 ② 세션 id가 있는 `/route {orchestration:true}`), 둘 다 "표시 없는 최상위 run 없음" 확인. `/route` 응답의 `orchestration`은 오케스트레이션 턴에서만(아니면 필드 없음). 오케스트레이션 세션은 `switch_back` 없음·plan 엔진=채팅 엔진.
- OR-11 `/route`의 `subtask` 입력: 부수효과 생략(I-4), 역할·agent·engine·depth 적용, `engineStrict`(한도여도 다른 엔진 금지 → 한도면 `plan.limited`로 알려 런타임이 바로 `paused`).
- OR-12 `/route`의 `resume` 입력: 지휘자 전문가·엔진 고정, 판정·학습 생략.
- OR-13 역할 해석: 1차 감지(이름 사전), 2차 런타임 `/api/aidev-tools/role-assign` 호출(판정과 병렬, 상한 시간), 확정·검증, `session_settings.orchestration` 저장(`ADD COLUMN orchestration TEXT`). 지휘자 지정은 plan에, 엔진이 다르면 `switch_back`.
- OR-14 `runs.parent_run_id INTEGER`(ADD COLUMN). `POST /runs`가 받고 부모 소유권 확인(아니면 400). 지휘자 run당 하위 run 상한(기본 12, 초과 409).
- OR-15 결과 처리 분기: `parent_run_id` 있으면 기록만(I-4). 오케스트레이션 세션 run의 한도 실패는 `decideNext`를 건너뜀(next 없음).
- OR-16 알림 코드 `delegate.paused`·`delegate.resumed`·`delegate.expired`(notify.ts 문구 추가 — 기존 코드 불변). 런타임 → 게이트웨이 `POST /delegation/notify`.
- OR-17 `GET /session-settings/:sid`에 오케스트레이션 세션만 `orchestration: {conductor, roles}` 필드(아니면 없음 — 앱의 표시·한도 분기용).

## 9. 런타임 변경 (`server/`, backend-module-standards 준수)
- OR-20 `aidev-tools/delegate-task.service.ts`: §6 전체(지휘자 맥락, 엔진 실행부, 메모리 세션, 잠금, 상한, 감시 중단, 종료 정리).
- OR-21 `aidev-tools/delegate-pause.service.ts` + DB 표 `delegate_pauses`(CREATE IF NOT EXISTS): §7.5 기록·타이머·재개·만료·취소.
- OR-22 `aidev-tools-mcp.ts`: `delegate_task`·`delegate_result` 정의(`AIDEV_DELEGATE=1`일 때만, 긴 도구 목록에 추가). 입력 종료·cancelled 처리는 고치지 않음(I-8).
- OR-23 `aidev-tools-mcp.routes.ts`: 두 도구 → 서비스. `aidev-tools.routes.ts`: `role-assign`, `delegate-pauses` 조회·취소.
- OR-24 `sanitizeAidevOptions`: `delegation`·`strictModel`·`roles` 필드(없으면 지금과 동일). `getMcpServerConfig`: payload `delegation:true`인 턴만 `AIDEV_DELEGATE=1`. `dispatchRun`: `delegation:true`인 턴만 지휘자 맥락 기록(한 줄 분기). `server/index.ts`: settled 알림에 지휘자 맥락이 있을 때만 하위 턴 정리·지휘자 일시정지, SIGTERM에 정리.
- OR-25 `composeAgentInstructions`: 오케스트레이션 세션의 턴만 역할표·위임 규칙 추가.
- OR-26 Claude 런타임: `strictModel`이면 Fable→Opus 대체 대신 §7.4의 중단+`modelLimit`으로 끝냄. 계정 한도는 세 엔진 모두 지금의 `complete.usageLimit` 그대로 → OR-24의 settled 분기가 일시정지.
- OR-27 role-assign 턴(판정 모델과 같은 엔진 순서, 도구 없음, 짧은 시간 상한).

## 10. 앱 변경 (`src/`, frontend-module-standards 준수, 웹·모바일 공통 hook)
- OR-30 `buildAidevPayload`: `route.orchestration`이 있을 때만 `delegation:true`·`roles`·`strictModel`(없으면 payload 바이트 동일).
- OR-31 한도 처리(웹만): `handoffOnUsageLimit` 앞에서 오케스트레이션 세션이면 건너뜀.
- OR-32 일시정지 카드(취소 버튼) — 웹 ChatInterface·모바일 ChatScreen, 런타임 일시정지 목록을 읽음(§7.3-4).
- OR-33 세션 토글 UI: 새 채팅 입력창의 오케스트레이션 토글(`delegation_allowed`인 계정만, 기본 꺼짐). 새 채팅은 앱이 보관 → `/route {orchestration:true}` → id가 생기면 그 id로 옮겨 그 채팅 전송에 계속 실음(저장은 게이트웨이가 한 번만, §4.0). 진행 중 채팅은 읽기 전용 표시. 웹·모바일.
- 전용 UI(지휘자·하위 작업 트리)는 2단계. 1단계의 하위 작업 보고는 기존 MCP 도구 결과 카드로 보인다.

## 11. 데이터 변경 (모두 추가만, I-5)
| 위치 | 변경 |
|---|---|
| 게이트웨이 `runs` | `parent_run_id INTEGER` |
| 게이트웨이 `decision_log` | `orchestration TEXT` |
| 게이트웨이 새 표 | `session_orchestration(user_id, session_id, conductor, roles, created_at, updated_at, PK(user_id, session_id))` |
| 게이트웨이 `app_kv` | 행 `delegation` |
| 런타임 DB | 표 `delegate_pauses` |

## 12. 위험과 대응
| 위험 | 대응 |
|---|---|
| 지휘자를 멈춰도 하위 에이전트가 계속 파일 수정 | §6.5 감시 중단(정지·밀려남·턴 종료 모두) + 실제 서버 정지 시나리오 |
| 수정 충돌 | 폴더당 수정 잠금, 병렬은 읽기만 |
| 재위임 루프·사용량 폭주 | 하위 에이전트에 플랫폼 MCP 없음, run당 하위 run 12, 호출당 시간 상한 |
| 채팅 목록 오염 | 하위 대화 미저장(I-6) + 테스트 |
| 라우팅·학습 오염 | `subtask`·`resume` 모드, 하위 run 분기(I-4) |
| 권한 우회 | 지휘자 권한 모드에 따른 `edit` 거부(§6.3) |
| 일시정지 중 런타임 재시작 | `delegate_pauses`는 DB, 시작 시 타이머 복구 |
| 재개 턴이 사용자의 작업과 겹침 | 채팅이 한가할 때만 재개(끼어들지 않음) |
| 옛 앱이 열린 기기에서 오케스트레이션 세션을 자동 인계 | 기존 인계 동작(파괴적이지 않음 — 새 일반 세션으로 이어 감, 일시정지 기록은 남아 원래 채팅이 한가할 때 재개). 옛 앱은 토글이 없어 오케스트레이션 세션을 새로 만들 수 없다. 새 앱 배포와 함께 켜고, A단계에서 관찰 |
| Fable 몫 소진을 엔진 한도로 보고 | 하지 않는다(§7.4) — 다른 채팅의 Claude 라우팅 불변 |
| 토글 저장 경합(첫 run 끝 보고 ↔ 다음 전송) | 한 번만 쓰기 두 경로 + "표시 없는 최상위 run 없음" 확인(§4.0) |
| 토글을 켠 줄 모르고 시작 | 기본 꺼짐, 진행 중 채팅에 "오케스트레이션 세션" 표시 |
| 역할 해석 오판 | 2차 해석 + 게이트웨이 검증 + 모호하면 되묻기, 실패면 지정 없음 |
| 기존 기능 회귀 | I-1~I-10과 §13의 무영향 테스트, 기본 꺼짐 상태로 먼저 배포 |

## 13. 테스트·검증
### 13.1 무영향 테스트(이 작업의 관문)
- OR-40 스위치 off: `/route`·`/engines`·`GET /session-settings` 응답이 변경 전과 바이트 동일(새 필드 없음), 역할 해석 턴 0회, 토글 안 보임, `orchestration:true`를 보내도 무시.
- OR-41 스위치 on + 토글 off로 시작한 세션: 모델 이름이 있는 명령이어도 응답 동일, 역할 해석 턴 0회, `delegate_task` 없음.
- OR-41b 토글 고정: 표시 없는 run이 있는 채팅에 `orchestration:true`를 보내도 오케스트레이션 세션이 되지 않는다. 행을 지우는 경로가 없다. `session_settings`의 다른 설정을 지워도 오케스트레이션 행은 남는다.
- OR-42 payload에 `delegation` 없음: MCP `tools/list` 동일, 지시문 동일, MCP 환경 변수 동일.
- OR-43 MCP: 기존 MCP 테스트 그대로 통과(입력 종료·cancelled 동작 불변), `AIDEV_DELEGATE` 없으면 `tools/list` 동일(I-8).
- OR-44 일반 세션: 한도 → `switch_engine`·자동 인계, Fable → opus 대체, `complete` 모양이 지금과 같다. `dispatchRun`·settled 분기는 `delegation` 없는 턴에서 아무것도 기록하지 않는다.
- OR-45 마이그레이션: 운영 DB 사본에 적용 → 기존 질의 결과 동일.
- OR-46 기존 테스트 전체: 게이트웨이 `run-all.mjs`(38), 서버 `npm test`, `test:client`, typecheck, lint, `judge-eval`.

### 13.2 기능 테스트
- 게이트웨이(`delegation-test.mjs`): subtask 부수효과 없음, 부모 소유권, 하위 run 학습·검증 제외, 상한, 역할 해석 확정·검증·모호성(neon/opus 실제 목록), 사용자 지정 우선, 오케스트레이션 세션 한도 실패의 next 없음, 토글 한 번만 쓰기·경합, 알림 코드.
- 런타임(vitest/node:test): 엔진 실행부 대체 테스트, 이어 가기·만료, 잠금, 상한, 중단 전파, 미저장, 권한 거부, `delegate_pauses` 타이머·재개·만료·취소·재시작 복구, `strictModel`.
- 앱: 토글 노출 조건·수명·고정, payload 필드, 오케스트레이션 세션의 한도 분기, 일시정지 카드.

### 13.3 실제 서버 시나리오(jazzlife, 스위치 admin)
토글 off로 시작한 채팅이 지금과 같은지 먼저 확인 → 토글 on으로 새 채팅 시작 → Claude 지휘 → Gemini neon 읽기 위임 → 이어 가기 3회 → opus 수정 위임 → 중간 정지(고아 프로세스 0) → 한도 강제(시험용 차단 기록) → 일시정지·알림 → 5분 확인 → 재개 → 런타임 재시작 중 일시정지 유지 → 채팅 목록 오염 0 → 토글 off로 시작한 다른 채팅 동작 동일.

## 14. 진행 단계
| 단계 | 내용 | 끝 조건 |
|---|---|---|
| OR-01 실측(런타임 단계에서 서버로) | Claude SDK 스트리밍 입력+`persistSession:false` 여러 턴, agy ACP 같은 세션 재프롬프트, Codex 같은 thread 재실행, `snapshotLive`로 한도 해제 판별. MCP 호출 제한 시간은 `waitSec`(≤600, 기본 240)으로 피해 실측 대상에서 뺐다 | 안 되는 엔진은 이어 가기 제외(`expired`로 새로 보냄)로 문서 갱신 |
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
- [x] OR-00b 재검증(§17, 12-09)
- [x] OR-01 실측 — 필요 없어짐: 하위 대화 이어 가기를 상태 없는 요약 재전송으로 구현(§6.2), 해제 판별은 `snapshot()`(§7.5)
- [~] OR-10~18 게이트웨이(로컬: 기존 38개 + `delegation-test.mjs` 통과, 배포 전)
- [x] 배포 전 빈틈(12-09): Opus 등 모델 몫 거절도 지휘자·하위 작업 일시정지(§7.4), Gemini 지휘자 대기 150초(§5)
- [~] OR-20~27 런타임(로컬: 새 테스트 + 서버 전체 테스트 통과 — Codex 런타임 테스트 12개는 이 Mac의 node_modules에 Codex CLI 바이너리가 없어 원래 실패, 배포 전)
- [~] OR-30~33 앱(로컬: vitest 전체·빌드 통과, 배포 전)
- [~] OR-40~46 무영향 테스트(필드 없음 → payload·지시문·MCP 환경·`tools/list`·registry 끝 보고 동일을 테스트로 고정)
- [x] OR-05 배포(스위치 off) — 12-10 `ece53ff3` ship ok, 게이트웨이 새 표·칸 생성·`delegation` 없음(=off), 런타임 `delegate_pauses` 생성, verify-b는 10-14부터 계속 실패하던 Laya 벤치 1건(fused routing accuracy) 외 통과
- [~] OR-06 A단계 — 12-10 `app_kv delegation=admin`(관리자 = jazzlife 하나), jazzlife `/engines`에 `delegation_allowed:true` 확인, §13.3 시나리오 대기
- [x] §18 하위 세션·장시간 보강 — 12-10 `ab46c193` 배포, 기존 데이터 정리 완료(§18.5)
- [ ] OR-07 B단계 / OR-08 C단계

## 17. 재검증 결과 (2026-12-09, 구현 전)
"기존 서비스 운영에 영향을 주지 않는다는 전제를 다시 검증하고 로직의 오류를 다시 검토" — 현재 코드를 다시 읽고 찾은 오류와 고친 설계:
1. **토글 저장 경합**: 새 채팅의 첫 run은 `session_id` 없이 만들어지고 턴 끝 보고 때 세션 id가 붙는다. 앱의 PUT이 그 보고보다 늦으면 "run이 있으면 409" 규칙에 걸려 토글이 사라지고, 첫 run이 밀려나면(superseded) 끝 보고 자체가 없다 → PUT을 없애고 판정 기록 표시 + 한 번만 쓰기 두 경로(§4.0).
2. **`session_settings`에 칸 추가 금지**: 그 표의 정리 DELETE 네 곳(`store-aidev.ts:404, 421, 454, 487`)이 기존 네 칸만 보고 행을 지워, 사용자가 채팅의 강도 상한을 지우면 오케스트레이션 설정까지 사라진다 → 별도 표 `session_orchestration`(기존 SQL 무수정).
3. **Fable 몫을 한도로 보고하면 기존 서비스가 바뀐다**: run의 `usage_limit_resets_at`은 Claude 엔진 전체 차단이 되어 다른 일반 채팅의 라우팅이 Claude를 건너뛴다. exit 1로 끝내면 실패로 세어 `decideNext`·교훈 정리를 탄다 → 중단(exit 0, verify:false) + `modelLimit`(§7.4).
4. **새 next action 불필요**: `pause_limit`을 만들면 옛 앱·새 앱 escalation 코드를 건드린다 → 오케스트레이션 세션의 한도 실패는 `decideNext`를 건너뛰고(next 없음), 일시정지 카드는 런타임 목록에서(§7.3).
5. **MCP 중단 처리와 호출 제한 시간**: 동기 `delegate_task`는 엔진별 MCP 호출 제한 시간(agy 3분, 12-09 실측)에 걸리고, 중단을 위해 MCP 프로세스(기존 도구 공용)를 고쳐야 했다 → `waitSec` + `delegate_result`(기존 긴 도구와 같은 방식), 하위 턴 수명은 지휘자 run 감시로(§5, §6.5). MCP 프로세스 무수정(I-8).
6. **권한 모드 전달**: 세 엔진 런타임의 MCP 환경에 `AIDEV_PERMISSION_MODE`를 넣는 대신 `dispatchRun`(턴 옵션이 모이는 한 곳)에서 오케스트레이션 턴만 지휘자 맥락을 기록하고 `AIDEV_RUN_ID`로 찾는다(§6.3). 엔진 런타임 수정은 Claude의 `strictModel` 하나로 줄었다.
7. **지휘자 엔진 변경 인계(`switch_back`) 제외**: 인계는 새 세션을 만들어 토글 상속·일시정지 이전이 필요했다 → 1단계는 지휘자 엔진을 세션 동안 고정, 오케스트레이션 세션의 `/route`는 `switch_back`을 내지 않는다(§4.0). 같은 엔진 안의 모델 변경만.
8. **새 응답 필드는 참일 때만**: `orchestration:false`·`delegation_allowed:false`도 응답 바이트를 바꾼다 → 참일 때만 넣는다(I-2, OR-40).
9. 확인만 하고 설계 그대로인 것: 재개 턴의 끝 보고(`runDetachedChatTurn`도 `dispatchRun`을 거쳐 settled 보고가 됨), 모바일엔 한도 자동 인계가 없음(웹만 분기), 일반 세션의 모든 경로는 `delegation`/`orchestration` 필드가 없으면 새 분기에 들어가지 않음.

## 18. 실사용 점검과 2차 설계 (2026-12-10) — 장시간 작업 · 하위 세션
사용자 지시: "장시간 작업이 끝까지 완료를 할 수 있는 구조인지 검토 필요. 오케스트레이션 워커 에이전트의 작업이 사용자가 만들지 않은 새폴더를 만들어 프로젝트를 생성하고 새세션을 노출하고 있어. 메인 세션의 하위 세션으로 관리가 되어야하고 메인 세션과 메인 프로젝트가 삭제되거나 수정되면 하위 프로젝트나 세션들도 동시에 변경되어야 해."

### 18.1 실제 기록에서 확인한 사실 (jazzlife 오케스트레이션 채팅 2개, 12-09 16:23~23:50 UTC)
LEDgo 채팅(`1ac694ee`)은 지휘자 턴 하나(run 4175)가 7시간 돌며 하위 작업 13개(Claude opus 11 · Gemini neon 2)로 계획 단계 0~7을 끝냈다고 보고했다. 그 과정의 문제:

| # | 사실 | 근거 |
|---|---|---|
| L1 | `delegate_result{waitSec:600}`이 정확히 5분 만에 `MCP error -32000: fetch failed`(2회). MCP 프로세스의 `fetch`는 응답 헤더를 Node 기본값 300초까지만 기다린다. **기존 긴 도구도 같다**: `remote_exec`(waitSec ≤1800)·`remote_agent`(기본 900)·`remote_logs`·`platform_ship_status`(≤600)는 300초를 넘기면 실패 | 대화 원문 16:54:19→16:59:20, `aidev-tools-mcp.ts` `callApi` |
| L2 | 하위 작업 60분 상한이 커밋 직전의 작업을 끊었다(run 4187, 3606초, exit 130) | runs, 대화 원문 20:06 |
| L3 | 지휘자 run당 하위 run 12개 상한을 다 써서(22:49) 단계 7은 지휘자가 직접 했다 | `MAX_CHILD_RUNS` |
| L4 | 하위 대화 20분 미사용 만료 — 지휘자가 캡처를 20분 넘게 하는 사이 만료되어 처음부터 다시 설명 | 19:05 `expired` |
| L5 | Gemini 읽기 위임 2건이 11~15초 만에 "답 없음" 실패. 검토 문서를 쓰라는 일을 `mode:read`로 맡겨 agy의 쓰기가 거절되고 끝났다. 지휘자는 이어서 Bash로 `agy -p`를 직접 3번 실행했다(자기가 만든 `ledgo-renewal-assets/neon-review/s2·s3·full`) | runs 4177·4178, 대화 원문 16:53:51~ |
| L6 | 하위 에이전트가 대화 기록의 문자열로 미리보기 관리자 로그인을 11번 시도(지휘자 보고) | 마지막 보고 |
| L7 | 하위 에이전트엔 원격 도구가 없어 로그인 캡처는 모두 지휘자가 m4pro에서 직접 했다 | 설계(§5 플랫폼 MCP 없음) |
| L8 | 배포(ship)의 런타임 재시작은 진행 중인 턴을 최대 30분 기다린 뒤 끊는다 — 7시간 지휘자 턴은 배포 한 번에 끊기고 이어 갈 장치가 없다(한도 일시정지만 재개됨) | release drain |

새 폴더 · 프로젝트 · 세션 노출의 원인:
- **S1 Gemini 하위 작업 대화가 세션으로 등록됨(기존 버그)**: 보조 턴이 끝나면 `agy conversations clean -y <id>`가 대화 파일만 지우고 agy 색인(`conversation_summaries.db`) 행은 남긴다. 실행 중 표시(`sideTurnConversations`)가 풀리면 동기화가 그 행을 새 세션으로 등록한다 — 12-09에 7개(triple 5 · LEDgo 2, 생성 시각 = 하위 run 끝난 시각, 본문 파일 없음). 검증·교훈 정리·agent 설계·지식 확인의 Gemini 보조 턴도 같은 경로다.
- **S2 에이전트가 Bash로 실행한 엔진 CLI의 대화**: 진짜 대화라 동기화가 등록하고, 처음 보는 폴더라 프로젝트 행까지 만든다(`ledgo-renewal-assets/neon-review/full`, 12-08 일반 채팅의 `/tmp/renewal08/v3/neon`).

### 18.2 하위 세션 설계
원칙: **채팅(메인 세션) 안에서 생긴 대화는 모두 그 채팅의 하위 세션**이다. 사이드바·프로젝트 목록의 최상위에 나오지 않고 메인 세션 아래에서 펼쳐 보며, 메인 세션과 메인 프로젝트를 따라 삭제·보관·복원된다. 하위 대화 때문에 새 프로젝트가 생기지 않는다.

- **데이터(추가만)**: 런타임 `sessions.parent_session_id`. 하위 세션의 `project_path`는 메인 세션의 프로젝트로 고정 → 프로젝트 보관·삭제(대화 파일 삭제 포함)가 하위까지 그대로 적용되고 새 프로젝트 행이 없다. 동기화의 upsert는 하위 세션의 `project_path`·`parent_session_id`를 덮어쓰지 않고 프로젝트 행도 만들지 않는다(`createSession`이 지금은 먼저 `createProjectPath`를 부른다). 실제 작업 폴더는 대화 파일에 남는다(열람은 `jsonl_path`·agy 색인·Codex 파일로 하므로 영향 없음 — 엔진별 확인).
- **하위 세션이 되는 것**
  1. `delegate_task` 하위 작업 — 세 엔진 모두 대화를 저장하고(Claude `persistSession:true`, Gemini `clean` 안 함, Codex 그대로), 받은 대화 id로 하위 세션 행을 그 자리에서 만든다(결정적). 하위 대화 이어 가기도 저장된 대화로 한다(Claude `resume`, Codex `resumeThread`, Gemini `session/load`) → 20분 만료와 요약 재전송이 없어지고 지휘자 턴이 끝나거나 런타임이 재시작돼도 이어진다(L4).
  2. 에이전트가 Bash로 실행한 엔진 CLI(agy·codex·claude·opencode) — 채팅 턴의 엔진 프로세스 환경에 `AIDEV_PARENT_SESSION=<메인 세션 id>`와 기록용 실행 래퍼 경로를 넣는다. 래퍼는 (메인 세션·CLI·폴더·시각)을 런타임 기록에 남긴 뒤 진짜 CLI를 그대로 실행한다. 동기화가 새 대화를 등록할 때 (엔진·폴더·시각)이 맞는 기록이 있으면 그 메인 세션의 하위로 등록한다. 웹 터미널에서 사용자가 직접 실행한 CLI는 환경 변수가 없어 지금처럼 최상위다.
  3. 플랫폼 보조 턴(검증·교훈·설계·지식) — 세션이 되지 않는다. 보조 턴의 대화 id를 런타임 DB에 남겨 동기화가 영구히 건너뛴다(S1 수정, `clean` 실패·지연과 무관).
- **연쇄**: 메인 세션 삭제 → 하위 세션과 그 대화 파일 삭제. 보관·복원 → 함께. 프로젝트 보관·삭제·폴더 삭제 → 같은 `project_path`라 자동 포함. 프로젝트 이름 변경은 경로가 그대로라 하위에 영향 없음. 하위 세션 자체를 지우는 것은 그 하위만.
- **앱(웹·모바일 공통 hook)**: 세션 목록 API가 하위 세션을 최상위에서 빼고 메인 세션 항목에 하위 개수를 붙인다. 웹 사이드바는 메인 세션 행 아래 접힌 "하위 N" → 펼치면 하위 세션(역할·엔진·제목), 모바일은 채팅 화면의 하위 세션 목록. 하위 세션은 일반 세션처럼 열어 읽고 이어 보낼 수 있다.
- **지휘자 지시문 추가**: 다른 엔진 CLI를 Bash로 직접 실행하지 말고 `delegate_task`를 쓴다. 문서·파일을 쓰게 하는 일은 `mode:"edit"`. 작업 폴더 밖에 새 폴더를 만들지 않는다(필요하면 프로젝트 안에).
- **기존 데이터 정리(사용자 승인 후 1회)**: 12-09 Gemini 하위 작업이 남긴 본문 없는 세션 7개 삭제. `neon-review/full`(`93443f24`)과 `/tmp/renewal08/v3/neon`(`e2c7f5d3`)의 agy 대화를 만든 LEDgo 채팅의 하위로 옮기고 두 프로젝트 행 제거(폴더는 그대로). 12-06·12-07의 본문 없는 Gemini 세션 2개는 사용자의 채팅일 수 있어 건드리지 않는다.

### 18.3 장시간 작업 보강
- **L1**: MCP 프로세스의 긴 도구 호출을 응답 헤더 제한 없는 요청으로 바꾼다(기존 `LONG_TIMEOUT_MS` 45분은 그대로) — 기존 긴 도구의 300초 실패도 함께 고쳐진다. 고치기 전까지의 안전판으로 `delegate_*`의 대기 상한은 280초.
- **L2**: 하위 작업 고정 60분 상한 → 지휘자 턴이 살아 있는 동안은 진행이 있으면 계속, **30분 동안 진행 이벤트가 없을 때만** 중단, 절대 상한 4시간.
- **L3**: 지휘자 run당 하위 run 상한 12 → 60(루프 방지 목적은 유지).
- **L4**: 18.2-1(저장된 대화로 이어 가기)로 해결.
- **L5**: 읽기 모드에서 도구가 거절된 채 답 없이 끝나면 "읽기 모드라 쓰기가 거절됨 — 쓰기가 필요하면 `mode:"edit"`"로 알린다 + 지시문(18.2).
- **L6**: 하위 에이전트 규칙에 "비밀번호·토큰을 추측하거나 대화·파일에서 찾은 값으로 로그인하지 않는다 — 인증이 필요하면 보고"를 넣는다.
- **L7**: 범위 밖(2단계) — 하위 에이전트에 `remote_*`만 여는 MCP 검토.
- **L8**: 오케스트레이션 지휘자 턴이 배포·재시작으로 끊기면 재시작 후 그 채팅을 `[재개] 서버 재시작으로 중단됨` 메시지로 이어 간다 — 진행 중인 지휘자 턴을 `delegate_pauses`에 `kind:'interrupted'`로 기록해 두고, 정상 종료 시 지운다. 재개 경로는 §7.5와 같다(한가할 때만, 끼어들지 않음).

### 18.4 무영향 원칙 적용
- 일반 채팅: 하위 세션 칸은 비어 있으면 지금과 같다(목록·삭제·보관 동작 동일). 18.2-2의 환경 변수·래퍼는 모든 채팅 턴에 들어가지만 래퍼는 기록 후 진짜 CLI를 그대로 실행하고, 기록이 없으면 동기화도 지금과 같다. 18.2-3과 L1은 기존 버그 수정이다.
- 테스트: 동기화(하위 등록·project_path 보존·보조 턴 건너뜀), 연쇄 삭제·보관, 세션 목록 API(하위 제외·개수), 래퍼 기록 매칭, MCP 긴 호출 300초 초과, 하위 작업 진행 기반 중단, 앱 사이드바 펼침.

### 18.5 구현 (2026-12-10, `ab46c193`)
설계와 달라진 점·구현 세부:
- **하위 세션 칸**: `sessions.parent_session_id` + 색인. 하위 세션은 메인 세션의 `project_path`를 쓰고 프로젝트 행이 없다. 동기화 upsert(`createSession`)는 하위 세션의 프로젝트·부모·이름을 덮어쓰지 않고, 디스크에서 발견된 행(`session_id = provider_session_id`)만 하위가 될 수 있다(앱이 만든 채팅은 하위로 끌려가지 않음). 목록은 "부모가 같은 목록에 있을 때만" 숨긴다 — 부모가 없거나 하위만 따로 복원된 경우엔 최상위로 보여 길을 잃지 않는다.
- **연쇄**: 보관·복원은 부모와 함께(`setChildSessionsArchived`), 영구 삭제는 하위부터 같은 삭제 경로로(대화 파일·agy `clean` 포함). 프로젝트 쪽은 같은 `project_path`라 자동.
- **하위 작업 = 하위 세션**: Claude는 미리 만든 `sessionId`로 저장(`persistSession`)·`resume`, Codex는 `thread.started`에서 등록·`resumeThread`(`threadSource:'subagent'`를 빼 동기화가 jsonl을 채움), Gemini는 `session/new`·`session/resume`. `delegate_task{sessionId}`로 이어 가며 20분 만료·요약 재전송·메모리 기록은 없어졌다(턴·재시작과 무관하게 이어짐). 결과·일시정지 보고에 `sessionId`가 실린다. Fable→Opus 재시도도 같은 대화를 잇는다.
- **CLI 추적(18.2-2)**: `os.tmpdir()/aidev-cli-shims/{agy,codex,claude,opencode}` 래퍼가 `시각·메인세션·CLI·$PWD`를 `aidev-cli-launches.log`에 남기고 진짜 CLI를 `exec`. 엔진 자신(부모 PID = 런타임)은 기록하지 않는다 — Node `spawn`이 `env.PATH`로 명령을 찾아 런타임이 띄우는 엔진도 래퍼를 지나기 때문. 매칭: 같은 엔진·같은 폴더·실행 −5초~+10분, 가장 최근 실행. 기록은 256KB 넘으면 잘라낸다.
- **S1**: 보조 턴 대화 id를 `hidden_provider_sessions`에 남겨 동기화가 영구히 건너뛴다.
- **L2** 감시: 엔진 이벤트 30분 없음 → 중단, 4시간 절대 상한(지휘자 턴 수명과 무관). **L3** 60. **L5** 읽기 모드에서 쓰기·명령 도구가 거절된 채 답 없이 끝나면 거절 횟수와 `mode:"edit"` 안내로 실패. **L6** 하위 규칙 추가.
- **L8**: 지휘자 턴 시작 때 `delegate_pauses{kind:'interrupted'}` 기록, 정상 종료 시 삭제(그 채팅이 계속 처리 중이거나 서비스가 닫히는 중이면 남김). 재시작한 프로세스가 시작 시각 이전의 행을 60초 뒤 첫 확인에서 `[재개] 서버 재시작으로 중단됨 …`으로 이어 간다(한가할 때만, 2일 지나면 버림, 목록엔 안 보임).
- **L1**: MCP의 긴 도구(`LONG_TOOLS`)는 `node:http(s)` 요청으로 — 응답 헤더 300초 제한 없음. 로컬 재현: `fetch`는 302초에 `UND_ERR_HEADERS_TIMEOUT`, 새 경로는 310초 응답 성공.
- **앱**: 세션 목록 항목에 `childCount`, `GET /api/providers/sessions/:id/children`. 웹 사이드바(프로젝트·최근 대화)와 모바일 목록에 접힌 "하위 N" → 펼치면 하위 세션, 눌러 열기.
- 로컬 검증: 서버 테스트 전체(원래 실패하던 Codex 런타임 14개 외 통과), vitest 128파일 756개, tsc(서버·앱), 앱 빌드, 게이트웨이 빌드 + `delegation-test.mjs` 전부 PASS.
- **배포(12-10)**: ship ok(`ab46c193`), jazzlife 런타임 04:13 UTC 재시작 — `parent_session_id`·`idx_sessions_parent`·`hidden_provider_sessions` 생성 확인. 래퍼 폴더는 재시작 후 첫 채팅 턴에 만들어진다. verify는 10-14부터 실패하던 Laya 벤치 1건 외 통과.
- **기존 데이터 정리(12-10, 승인됨)**: 본문 없는 Gemini 세션 7개 삭제 + `hidden_provider_sessions` 등록. `93443f24`(neon-review/full) → LEDgo 채팅 `1ac694ee`의 하위, `e2c7f5d3`(`/tmp/renewal08/v3/neon`) → 그 agy를 실행한 LEDgo 채팅 `e7c655e7`의 하위(둘 다 LEDgo 프로젝트로). 프로젝트 행 2개 제거(폴더는 그대로). 정리 후 동기화가 돈 뒤에도 7개·프로젝트 행이 돌아오지 않고, LEDgo 목록에 하위가 최상위로 나오지 않음을 확인. 12-06·12-07 세션은 그대로.
- **배포 후 화면 확인에서 찾은 빈틈(12-10, `ebeec532`)**: 세션 감시기의 `session_upserted`가 하위 세션을 최상위 행으로 끼워 넣었다(LEDgo 채팅 사이에 Gemini 하위 작업이 주의 표시와 함께 보이고 개수 9). 이벤트에 `parent{sessionId, childCount}`를 싣고 앱은 부모의 "하위 N"만 갱신하게 고침(일반 세션의 페이로드는 그대로). 배포 후 브라우저에서 LEDgo 8개 + "하위 1" 두 개, 펼치면 하위 행이 보이는 것을 확인.
- **하위 UI 변경(12-10 사용자 지시, `8cd7328b`)**: "하위 N" 토글 줄을 없애고, 하위가 있는 채팅 행 안에 `↳N` 표시(프로젝트 목록은 시간 옆, 대화 목록은 시간 뒤). 선택된 채팅 행을 더블클릭하면 그 아래에 펼치고 다시 더블클릭하면 접는다(펼칠 때만 읽음). 배포 후 브라우저에서 펼침·접힘 확인.
- **워커에게는 필요한 맥락만(12-12 사용자 지시)**: StepTicker 지휘자가 모든 단계를 한 워커 하위 대화에 `sessionId`로 이어 맡겨, 워커가 단계마다 앞선 단계 전체를 다시 읽었다(맥락 약 100만 토큰, 입력 약 4.4억 토큰). `delegate_task`에서 `sessionId`를 없애 **매 호출이 새 하위 대화**다 — 워커가 받는 것은 역할 지침과 지휘자의 task뿐. 지휘자 지침: task에는 그 역할에 필요한 것(목표·경로·제약·완료 기준·보고할 것)만, 대화 경과·다른 역할의 보고 원문·로그·추론은 넣지 않는다; 앞선 결과의 수정도 고칠 내용과 대상을 task에 적는다. 워커 보고는 로그 원문·전체 diff 없이 간결하게. 한도·재시작 재개 메시지도 "남은 일만 담아 새로 맡긴다"로 바꿨다. 위 §5의 `sessionId?` 입력과 §18의 이어 가기는 이것으로 대체된다(하위 세션 저장·목록은 그대로).
- **지휘를 요청한 새 채팅은 토글 없이도 오케스트레이션(12-12 사용자 지시)**: Lakmon은 토글 없이 "opus의 지휘하에 gemini가 …"로 시작해 일반 채팅이 됐고, Claude가 Bash로 `agy`를 직접 띄우며 모델을 스스로 골랐다(역할표·`delegate_task` 없음). 새 채팅(`sessionId` 없음)의 첫 명령이 지휘를 말하고(`지휘`·`오케스트레이션`·`orchestrat`) 모델·엔진 이름을 하나 이상 담으면(`asksConducting`) 토글을 켠 것과 같이 처리한다 — 역할 해석·판정 기록·첫 턴의 채팅 연결로 오케스트레이션 채팅이 된다. 이미 일반 run이 있는 채팅은 그대로 일반 채팅이다(§4.0 한 번만 쓰기 유지).

### 18.6 프로그램이 스스로 돌린 AI 실행 (2026-12-28)
Software Learning의 온라인 실습 실행기(채팅과 무관한 상주 프로세스)가 실행마다 새 폴더 `runs/<id>/app`에서 `claude -p`·`codex exec`를 돌려 `app` 프로젝트가 계속 늘었다. 사용자 결정: 등록 규칙을 정하고, 원본을 지우면 함께 지워 미아를 남기지 않는다.
- **규칙(위에서부터)**: ① 등록된 프로젝트의 폴더에서 돌면 그 프로젝트의 채팅(그대로). ② 채팅의 에이전트가 돌렸으면 그 채팅의 하위 세션(§18.2-2 그대로). ③ 그 밖에 프로그램이 돌린 실행은 프로젝트도 채팅도 만들지 않고 `unattended_runs`에 **주인 프로젝트**와 함께 기록한다. ④ 사용자가 터미널에서 직접 연 대화는 그대로 목록에 나온다.
- **프로그램의 실행인지**: Claude `entrypoint` `sdk-cli`·`sdk-py`, Codex `originator` `codex_exec`. `sdk-ts`는 이 서버의 채팅도 쓰므로, 다른 프로그램이 그 폴더에서 돌리고 있는 것이 보일 때만(`/proc`). Gemini·OpenCode는 구분할 표지를 확인하지 않아 전과 같다.
- **주인**: 실행 폴더를 감싸는 가장 가까운 프로젝트, 없으면 실행 중인 엔진의 부모 프로세스들이 도는 폴더·실행 파일이 속한 프로젝트. 홈 전체가 프로젝트인 경우는 주인으로 치지 않는다. 모르면 비워 두고 다음 동기화 때 다시 찾는다.
- **함께 지움**: 주인 프로젝트를 영구 삭제하면, 또는 실행 폴더가 없어지면(더 이어 갈 수 없음) 대화 파일과 기록을 지운다. 프로젝트 밖의 실행 폴더 자체는 그 프로그램의 것이라 건드리지 않는다.
