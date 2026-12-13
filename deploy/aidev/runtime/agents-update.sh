#!/usr/bin/env bash
# Keeps the agent CLIs every runtime runs — Claude Code, Codex, Antigravity (agy) — at their newest release, without an
# image rebuild or a runtime restart (docs/aidev/AGENT-AUTO-UPDATE.md, 2026-12-13: "새 모델이 나올 때마다 즉각 사용").
# runtime-manager runs it every 30 minutes in a short-lived container from the runtime image with the release volume
# writable; the runtimes see the same directory read-only at /srv/app/agents and start every turn's CLI from
# <engine>/current/cli, so a switch applies from the next turn on (a running turn keeps the binary it started).
#
#   agents-update.sh update [ENGINE...]        install each engine's newest release, smoke-check it, switch to it
#   agents-update.sh rollback ENGINE           back to the previous version; the version left is skipped until a newer one
#   agents-update.sh pin ENGINE VERSION|none   hold an engine at an installed or installable version / let it follow again
#   agents-update.sh status                    write and print state.json
#
# Layout: <dir>/<engine>/<version>/cli (the entry point), <engine>/current and <engine>/previous (symlinks to a
# version), <engine>/pinned and <engine>/skip (one version each), bin/{claude,codex,agy}, state.json.
set -uo pipefail
A=${AIDEV_AGENTS_DIR:-/srv/app/agents}
ALL=(claude codex agy)
AGY_MANIFEST_URL=${AGY_MANIFEST_URL:-https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json}
export npm_config_cache=${npm_config_cache:-/tmp/aidev-agents-npm} npm_config_update_notifier=false
# per-engine results for state.json (ERR_<engine>, LATEST_<engine>: bash 3 on a Mac test run has no associative arrays)
put() { printf -v "$1_$2" '%s' "$3"; }
get() { local n="$1_$2"; echo "${!n:-}"; }

log() { echo "[agents] $*" >&2; }
# coreutils timeout on the server; a Mac test run has none
limit() { if command -v timeout >/dev/null; then timeout "$@"; else shift; "$@"; fi; }
sha512() { if command -v sha512sum >/dev/null; then sha512sum "$1" | cut -d' ' -f1; else shasum -a 512 "$1" | cut -d' ' -f1; fi; }
# GNU mv -T renames the link over the old one atomically; BSD (a Mac test run) has no -T
relink() { ln -sfn "$1" "$2.tmp.$$" && { mv -Tf "$2.tmp.$$" "$2" 2>/dev/null || { rm -f "$2" "$2.tmp.$$"; ln -s "$1" "$2"; }; }; }
version_of() { [ -L "$A/$1/$2" ] && basename "$(readlink "$A/$1/$2")" || true; }
known() { case "$1" in claude|codex|agy) return 0;; esac; echo "unknown engine $1 (claude|codex|agy)" >&2; return 1; }

latest() {
  case "$1" in
    claude) npm view @anthropic-ai/claude-code version 2>/dev/null ;;
    codex) npm view @openai/codex version 2>/dev/null ;;
    agy) curl -fsS --max-time 30 "$AGY_MANIFEST_URL" | node -e 'const m=JSON.parse(require("fs").readFileSync(0,"utf8"));if(!m.version||!m.url||!m.sha512)process.exit(1);console.log([m.version,m.url,m.sha512].join(" "))' ;;
  esac
}

# The CLI answers --version with its own version. Codex also runs a command in its sandbox the way the runtimes run it
# (server/shared/utils.ts codexSandboxConfig: Landlock where unprivileged user namespaces are blocked — bwrap cannot
# start there) and records what it found in <version>/sandbox (bwrap | landlock | none), and still speaks the app-server protocol the app uses (initialize + model/list; without a sign-in it
# lists the models it ships with).
smoke() {
  local engine=$1 dir=$2 version=$3 out
  out=$(cd /tmp && HOME=/tmp limit 60 "$dir/cli" --version 2>&1) || { echo "--version failed: ${out:0:300}"; return 1; }
  case "$out" in *"$version"*) ;; *) echo "--version said ${out:0:200}, expected $version"; return 1;; esac
  [ "$engine" = codex ] || return 0
  if [ "$(uname -s)" = Linux ]; then
    local opts=() blocked=
    { [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] || [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = 0 ] \
      || [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = 0 ]; } && { blocked=1; opts=(--enable use_legacy_landlock); }
    # 0.177 names the policy (-P :read-only); 0.153 had a read-only default
    case "$(cd /tmp && HOME=/tmp limit 30 "$dir/cli" sandbox --help 2>&1)" in *permission-profile*) opts+=(-P :read-only);; esac
    out=$(cd /tmp && HOME=/tmp limit 60 "$dir/cli" sandbox ${opts[@]+"${opts[@]}"} -C /tmp -- /bin/sh -c 'ls / >/dev/null && echo sandboxed' 2>&1)
    case "$out" in
      *sandboxed*) echo "${blocked:+landlock}${blocked:-bwrap}" > "$dir/sandbox";;
      # Where user namespaces are blocked and this release cannot sandbox without them (0.177 dropped Landlock-only
      # mode), the runtime container is the isolation (user decision 2026-12-13): the app runs its turns unsandboxed
      # (server/shared/utils.ts codexCliSandboxless). Anywhere else a failing sandbox is a broken release.
      *) if [ -n "$blocked" ]; then echo none > "$dir/sandbox"; log "codex $version: no sandbox on this host, turns run with the container as the isolation (${out:0:160})"
         else echo "sandboxed command failed: ${out:0:300}"; return 1; fi;;
    esac
  fi
  HOME=/tmp node - "$dir/cli" <<'EOF' || return 1
