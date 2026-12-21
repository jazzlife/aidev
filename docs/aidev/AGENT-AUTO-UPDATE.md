# Agent CLI 자동 업데이트 · 최신 모델 즉시 사용 (2026-12-13)

> 항목 ID(AU-…)로 추적한다. 완료하면 `[x]`, 로컬 확인만 됐으면 `[~]`. **서버에서 확인된 것만 [x]**.
> 여기 없는 일을 하게 되면 먼저 이 문서를 고친다.

## 0. 사용자 결정 (2026-12-13)
> "codex astra 6.3을 써야하는데 …" / "agent가 지속적인 업데이트가 가능해야해 계속해서 새로운 모델들이 나오고 있는데 나올 때 마다 즉각 사용해야하거든"

- Claude Code·Codex·Antigravity(agy) CLI는 **서버가 스스로 최신 릴리스로 유지한다**. 이미지 재빌드도, 런타임 재시작도 필요 없다.
- 플랫폼은 Codex를 **계열 이름**(luna·terra·sol·astra)으로 다룬다. 각 계열은 실행 직전에 CLI가 나열하는 그 계열의 최신 모델로 바뀐다. Claude의 `best`(→ `fable` → 최신 Fable)와 같은 방식이다.

- (추가 결정) Codex 0.177은 Landlock 단독 샌드박스를 없앴다("filesystem-restricted execution requires bubblewrap"). 서버 호스트는 비특권 user namespace를 막아(apparmor_restrict_unprivileged_userns=1) bwrap이 못 뜬다. → 그런 곳에서는 **런타임 컨테이너가 격리**다(10-13 채팅 결정을 모든 Codex 턴으로 확장). smoke가 `codex/<version>/sandbox`에 `bwrap|landlock|none`을 적고, `none`이면 앱이 read-only 보조 턴까지 danger-full-access로 돌린다(`server/shared/utils.ts` codexSandboxMode). user namespace가 막히지 않은 곳에서 샌드박스가 실패하면 여전히 그 릴리스를 거부한다.
- (추가 결정) **모든 엔진은 버전별로 고른다.** 별칭·계열은 오늘 도는 버전을 이름에 보이고(`Opus (latest: Opus 5.5)`, `Astra (latest: GPT-6.3-Astra)`), 구체 버전(`claude-opus-5-5`, `claude-opus-4-8`, `gpt-6-astra` …)은 따로 고를 수 있다. Claude는 설치된 CLI의 `supportedModels()`(프롬프트 없이, persistSession false)로 읽고, 한 번 본 버전은 `~/.cloudcli/claude-model-versions.json`에 남아 다음 릴리스 뒤에도 고를 수 있다. 모든 옵션에 `version`이 붙어 라우터 바·채팅 라벨·하한/사다리 설정·등급표·검증 카드가 구체 모델을 보인다.
- (추가 결정) **가중치는 최신 버전의 것.** 라우팅(사다리·등급표·하한)은 별칭·계열 = 최신 버전으로 돈다. 사용자가 고른 구체 버전은 그 별칭 등급으로 친다(게이트웨이 claudeAlias·codexFamily). 런타임이 턴의 `complete`에 실제로 돈 모델을 실어 보내고(runs.model_version), 등급 정책은 한 칸을 그 칸의 **가장 새 버전** 실행만으로 판정한다(tier-policy.ts).

- (추가 결정) **설정은 버전 없이 최신.** Claude(별칭)·Codex(계열)처럼 Gemini도 계열로 저장한다: `gemini-4-hydrogen` → `gemini-hydrogen`, agy의 `claude-opus-5-5` → `claude-opus`(게이트웨이 geminiFamily, 런타임 gemini-models.provider). 런타임 메뉴는 계열을 먼저(`Gemini Hydrogen (latest: Gemini 4 Hydrogen)`) 내고, 실행 직전 계열이 가장 새 버전으로 바뀐다(resolveGeminiModel). 저장된 Gemini 하한·사다리·상한·채팅 하한·측정 등급·점수·에이전트 고정은 1회 이전(app_kv `gemini.family-names`). 설정 화면은 따라가는 이름에 `· 최신`을 붙인다(`Gemini 4 Hydrogen · 최신`). 구체 버전 고정은 채팅 입력창 선택과 오케스트레이션의 정확한 이름(`gemini-4-hydrogen`)에서만.

