# Gemini 엔진(Antigravity CLI) — 작업 계획·체크리스트 (2026-12-06)

> 항목 ID(GM-…)로 추적한다. 완료하면 `[x]`, 로컬 확인만 됐으면 `[~]`. **서버에서 확인된 것만 [x]**(원칙 9).
> 여기 없는 일을 하게 되면 먼저 이 문서를 고친다.

## 0. 사용자 결정 (2026-12-06)
> "opencode를 사용하지 않고 google gemini를 사용하려고 해." / "클로드나 코덱스처럼 구독형 에이전트를 사용해야해. opencode는 더이상 사용하지 않을거야. 기능은 남겨두되 ui에서 제거하고 gemini를 그 자리에 넣어. 클로드나 코덱스와 같은 수준의 구현이 되어야하고 완벽하게 동작하는게 목표야."

- **Gemini = Google 구독(Free·Pro·Ultra)으로 도는 Antigravity CLI(`agy`)**. 공급자 id는 `gemini`, 화면 이름은 "Gemini".
- **OpenCode는 코드·데이터를 그대로 둔다**. 화면(공급자 선택·온보딩·설정·로그인·라우팅 설정·모바일)에서만 뺀다. 옛 OpenCode 채팅은 열린다(Cursor 숨김과 같은 방식).
- Gemini는 Claude·Codex와 같은 수준: 채팅(스트리밍·사고·도구·승인·중단·이어가기·이미지), 모델·강도, 전문 agent 지시문·교훈·지식, aidev-tools MCP, 라우팅 엔진(작업·검증·부가 턴), 사용량 한도 감지·인계, 대화 목록 동기화, 로그인·로그아웃.

## 1. 왜 Gemini CLI가 아니라 Antigravity CLI인가 (실측)
- Gemini CLI 0.72.0(`@google/gemini-cli`)의 Google 로그인(`oauth-personal`)은 2026-12-06 실측에서 세션 생성이 거절됐다: `This client is no longer supported for Gemini Code Assist for individuals. … migrate to the Antigravity suite of products`. API 키로만 남은 경로라 "구독형"이 아니다.
- Antigravity CLI(`agy`)는 Google 계정 구독(Free·Pro·Ultra)으로 돈다(문서 `antigravity.google/docs/install` §Antigravity CLI). Google 자신의 클라이언트라 PROVIDER-ENGINE-PLAN §9 Q8이 금지한 "타사 플러그인의 Antigravity OAuth"와 다르다.

