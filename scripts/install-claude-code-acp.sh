#!/usr/bin/env bash
# Optional ACP executor, installed privately without changing global npm packages.
set -euo pipefail
data_dir="${DEEPBOT_DATA_DIR:-$HOME/.deepbot}"
DEEPBOT_ACP_TOOL_DIR="$data_dir/tools/claude-code-acp"
CLAUDE_AGENT_SDK_VERSION="0.3.347"
mkdir -p "$DEEPBOT_ACP_TOOL_DIR"
chmod 700 "$data_dir"
npm_config_cache="$data_dir/cache/npm" npm install --prefix "$DEEPBOT_ACP_TOOL_DIR" --no-audit --no-fund \
  @agentclientprotocol/claude-agent-acp@0.118.1 \
  "@anthropic-ai/claude-agent-sdk@$CLAUDE_AGENT_SDK_VERSION"
printf '已安装 Claude Agent SDK ACP 适配器：%s\n' "$DEEPBOT_ACP_TOOL_DIR/node_modules/.bin/claude-agent-acp"
printf '重启 DeepBot 后自动发现；适配器会调用本机 claude 并复用已有登录\n'
