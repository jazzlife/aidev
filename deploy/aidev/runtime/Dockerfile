# aidev/cloudcli-runtime — tools only. Contains NO application code.
# Application code (CloudCLI dist/dist-server, node_modules, entrypoint) comes from the
# shared release volume mounted at /srv/app; see deploy/aidev/release/README.md.
# Rebuild only when a tool version changes (Claude Code, OpenCode, Antigravity CLI, SDB, adb, node).
FROM node:22-bookworm-slim
ARG CLAUDE_CODE_VERSION
# OpenCode CLI (the third engine). Installed here, not as an app dependency: its postinstall puts the real binary in
# place of a placeholder, and release deps are installed with --ignore-scripts.
ARG OPENCODE_VERSION
# Antigravity CLI `agy` (the Gemini engine): one binary per release, checked against its sha512.
ARG AGY_URL
ARG AGY_SHA512
ARG SDB_TARBALL_URL
ARG SDB_SHA256
RUN test -n "$CLAUDE_CODE_VERSION" && test -n "$OPENCODE_VERSION" && apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client adb ca-certificates curl libstdc++6 libusb-1.0-0 unzip procps ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} opencode-ai@${OPENCODE_VERSION} \
 && useradd --uid 1001 --create-home --shell /bin/bash cloudcli
RUN test -n "$AGY_URL" && test -n "$AGY_SHA512" \
 && curl -fsSL "$AGY_URL" -o /tmp/agy.tgz && echo "$AGY_SHA512  /tmp/agy.tgz" | sha512sum -c - \
 && tar -xzf /tmp/agy.tgz -C /tmp antigravity && install -m 0755 /tmp/antigravity /usr/local/bin/agy && rm /tmp/agy.tgz /tmp/antigravity
# GitHub CLI (creating repositories, workflows, secrets); signed in by the release's runtime/bin/gh wrapper.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh && rm -rf /var/lib/apt/lists/*
# SDB is vendor-distributed; injected at build time when a checksum-verified archive is configured.
RUN mkdir -p /opt/tizen-tools /srv/app \
 && if [ -n "$SDB_TARBALL_URL" ]; then curl -fsSL "$SDB_TARBALL_URL" -o /tmp/sdb.zip && echo "$SDB_SHA256  /tmp/sdb.zip" | sha256sum -c - && unzip -q /tmp/sdb.zip -d /opt/tizen-tools && install -m 0755 /opt/tizen-tools/data/tools/sdb /usr/local/bin/sdb && rm /tmp/sdb.zip; fi \
 && mkdir -p /workspace /home/cloudcli/.cloudcli \
 && chown -R 1001:1001 /workspace /home/cloudcli
ENV HOME=/home/cloudcli PATH=/opt/tizen-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
 HOST=0.0.0.0 SERVER_PORT=3001 DATABASE_PATH=/home/cloudcli/.cloudcli/auth.db VITE_IS_PLATFORM=false \
 OPENCODE_DISABLE_AUTOUPDATE=1 \
 AGY_CLI_DISABLE_AUTO_UPDATE=1 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
USER 1001:1001
WORKDIR /workspace
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "/srv/app/current/runtime/entrypoint.mjs"]