const { spawn } = require('node:child_process');
const child = spawn(process.argv[2], ['app-server'], { cwd: '/tmp', stdio: ['pipe', 'pipe', 'ignore'] });
const fail = (why) => { console.log(`app-server: ${why}`); child.kill(); process.exit(1); };
setTimeout(() => fail('no answer in 30 s'), 30_000).unref();
let buffer = '';
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
child.stdout.on('data', (chunk) => {
  buffer += chunk; let at;
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === 1) { if (m.error) fail(`initialize: ${m.error.message}`); send({ method: 'initialized', params: {} }); send({ id: 2, method: 'model/list', params: {} }); }
    if (m.id === 2) { const n = m.result?.data?.length ?? 0; if (!n) fail(`model/list: ${JSON.stringify(m.error ?? m.result).slice(0, 200)}`); console.log(`app-server ok, ${n} models`); child.kill(); process.exit(0); }
  }
});
child.on('exit', (code) => fail(`exited ${code}`));
send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'aidev-agents-update', title: 'aidev agents update', version: '1' }, capabilities: {} } });
EOF
}

# Installs one version into <engine>/<version> (a partial directory renamed into place only after its smoke check).
install() {
  local engine=$1 version=$2 url=${3:-} sum=${4:-} dir="$A/$1/$2" tmp="$A/$1/.partial-$2-$$" why
  [ -e "$dir/cli" ] && [ -f "$dir/.ok" ] && return 0
  rm -rf "$tmp" && mkdir -p "$tmp" || { echo "cannot write $A/$engine"; return 1; }
  case "$engine" in
    claude) npm i --prefix "$tmp" --no-audit --no-fund --no-save --loglevel=error "@anthropic-ai/claude-code@$version" >"$tmp.log" 2>&1 \
              && ln -s node_modules/@anthropic-ai/claude-code/bin/claude.exe "$tmp/cli" ;;
    codex)  npm i --prefix "$tmp" --no-audit --no-fund --no-save --loglevel=error "@openai/codex@$version" >"$tmp.log" 2>&1 \
              && ln -s node_modules/@openai/codex/bin/codex.js "$tmp/cli" ;;
    agy)    [ -n "$url" ] || { echo "agy $version is not installed and only the newest release can be downloaded"; rm -rf "$tmp"; return 1; }
            curl -fsSL --max-time 300 "$url" -o "$tmp/agy.tgz" >"$tmp.log" 2>&1 \
              && [ "$(sha512 "$tmp/agy.tgz")" = "$sum" ] \
              && tar -xzf "$tmp/agy.tgz" -C "$tmp" antigravity && mv "$tmp/antigravity" "$tmp/agy" && chmod 0755 "$tmp/agy" \
              && rm "$tmp/agy.tgz" && ln -s agy "$tmp/cli" ;;
  esac
  if [ ! -e "$tmp/cli" ]; then why="install failed: $(tail -c 300 "$tmp.log" 2>/dev/null | tr '\n' ' ')"; rm -rf "$tmp" "$tmp.log"; echo "$why"; return 1; fi
  rm -f "$tmp.log"
  if ! why=$(smoke "$engine" "$tmp" "$version"); then rm -rf "$tmp"; echo "smoke check failed: $why"; return 1; fi
  log "$engine $version: $why"
  touch "$tmp/.ok" && rm -rf "$dir" && mv "$tmp" "$dir"
}