- (2026-12-22) **CLI 업데이트로 모델이 추가·삭제되면 모델 목록에도 바로 반영한다.** Opus 5.6이 돌고 있는데 메뉴에 5.6이 안 보인 건에서 나온 결정과 수정:
  - Claude 버전 이름은 모델 ID(`claude-opus-5-6` → `Opus 5.6`)에서 만든다. CLI의 `displayName`은 같은 릴리스에서도 `Opus 5.6`일 때와 `Opus`일 때가 있다(축약 목록 5개 / 전체 목록 15개, 실측 2.1.354).
  - 전체 목록이 오면 그 목록이 기준이라 거기서 빠진 버전은 메뉴와 `claude-model-versions.json`에서 지운다. 별칭만 온 축약 목록으로는 삭제를 알 수 없으므로 기억해 둔 버전을 유지한다.
  - Claude 메뉴 캐시 키는 PATH의 `claude`가 가리키는 실제 버전 파일이다. 전에는 명령 이름 그대로라 CLI가 바뀌어도 최대 10분 옛 목록을 냈다.
  - 열어 둔 화면도 10분마다(보이는 동안, 또는 다시 볼 때) 목록을 다시 읽는다(`src/shared/hooks/useModelMenuRefresh.ts`).

- (2026-12-22, 추가 결정) **검증과 보조 작업도 설치된 최신 CLI로 돈다.** aidev-tools의 Claude 보조 턴 7종(run-verifier, specialist-judge, delegate-task, agent-designer, knowledge-check, lesson-curator, role-assign)은 CLI 경로를 주지 않아 SDK에 들어 있는 2.1.165로 돌고 있었다. 실측: `opus`→Opus 4.8, `sonnet`→Sonnet 4.6, `fable`(D4 `best`)은 오류. 이제 `claudeCliOptions()`(server/shared/claude-cli-path.ts)로 채팅과 같은 `claude`를 쓴다. 새 보조 턴도 이것을 펼쳐 넣어야 하며, `claude-side-turn-cli.test.ts`가 빠진 곳을 잡는다. 설정의 모델 상한은 계속 최신을 따라간다(버전 고정 없음, 같은 날 재확인).

## 1. 왜 (실측 2026-12-13)
- `gpt-6.3-astra`는 `minimal_client_version 0.177.0`이다. 앱에 고정된 `@openai/codex` 0.153.4의 `model/list`에는 나오지 않는다(0.153: gpt-6-astra·gpt-5.6-*; 0.177.4: gpt-6.3-astra·gpt-6.2-sol/astra·gpt-6.1-terra/sol·gpt-6-luna/sol/astra …).
- 사다리는 `gpt-5.6-luna/terra/sol`, `gpt-6-astra`로 코드에 박혀 있었다. 그래서 D0~D3는 legacy 5.6 세대로 돌았다.
- Claude Code 2.1.322는 이미 최신 모델을 다 알았다(Fable 5.2·Opus 5.5·Sonnet 5.5·Haiku 5.5, 2.1.346과 같은 목록). agy 모델 목록은 계정 서버에서 온다.

## 2. 구조
- **설치 위치**: 릴리스 볼륨 `aidev_app`의 `/srv/app/agents`. 모든 런타임에 `/srv/app`(읽기 전용)으로 이미 붙어 있고, `release.sh prune`은 `releases/`·`deps/`만 지운다.
  - `<engine>/<version>/cli`(진입점), `<engine>/current`·`previous`(심링크), `<engine>/pinned`·`skip`, `bin/{claude,codex,agy}`, `state.json`
  - 버전은 current와 previous 둘만 남긴다(Claude는 버전당 약 320MB).
- **업데이트**: `deploy/aidev/runtime/agents-update.sh`(릴리스의 `runtime/`). runtime-manager가 부팅 1분 뒤와 `AIDEV_AGENTS_UPDATE_MS`(기본 30분, 0이면 끔)마다 `aidev-agents-<id>` 컨테이너로 돌린다. 이미지는 런타임 이미지, 사용자는 1001, `aidev_app`은 쓰기 가능.
  - 최신 버전 확인: `npm view`(claude-code, codex), agy는 `manifests/linux_amd64.json`(sha512 확인)
  - smoke 검사: `--version`이 그 버전을 말해야 한다. Codex는 여기에 더해 다음 둘을 통과해야 한다.
    - `codex sandbox`로 실제 명령 1개. 사용자 네임스페이스가 막힌 호스트면 런타임과 같이 legacy Landlock을 켠다.
    - `app-server` initialize + `model/list`
  - 통과해야만 `current`를 원자적으로 바꾼다. 실패하면 그대로 두고 `state.json`의 error에 남긴다.
- **런타임이 쓰는 법**
  - `runtime/entrypoint.mjs`가 PATH 앞에 `/srv/app/agents/bin`을 둔다. Claude(`claude`), agy, 웹 셸이 여기서 최신을 집는다.
  - Codex SDK와 app-server는 바이너리를 직접 찾으므로 `codexCliPath()`/`codexCliOptions()`(server/shared/utils.ts)로 `codex/current/cli`를 넘긴다.
  - 턴마다 프로세스를 새로 띄우므로 전환하면 **다음 턴부터** 새 CLI를 쓴다. 이미 돌고 있는 턴은 시작한 바이너리를 그대로 쓴다.
  - 볼륨에 아직 아무것도 없으면 이미지·앱에 들어 있는 CLI를 그대로 쓴다.
