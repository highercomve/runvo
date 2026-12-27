# M0: throwaway image with all five agent CLIs. The real plan has one image per CLI.
FROM oven/bun:1.3.5-debian AS bun
FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep util-linux procps && apt-get clean
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN npm i -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 @earendil-works/pi-coding-agent@1.12.0
COPY bin/agy bin/opencode /usr/local/bin/
# Only our settings count (CONTRACTS 5).
RUN mkdir -p /etc/claude-code/.claude/skills/hn-test
COPY managed-settings.json /etc/claude-code/managed-settings.json
COPY skill.md /etc/claude-code/.claude/skills/hn-test/SKILL.md
RUN mkdir -p /home/agent /work && chown 1000:1000 /home/agent /work
ENV HOME=/home/agent CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 CLAUDE_CODE_DISABLE_CRON=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 DISABLE_AUTOUPDATER=1
WORKDIR /work