## 2. 실측 사실 (agy 1.5.25, macOS arm64, 2026-12-06)
- 설치: 버전 고정 URL + sha512(`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json`이 최신을 알려 줌). 1.5.25 linux-x64: `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-x64/cli_linux_x64.tar.gz`, 압축 안 파일 이름은 `antigravity`.
- **`agy acp`(Agent Client Protocol, JSON-RPC over stdio)** 가 앱 연동 경로다.
  - `initialize` → `agentCapabilities.sessionCapabilities`에 `resume·load·list·close·fork`, `_meta.antigravity.systemPrompt.append: true`.
  - `session/new {cwd, mcpServers, _meta:{antigravity:{systemPrompt:{append}}}}` → `models`, `modes`(default·accept-edits·auto·plan), `configOptions`(`model` = 기본 모델, `thought_level` = low·medium·high·xhigh, `mode`), `_meta.antigravity.tier`(요금제 이름). systemPrompt.append 적용 확인(답 끝에 지정 단어).
  - `session/set_config_option {configId:'thought_level'|'model'|'mode', value}`, `session/set_mode {modeId}`.
  - `session/prompt` → 알림 `session/update`: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`/`tool_call_update`(**`name`·`rawInput`·`rawOutput`·`status`·`kind`·`locations`·`content`(diff)**), `usage_update {used,size}`, `session_info_update {title}`, `current_mode_update`, `config_option_update`. 응답 `{stopReason, usage:{inputTokens,outputTokens,cachedReadTokens,thoughtTokens,totalTokens}}`.
  - 승인: 에이전트 → 클라이언트 요청 `session/request_permission {toolCall, options:[{optionId:'allow',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}]}`, 답 `{outcome:{outcome:'selected', optionId}}`. accept-edits에서는 편집이 자동 승인(`_meta.antigravity.autoReview.decision='approved'`), 명령은 묻는다.
  - 도구 이름(ACP): `run_command {CommandLine, toolSummary}`, `read_file {Path}`, `write_file {Path, Content, Overwrite}`, `edit_file {Path, Target, Replacement}`, `update_steps {steps:[{status,title}]}` 등(headless `init.tools` 목록 참고: `grep_search`, `find_by_name`, `list_dir`, `search_web`, `read_url_content`, `browser_subagent`, `invoke_subagent` …).
  - `session/load {sessionId, cwd, mcpServers}`가 기록을 같은 `session/update`로 다시 보낸다(사용자 입력은 `user_message_chunk`, 시각 없음, 약 2.3초). `session/resume`은 다시 보내지 않고 복원.
  - `session/list` → `{sessionId, cwd, title, updatedAt}`(다른 앱의 대화는 숨김).
- 대화 저장: `~/.gemini/antigravity-cli/conversation_summaries.db`(SQLite: conversation_id, title, preview, step_count, last_modified_time, workspace_uris JSON, app_data_dir, parent_conversation_id …), 대화 본문은 `conversations/<id>.db`(protobuf blob — 직접 읽지 않는다).
- 사용량: `agy usage --json`(로그인 판정도 이것으로 — 로그인 안 됐으면 실패) → `command.data.groups[].buckets[] {id, window:'weekly'|…, remaining_fraction, reset_time}`. 한도 초과 문구 예: "5-hour usage limit reached".
- 로그인(실측 2026-12-07): 대화형 `agy`가 "Select login method"를 띄우고(1번 Google OAuth), `SSH_CONNECTION`/`SSH_TTY`가 있으면 루프백 대신 **코드 붙여 넣기 흐름**(redirect `https://antigravity.google/oauth-callback`, 그 페이지가 코드를 보여 줌). 주소는 상자 안에 줄바꿈돼 그려지므로 `AGY_CLI_FORCE_OSC8=1`로 OSC 8 링크에서 전체를 읽는다(조각 경계에서 잘리지 않게 종결자까지). 틀린 코드는 `Got an error: …`(약 2초).
- 자격 저장: Linux 컨테이너엔 keyring이 없어 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`로 HOME 아래 파일에 저장(런타임 HOME은 계정별 named volume `aidev_<name>-home`이라 컨테이너를 다시 만들어도 남는다).
- 이어가기: ACP `session/new`의 sessionId = `agy conversations list`의 대화 ID라 웹 셸은 `agy --conversation <id>`로 같은 대화를 연다.
- 바이너리: linux-x64는 동적 링크 ELF, 요구 glibc ≤ 2.26(bookworm 2.36에서 동작).
- Gemini CLI 쪽 사실(참고): 0.72.0의 ACP는 도구 이름·인자를 보내지 않는다(제목·kind만).

## 3. 설계
### 3.1 런타임 provider `server/modules/providers/list/gemini/`
- `gemini-acp.client.ts`: `agy acp` 하나를 띄워 JSON-RPC로 말하는 클라이언트(요청·알림·에이전트 요청 응답, 종료 처리).
- `gemini-runtime.provider.ts`: **턴마다 프로세스 1개**(Codex·OpenCode와 같음; 턴마다 aidev-tools MCP env·전문 agent 지시문이 달라 세션 설정을 새로 해야 함). 새 대화는 `session/new`, 이어가기는 `session/resume`. 모델·강도·모드는 `session/set_config_option`. 승인은 Claude와 같은 permission gateway(`permission_request`/`resolved`/`cancelled`, 55초). bypass는 `--dangerously-skip-permissions`. aidev-tools MCP 도구는 서버가 막으므로 자동 승인. 중단은 `session/cancel` 후 종료(10초 뒤 SIGKILL).
- `gemini-transcript.ts`: ACP `session/update`를 앱 메시지로 접는 공용 로직(실시간·기록이 같은 코드). 도구 이름은 앱의 기존 렌더러 이름으로 바꾼다(`run_command→Bash`, `read_file→Read`, `write_file→Write`, `edit_file→Edit`, `update_steps→TodoWrite`, `grep_search→Grep`, `find_by_name→Glob`, `search_web→WebSearch`, `read_url_content→WebFetch`, MCP → `mcp__<server>__<tool>`). 도구 행은 한 번, 결과는 `tool_result`로 붙인다.
- `gemini-sessions.provider.ts`: `fetchHistory`는 별도 `agy acp`로 `session/load`해 다시 보내진 기록을 접는다(대화 갱신 시각으로 캐시).
- `gemini-session-synchronizer.provider.ts`: `conversation_summaries.db`에서 `app_data_dir='antigravity-cli'`·하위 대화 제외 행을 세션으로.
- `gemini-auth.provider.ts`: 설치(`agy --version`)·로그인 판정(`agy usage --json`, 캐시)·로그아웃.
- `gemini-login.provider.ts`: 앱 안 로그인(터미널 없이, 모바일도). node-pty로 위 코드 붙여 넣기 흐름을 몰고 주소를 UI에 넘긴 뒤 붙여 넣은 코드를 입력, `agy usage`가 로그인으로 답하면 성공. 라우트 `POST /api/providers/gemini/login/{start,code,cancel}`.
- `gemini-models.provider.ts`: 계정이 쓸 수 있는 모델(`agy models`의 `<기본>-<강도>`를 기본 모델 + 강도로 묶음), 캐시.
- `gemini-mcp.provider.ts`(`agy mcp` 설정 파일), `gemini-skills.provider.ts`(Antigravity skills 위치).
- 사용량 한도: 실패 문구로 감지 + `/usage`로 서랍 표시.

### 3.2 게이트웨이
- `Engine`/`ENGINES`에 `gemini`. 고정 카탈로그 없음(OpenCode처럼 계정 모델 목록을 런타임에서) — 등급표 열 없음, 정책 분할.
- 계정 허용: 새 계정 기본값 `claude,codex,gemini`. 기존 계정은 1회 이전(app_kv `engines.gemini-on`)으로 `opencode`를 빼고 `gemini`를 넣는다(`default_engine='opencode'`는 비움). 화면에서 사라진 OpenCode로 작업이 가지 않게 하기 위함 — 관리자는 `manage-users engines`로 다시 켤 수 있다. 로그인 안 하면 Q12대로 건너뜀.
- 판정(judge)은 Claude·Codex만(등급표가 있는 엔진). Gemini는 작업·검증·부가 턴 엔진.

### 3.3 프런트·모바일
- `LLMProvider`·`AIDEV_ENGINES`에 `gemini`, 로고, 공급자 선택·온보딩·설정·로그인(앱 안 패널·모바일 시트: 주소 열기 → 코드 붙여 넣기)·라우팅 설정·사용량 서랍. 권한 규칙은 Claude와 같은 모양(도구가 Claude 이름으로 바뀌므로)으로 `geminiPermissions`에 따로 저장. OpenCode는 목록에서 뺀다(`isAidevEngine`이 거짓 → 옛 OpenCode 채팅은 라우팅 없이 그대로 보냄).

### 3.4 런타임 이미지
- Dockerfile에 `AGY_URL`·`AGY_SHA512` 빌드 인자로 `/usr/local/bin/agy` 설치, `ENV AGY_CLI_DISABLE_AUTO_UPDATE=1 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`(웹 셸의 agy도 같은 저장소). `.env.example`·`runtime-image.sh`·`verify-b.sh`. **서버의 Dockerfile·runtime-image.sh·.env는 ship이 안 바꾸는 사본**이라 재빌드 전에 맞춘다.

## 4. 체크리스트
- [~] GM-01 로그인 흐름·자격 저장(로컬: 주소 3회 704자·state·7 scope, 틀린 코드 거절 2.3초. 서버 2026-12-07: 새 이미지의 uid 1001 컨테이너에서 메뉴 → 704자 주소, redirect `antigravity.google/oauth-callback`). 실제 성공 로그인은 사용자가 1회
- [~] GM-02 런타임 provider(§3.1) + 테스트
- [~] GM-03 서버 공용 타입·라우트·감시·토큰·한도·셸 로그인에 `gemini`
- [~] GM-04 aidev-tools: 엔진 화이트리스트, 부가 턴(설계·지식·판정·교훈·검증), 하위 작업, remote_agent
- [~] GM-05 게이트웨이 엔진 + 테스트
- [~] GM-06 프런트·모바일(OpenCode 숨김, Gemini 추가) + 테스트
- [x] GM-07 런타임 이미지·verify-b·.env.example
- [ ] GM-08 로컬 e2e(실제 agy + 실제 계정): 새 대화, 이어가기, 승인, 중단, 기록, 모델·강도, MCP
- [~] GM-09 배포·서버 확인: 릴리스 `4cc6fdaf` 배포, 계정 엔진 `claude,codex,gemini` 이전 확인, 이미지 `tools-20261207-agy`(agy 1.5.25) 빌드, 런타임 8개 모두 새 이미지로 재생성(12-07 6개, 12-08 대화가 끝난 2개; 모두 healthy·agy 1.5.25, verify-b: Gemini CLI 설치됨 PASS)