- **Codex 계열**: 런타임 `codex-models.provider.ts`
  - `model/list`는 CLI 설치마다 캐시하고(10분), 전환되면 즉시 다시 읽는다. 실패하면 마지막 목록, 그것도 없으면 앱에 들어 있는 목록을 쓴다.
  - `resolveCodexModel`: 계열 이름 → 최신 모델, 구체 이름 → 그대로. 채팅 런타임과 aidev-tools의 모든 Codex 턴(검증·판정·역할 배정·교훈·설계·지식·delegate_task)이 SDK에 넘기기 직전에 거친다.
  - 모델 선택기는 맨 위에 계열 4개("Astra (latest: GPT-6.3-Astra)", 그 모델의 강도 포함 — 6.3 Astra는 `persistent`까지), 그 아래 CLI가 나열한 모델 전부를 보여 준다. 기본값은 `sol`.
- **게이트웨이**
  - `MODEL_LADDER`·`MODEL_CATALOG`·`TIER_TABLE`·오케스트레이션 이름 사전이 계열 이름을 쓴다.
  - `codexFamily()`/`ladderName()`은 구체 이름(gpt-6-astra)을 그 계열로 본다. 대상은 등급 비교, 하한·상한·사다리 입력, 새 채팅의 인라인 하한.
  - 1회 마이그레이션(app_kv `codex.family-names`)으로 계정·채팅 하한, 상한, 사다리, tier_policy, model_scores, agent 고정 모델을 계열 이름으로 옮겼다. 실행 기록(runs)은 그대로 둔다.
  - 오케스트레이션에서 사용자가 정확한 이름(`gpt-6.3-astra`)을 쓰면 그 모델로 돈다.

## 3. 관리
- `manage-users agents` — 설치된 버전(state.json)을 보여 준다.
- `manage-users agents update [claude|codex|agy]` — 지금 바로 확인하고 설치한다(로그 출력).
- `manage-users agents rollback ENGINE` — previous로 되돌린다. 되돌린 버전은 더 새 릴리스가 나올 때까지 건너뛴다(`skip`).
- `manage-users agents pin ENGINE VERSION|none` — 그 버전에 고정하거나 고정을 푼다. agy는 최신이나 이미 설치된 버전만 가능하다.
- runtime-manager API: `GET /v1/agents`, `GET /v1/agents/<id>`, `POST /v1/agents/{update,rollback,pin}`(x-runtime-token)

## 4. 체크리스트
- [~] AU-01 agents-update.sh: 설치·smoke·전환·previous·skip·pin(Mac에서 claude 2.1.346, codex 0.177.4↔0.153.4, agy 1.5.30 확인)
- [~] AU-02 runtime-manager 주기 실행 + API(단위 테스트 agents-test)
- [~] AU-03 런타임이 볼륨의 CLI를 쓴다(PATH, codexCliPath; 단위 테스트, 로컬에서 SDK 옵션 확인)
- [~] AU-04 Codex 실시간 목록과 계열 해석(로컬 CLI 0.177.4: astra→gpt-6.3-astra, sol→gpt-6.2-sol, terra→gpt-6.1-terra, luna→gpt-6-luna)
- [~] AU-05 게이트웨이 계열 사다리 + 마이그레이션 + 오케스트레이션(codex-family-test)
- [x] AU-06 서버(12-13): claude 2.1.346·agy 1.5.30 전환, codex 0.177.4는 첫 시도에 샌드박스 smoke로 거부 → sandbox=none 결정 후 전환(app-server 12 models)
- [x] AU-07 서버(12-13, jazzlife 런타임, 릴리스 cda4b8b6): astra→gpt-6.3-astra 실제 턴(셸 명령 포함) 성공, MCP 도구 호출 성공(0.177 probe), Claude claude-sonnet-5-5 고정 턴 성공(CLI 2.1.346), Gemini 메뉴 8개 버전명, verify-b는 기존부터 실패하던 fused routing accuracy 1건만 FAIL
- [x] AU-08 서버: runs.model_version이 채워짐 — 12-14 run 4640 opus → claude-opus-5-5. 확인 중 발견: Codex 채팅 턴은 매번 exit 1(실패)로 기록되고 있었음(turn.completed가 먼저 빈 complete로 나감) → bee00fcb에서 수정

## 5. 범위 밖
- 원격 PC 러너에 설치된 CLI(사용자 PC의 것)
- Codex SDK(`@openai/codex-sdk`) 자체의 업그레이드: 앱 릴리스가 필요하다. SDK는 `codex exec --experimental-json`을 감싼 얇은 래퍼라 CLI만 최신이면 된다.
- 새 Codex 계열 이름(5번째 계열)이 생기면 `CODEX_MODEL_FAMILIES`·`codexFamily`·사다리에 한 줄씩 추가해야 한다.
- AA 점수 매핑(aa_ref)은 옛 모델을 가리킨 채 계열로 옮겨졌다. 새 모델 점수가 필요하면 `manage-users model-score codex/astra/high ref=…`로 다시 매핑한다.