# current -> version (previous -> what current was), the shell's bin links, and only current + previous kept.
switch() {
  local engine=$1 version=$2 was
  was=$(version_of "$engine" current)
  if [ "$was" != "$version" ]; then
    [ -n "$was" ] && relink "$was" "$A/$engine/previous"
    relink "$version" "$A/$engine/current"
    log "$engine: ${was:-none} -> $version"
  fi
  mkdir -p "$A/bin" && relink "../$engine/current/cli" "$A/bin/$engine"
  local keep=" $(version_of "$engine" current) $(version_of "$engine" previous) "
  for d in "$A/$engine"/*/; do
    d=$(basename "$d"); case "$d" in current|previous) continue;; esac
    case "$keep" in *" $d "*) ;; *) rm -rf "${A:?}/$engine/$d"; log "$engine: removed $d";; esac
  done
  find "$A/$engine" -maxdepth 1 -name '.partial-*' -mmin +120 -exec rm -rf {} + 2>/dev/null
}

update_one() {
  local engine=$1 pinned skip info version url sum why
  mkdir -p "$A/$engine"
  pinned=$(cat "$A/$engine/pinned" 2>/dev/null); skip=$(cat "$A/$engine/skip" 2>/dev/null)
  info=$(latest "$engine") || info=""
  read -r version url sum <<<"$info"
  put LATEST "$engine" "${version:-}"
  if [ -n "$pinned" ]; then
    # a pinned agy can only be the newest release or one already installed
    [ "$pinned" = "${version:-}" ] || { url=""; sum=""; }
    version=$pinned
  elif [ -z "${version:-}" ]; then put ERR "$engine" "could not read the newest release"; return 1
  elif [ "$version" = "$skip" ]; then return 0
  fi
  if ! why=$(install "$engine" "$version" "$url" "$sum"); then put ERR "$engine" "$version: $why"; log "$engine $version: $why"; return 1; fi
  switch "$engine" "$version"
}

write_state() {
  local e; local args=()
  for e in "${ALL[@]}"; do args+=("$e" "$(version_of "$e" current)" "$(version_of "$e" previous)" "$(cat "$A/$e/pinned" 2>/dev/null)" "$(cat "$A/$e/skip" 2>/dev/null)" "$(get LATEST "$e")" "$(get ERR "$e")"); done
  mkdir -p "$A" && node -e '
    const [file, ...a] = process.argv.slice(1); const engines = {}; const prior = (() => { try { return JSON.parse(require("fs").readFileSync(file, "utf8")).engines ?? {}; } catch { return {}; } })();
    for (let i = 0; i < a.length; i += 7) { const [name, current, previous, pinned, skip, latest, error] = a.slice(i, i + 7);
      engines[name] = { current: current || null, previous: previous || null, pinned: pinned || null, skip: skip || null, latest: latest || prior[name]?.latest || null, error: error || null }; }
    const fs = require("fs"); fs.writeFileSync(file + ".tmp", JSON.stringify({ checkedAt: new Date().toISOString(), engines }, null, 1)); fs.renameSync(file + ".tmp", file);
    console.log(JSON.stringify({ engines }));' "$A/state.json" "${args[@]}"
}

cmd=${1:-update}; shift || true
mkdir -p "$A" || exit 1
# one writer at a time (runtime-manager also starts one container at a time; flock is absent on a Mac test run)
if command -v flock >/dev/null; then exec 9>"$A/.lock"; flock -w 600 9 || { echo "another update holds $A/.lock"; exit 1; }; fi
status=0
case "$cmd" in
  update)
    engines=("$@"); [ ${#engines[@]} -gt 0 ] || engines=("${ALL[@]}")
    for e in "${engines[@]}"; do known "$e" || exit 2; update_one "$e" || status=1; done ;;
  rollback)
    e=${1:-}; known "$e" || exit 2
    prev=$(version_of "$e" previous); cur=$(version_of "$e" current)
    [ -n "$prev" ] && [ -e "$A/$e/$prev/cli" ] || { echo "$e has no previous version"; exit 1; }
    echo "$cur" > "$A/$e/skip"; switch "$e" "$prev"; log "$e: $cur is skipped until a newer release" ;;
  pin)
    e=${1:-}; v=${2:-}; known "$e" || exit 2; [ -n "$v" ] || { echo "pin ENGINE VERSION|none"; exit 2; }
    if [ "$v" = none ]; then rm -f "$A/$e/pinned"; log "$e follows the newest release again"; else echo "$v" > "$A/$e/pinned"; fi
    update_one "$e" || status=1 ;;
  status) ;;
  *) echo "usage: agents-update.sh update [ENGINE...] | rollback ENGINE | pin ENGINE VERSION|none | status"; exit 2 ;;
esac
echo "AGENTS_STATE $(write_state)"
exit $status
