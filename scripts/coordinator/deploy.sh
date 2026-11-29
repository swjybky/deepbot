#!/usr/bin/env bash
set -euo pipefail

# DeepBot Coordinator bastion-friendly installer & upgrader.
# Self-contained inside each versioned tarball; requires zero git/node/pnpm/curl/sqlite3 on target host.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_RELEASE_DIR="$SCRIPT_DIR/release"
RELEASE_JSON="$PKG_RELEASE_DIR/release.json"

print_usage() {
  cat <<'EOF'
DeepBot Coordinator 部署与更新脚本 (deploy.sh)

用法：
  ./deploy.sh preflight [--dir <部署目录>]
  ./deploy.sh install   [--dir <部署目录>] [--host <监听地址>] [--port <端口>] [--no-start]
  ./deploy.sh upgrade   [--dir <部署目录>] [--allow-same-version] [--no-start]

默认值：
  --dir   ${DEEPBOT_COORDINATOR_HOME:-$HOME/deepbot-coordinator}
  --host  127.0.0.1
  --port  8787
EOF
}

extract_json_field() {
  local key="$1"
  local file="$2"
  sed -n "s/^[[:space:]]*\"$key\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | head -n 1
}

if [[ ! -f "$RELEASE_JSON" ]]; then
  echo "[deploy] 缺少版本元数据：$RELEASE_JSON" >&2
  exit 1
fi

PKG_VERSION="$(extract_json_field version "$RELEASE_JSON")"
PKG_TARGET="$(extract_json_field target "$RELEASE_JSON")"
PKG_ARCH="$(extract_json_field arch "$RELEASE_JSON")"
PKG_NODE_VERSION="$(extract_json_field nodeVersion "$RELEASE_JSON")"

SUBCOMMAND=""
DEPLOY_ROOT="${DEEPBOT_COORDINATOR_HOME:-$HOME/deepbot-coordinator}"
LISTEN_HOST="127.0.0.1"
LISTEN_PORT="8787"
NO_START=0
ALLOW_SAME_VERSION=0

while (($# > 0)); do
  case "$1" in
    preflight|install|upgrade)
      if [[ -n "$SUBCOMMAND" ]]; then
        echo "[deploy] 只能指定一个子命令：$SUBCOMMAND / $1" >&2
        exit 2
      fi
      SUBCOMMAND="$1"
      shift
      ;;
    help|--help|-h)
      print_usage
      exit 0
      ;;
    --dir)
      DEPLOY_ROOT="${2:-}"
      shift 2
      ;;
    --dir=*)
      DEPLOY_ROOT="${1#*=}"
      shift
      ;;
    --host)
      LISTEN_HOST="${2:-}"
      shift 2
      ;;
    --host=*)
      LISTEN_HOST="${1#*=}"
      shift
      ;;
    --port)
      LISTEN_PORT="${2:-}"
      shift 2
      ;;
    --port=*)
      LISTEN_PORT="${1#*=}"
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --allow-same-version)
      ALLOW_SAME_VERSION=1
      shift
      ;;
    *)
      echo "[deploy] 未知参数：$1" >&2
      print_usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SUBCOMMAND" ]]; then
  print_usage >&2
  exit 2
fi

if [[ -z "$DEPLOY_ROOT" || "$DEPLOY_ROOT" == *'$'* || "$DEPLOY_ROOT" == *'`'* || "$DEPLOY_ROOT" == *'"'* ]]; then
  echo "[deploy] 部署目录路径无效或不安全：$DEPLOY_ROOT" >&2
  exit 2
fi

# Normalize relative --dir into an absolute path before symlinking/writing coordinator.env.
normalize_target_dir() {
  local raw="$1"
  if [[ "$raw" == /* ]]; then
    printf '%s\n' "${raw%/}"
  else
    printf '%s/%s\n' "$(pwd -P)" "${raw%/}"
  fi
}

DEPLOY_ROOT="$(normalize_target_dir "$DEPLOY_ROOT")"
[[ -n "$DEPLOY_ROOT" ]] || DEPLOY_ROOT="/"

version_ge() {
  local actual="$1"
  local min="$2"
  local a_maj a_min m_maj m_min
  a_maj="${actual%%.*}"
  a_min="${actual#*.}"
  a_min="${a_min%%[^0-9]*}"
  m_maj="${min%%.*}"
  m_min="${min#*.}"
  m_min="${m_min%%[^0-9]*}"
  if ((a_maj > m_maj)); then
    return 0
  fi
  if ((a_maj == m_maj && a_min >= m_min)); then
    return 0
  fi
  return 1
}

check_writable_target() {
  local probe="$DEPLOY_ROOT"
  while [[ ! -e "$probe" ]]; do
    local parent
    parent="$(dirname "$probe")"
    if [[ "$parent" == "$probe" ]]; then
      break
    fi
    probe="$parent"
  done
  if [[ ! -w "$probe" ]]; then
    echo "[preflight] 目标路径不可写：$DEPLOY_ROOT（检查节点：$probe）" >&2
    exit 1
  fi
}

run_preflight() {
  local os_name raw_arch host_arch
  os_name="$(uname -s)"
  if [[ "$os_name" != "Linux" ]]; then
    echo "[preflight] 当前仅支持 Linux 服务器，检测到：$os_name" >&2
    exit 1
  fi

  raw_arch="$(uname -m)"
  case "$raw_arch" in
    x86_64|amd64) host_arch="x64" ;;
    aarch64|arm64) host_arch="arm64" ;;
    *)
      echo "[preflight] 不支持的 CPU 架构：$raw_arch（仅提供 linux-x64 与 linux-arm64）" >&2
      exit 1
      ;;
  esac

  if [[ "$host_arch" != "$PKG_ARCH" ]]; then
    echo "[preflight] 架构不匹配：当前机器为 $raw_arch ($host_arch)，但本包为 $PKG_TARGET ($PKG_ARCH)。请上传 deepbot-coordinator-${PKG_VERSION}-linux-${host_arch}.tar.gz" >&2
    exit 1
  fi

  local ldd_out=""
  if command -v ldd >/dev/null 2>&1; then
    ldd_out="$(LC_ALL=C ldd --version 2>&1 || true)"
    if printf '%s' "$ldd_out" | grep -qi "musl"; then
      echo "[preflight] 检测到 musl libc（如 Alpine Linux）。当前包基于 glibc >= 2.28 构建，不支持在 musl 上直接运行" >&2
      exit 1
    fi
    local glibc_ver
    glibc_ver="$(printf '%s\n' "$ldd_out" | head -n 1 | grep -oE '[0-9]+\.[0-9]+' | tail -n 1 || true)"
    if [[ -n "$glibc_ver" ]] && ! version_ge "$glibc_ver" "2.28"; then
      echo "[preflight] glibc 版本过低：当前为 $glibc_ver，最低要求 2.28（不支持 CentOS 7 / Ubuntu 18.04 等旧系统）" >&2
      exit 1
    fi
  fi

  local cmd
  for cmd in tar mkdir cp mv ln chmod kill ps readlink rm date; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "[preflight] 缺少基础系统命令：$cmd" >&2
      exit 1
    fi
  done

  check_writable_target

  local pkg_node="$PKG_RELEASE_DIR/runtime/bin/node"
  local pkg_cli="$PKG_RELEASE_DIR/app/src/cli.ts"
  if [[ ! -x "$pkg_node" ]]; then
    chmod 755 "$pkg_node" 2>/dev/null || true
  fi
  if ! "$pkg_node" -v >/dev/null; then
    echo "[preflight] 内置 Node 运行时无法执行，请核对目标机 glibc (>=2.28) 与 libstdc++.so.6 (GLIBCXX>=3.4.21)" >&2
    exit 1
  fi
  if ! "$pkg_node" "$pkg_cli" --help >/dev/null; then
    echo "[preflight] 内置 Coordinator CLI 自检失败" >&2
    exit 1
  fi

  echo "[preflight] 通过：arch=${raw_arch}(${host_arch}), pkg=${PKG_TARGET}@${PKG_VERSION}, bundledNode=v${PKG_NODE_VERSION}"
}

swap_symlink_atomic() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.tmp.$$"
  ln -sfn "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

stage_release_dir() {
  local rel_name="$1"
  local final_dir="$DEPLOY_ROOT/releases/$rel_name"
  local staging_dir="$DEPLOY_ROOT/releases/.staging-${rel_name}-$$"
  rm -rf "$staging_dir"
  cp -a "$PKG_RELEASE_DIR" "$staging_dir"
  chmod 755 "$staging_dir/runtime/bin/node" "$staging_dir/bin/coordctl.sh"
  mv -T "$staging_dir" "$final_dir"
}

do_install() {
  run_preflight

  if [[ -e "$DEPLOY_ROOT/current" ]]; then
    echo "[install] 检测到已有部署（$DEPLOY_ROOT/current）；为避免覆盖现有配置与数据，请改用：./deploy.sh upgrade --dir \"$DEPLOY_ROOT\"" >&2
    exit 1
  fi

  if ! [[ "$LISTEN_PORT" =~ ^[0-9]+$ ]] || ((LISTEN_PORT < 1 || LISTEN_PORT > 65535)); then
    echo "[install] 无效端口：$LISTEN_PORT" >&2
    exit 2
  fi
  if [[ -z "$LISTEN_HOST" || "$LISTEN_HOST" == *'"'* || "$LISTEN_HOST" == *'$'* ]]; then
    echo "[install] 无效监听地址：$LISTEN_HOST" >&2
    exit 2
  fi
  if [[ "$LISTEN_HOST" == "0.0.0.0" || "$LISTEN_HOST" == "::" ]]; then
    echo "[install] 提示：当前设置为全网卡监听 ($LISTEN_HOST:$LISTEN_PORT)，请务必配置防火墙仅放行反代来源 IP。" >&2
  fi

  mkdir -p "$DEPLOY_ROOT/releases" "$DEPLOY_ROOT/config" "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups" "$DEPLOY_ROOT/logs" "$DEPLOY_ROOT/run" "$DEPLOY_ROOT/bin"
  chmod 700 "$DEPLOY_ROOT/config" "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups" "$DEPLOY_ROOT/run"

  stage_release_dir "$PKG_VERSION"

  local env_file="$DEPLOY_ROOT/config/coordinator.env"
  if [[ ! -f "$env_file" ]]; then
    cat > "$env_file" <<EOF
DEEPBOT_COORDINATOR_DB="$DEPLOY_ROOT/data/coordinator.sqlite"
DEEPBOT_COORDINATOR_HOST="$LISTEN_HOST"
DEEPBOT_COORDINATOR_PORT="$LISTEN_PORT"
DEEPBOT_COORDINATOR_SINGLE_ACCOUNT="1"
EOF
    chmod 600 "$env_file"
  fi

  swap_symlink_atomic "releases/$PKG_VERSION" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl.sh" "$DEPLOY_ROOT/bin/coordctl"

  echo "[install] 已解包并安装版本 $PKG_VERSION 至 $DEPLOY_ROOT"

  if [[ "$NO_START" -eq 0 ]]; then
    "$DEPLOY_ROOT/bin/coordctl" start
  fi

  cat <<EOF

后续操作建议：
  1. 状态与健康检查：
     $DEPLOY_ROOT/bin/coordctl status
     $DEPLOY_ROOT/bin/coordctl health
  2. 初始化唯一账号（任选其一）：
     方式 A（推荐，生成一次性邀请码，口令不经过堡垒机）：
       $DEPLOY_ROOT/bin/coordctl create-invite --email you@example.com
     方式 B（安全隐藏录入管理员口令）：
       $DEPLOY_ROOT/bin/coordctl provision --email you@example.com
  3. 配置 HTTPS 外部反代覆盖 /health、/api/v1/*、/ws/v1/control、/ws/v1/bulk 至 ${LISTEN_HOST}:${LISTEN_PORT}
EOF
}

detect_systemd_mode_for_upgrade() {
  if command -v systemctl >/dev/null 2>&1; then
    local u_state s_state
    u_state="$(systemctl --user show -p ActiveState --value deepbot-coordinator.service 2>/dev/null || true)"
    if [[ "$u_state" == "active" || "$u_state" == "activating" || "$u_state" == "reloading" ]]; then
      echo "systemd-user"
      return 0
    fi
    s_state="$(systemctl show -p ActiveState --value deepbot-coordinator.service 2>/dev/null || true)"
    if [[ "$s_state" == "active" || "$s_state" == "activating" || "$s_state" == "reloading" ]]; then
      echo "systemd-system"
      return 0
    fi
  fi
  echo "user-background"
}

start_with_mode() {
  local mode="$1"
  local expect_ver="$2"
  local node_bin="$3"
  local cli_ts="$4"
  if [[ "$mode" == "systemd-user" ]]; then
    systemctl --user start deepbot-coordinator.service
  elif [[ "$mode" == "systemd-system" ]]; then
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      systemctl start deepbot-coordinator.service
    else
      sudo -n systemctl start deepbot-coordinator.service
    fi
  else
    "$DEPLOY_ROOT/bin/coordctl" start
    return $?
  fi

  local tries=48 i=0
  while ((i < tries)); do
    if "$node_bin" "$cli_ts" healthcheck --host "$DEEPBOT_COORDINATOR_HOST" --port "$DEEPBOT_COORDINATOR_PORT" --timeout-ms 2500 --expect-release "$expect_ver" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  return 1
}

do_upgrade() {
  run_preflight

  if [[ ! -e "$DEPLOY_ROOT/current" || ! -f "$DEPLOY_ROOT/config/coordinator.env" ]]; then
    echo "[upgrade] 未检测到现有安装（$DEPLOY_ROOT），请先执行：./deploy.sh install --dir \"$DEPLOY_ROOT\"" >&2
    exit 1
  fi

  set -a
  . "$DEPLOY_ROOT/config/coordinator.env"
  set +a
  DEEPBOT_COORDINATOR_DB="${DEEPBOT_COORDINATOR_DB:-$DEPLOY_ROOT/data/coordinator.sqlite}"
  DEEPBOT_COORDINATOR_HOST="${DEEPBOT_COORDINATOR_HOST:-127.0.0.1}"
  DEEPBOT_COORDINATOR_PORT="${DEEPBOT_COORDINATOR_PORT:-8787}"
  export DEEPBOT_COORDINATOR_DB DEEPBOT_COORDINATOR_HOST DEEPBOT_COORDINATOR_PORT

  local old_dir old_node old_cli old_version old_link_target
  old_dir="$(readlink -f "$DEPLOY_ROOT/current")"
  old_node="$old_dir/runtime/bin/node"
  old_cli="$old_dir/app/src/cli.ts"
  old_version="$(extract_json_field version "$old_dir/release.json")"
  if [[ "$(dirname "$old_dir")" == "$DEPLOY_ROOT/releases" ]]; then
    old_link_target="releases/$(basename "$old_dir")"
  else
    old_link_target="$old_dir"
  fi

  local target_rel_name="$PKG_VERSION"
  if [[ -e "$DEPLOY_ROOT/releases/$target_rel_name" ]]; then
    if [[ "$ALLOW_SAME_VERSION" -ne 1 ]]; then
      echo "[upgrade] 版本目录已存在（releases/$target_rel_name）。如需同版本重装覆盖，请附加 --allow-same-version" >&2
      exit 1
    fi
    target_rel_name="${PKG_VERSION}-r$(date +%Y%m%d%H%M%S)"
  fi

  local runtime_mode
  runtime_mode="$(detect_systemd_mode_for_upgrade)"
  if [[ "$runtime_mode" == "systemd-system" && "${EUID:-$(id -u)}" -ne 0 ]]; then
    if ! command -v sudo >/dev/null 2>&1 || ! sudo -n true 2>/dev/null; then
      echo "[upgrade] 检测到系统级 systemd 服务正在运行，请使用管理员权限执行更新：" >&2
      echo "  sudo ./deploy.sh upgrade --dir \"$DEPLOY_ROOT\"" >&2
      exit 1
    fi
  fi

  stage_release_dir "$target_rel_name"
  local new_dir="$DEPLOY_ROOT/releases/$target_rel_name"
  local new_node="$new_dir/runtime/bin/node"
  local new_cli="$new_dir/app/src/cli.ts"

  "$DEPLOY_ROOT/bin/coordctl" stop

  local backup_path="" backup_sha=""
  if [[ -f "$DEEPBOT_COORDINATOR_DB" ]]; then
    mkdir -p "$DEPLOY_ROOT/backups"
    chmod 700 "$DEPLOY_ROOT/backups"
    backup_path="$DEPLOY_ROOT/backups/coordinator-pre-upgrade-$(date +%Y%m%d-%H%M%S)-from-${old_version}-to-${PKG_VERSION}.sqlite"
    local backup_json
    if ! backup_json="$("$old_node" "$old_cli" backup --db "$DEEPBOT_COORDINATOR_DB" --out "$backup_path")"; then
      echo "[upgrade] 升级前数据库一致性备份失败，已中止切换版本并恢复原版本启动" >&2
      start_with_mode "$runtime_mode" "$old_version" "$old_node" "$old_cli" || true
      exit 1
    fi
    backup_sha="$("$old_node" -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(0,"utf8")).sha256);' <<< "$backup_json")"
    printf '%s  %s\n' "$backup_sha" "$(basename "$backup_path")" > "${backup_path}.sha256"
    chmod 600 "${backup_path}.sha256"
    printf '%s\n' "$backup_json" > "${backup_path}.meta.json"
    chmod 600 "${backup_path}.meta.json"
    echo "[upgrade] 已完成升级前安全备份与完整性校验：$backup_path (sha256=$backup_sha)"
  else
    echo "[upgrade] 提示：当前尚无数据文件（$DEEPBOT_COORDINATOR_DB），跳过升级前备份"
  fi

  local prev_before_upgrade=""
  if [[ -L "$DEPLOY_ROOT/previous" ]]; then
    prev_before_upgrade="$(readlink "$DEPLOY_ROOT/previous" 2>/dev/null || true)"
  fi

  swap_symlink_atomic "$old_link_target" "$DEPLOY_ROOT/previous"
  swap_symlink_atomic "releases/$target_rel_name" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl.sh" "$DEPLOY_ROOT/bin/coordctl"

  if [[ "$NO_START" -eq 1 ]]; then
    if [[ -f "$DEEPBOT_COORDINATOR_DB" ]]; then
      "$new_node" "$new_cli" verify-db --db "$DEEPBOT_COORDINATOR_DB"
    fi
    echo "[upgrade] 已切换版本：$old_version -> $PKG_VERSION（按 --no-start 未启动服务）"
    return 0
  fi

  local upgrade_ok=0
  if start_with_mode "$runtime_mode" "$PKG_VERSION" "$new_node" "$new_cli"; then
    sleep 1
    if "$new_node" "$new_cli" healthcheck --host "$DEEPBOT_COORDINATOR_HOST" --port "$DEEPBOT_COORDINATOR_PORT" --timeout-ms 2500 --expect-release "$PKG_VERSION" >/dev/null 2>&1; then
      upgrade_ok=1
    fi
  fi

  if [[ "$upgrade_ok" -eq 1 ]]; then
    echo "[upgrade] 升级成功：$old_version -> $PKG_VERSION（保留上一版本：$DEPLOY_ROOT/previous，配置与数据目录未修改）"
    "$new_node" "$new_cli" healthcheck --host "$DEEPBOT_COORDINATOR_HOST" --port "$DEEPBOT_COORDINATOR_PORT" --timeout-ms 2500 --expect-release "$PKG_VERSION"
    return 0
  fi

  echo "[upgrade] 升级失败：新版本 $PKG_VERSION 未通过健康检查或启动后退出！" >&2
  "$DEPLOY_ROOT/bin/coordctl" stop --force >/dev/null 2>&1 || true
  if [[ -f "$DEPLOY_ROOT/logs/coordinator.log" ]]; then
    echo "--- 失败日志尾部 ($DEPLOY_ROOT/logs/coordinator.log) ---" >&2
    tail -n 40 "$DEPLOY_ROOT/logs/coordinator.log" >&2 || true
  fi

  echo "[upgrade] 升级失败：正在自动回退程序版本至 ${old_version}；严禁且不会自动回滚权威租约数据库！" >&2
  swap_symlink_atomic "$old_link_target" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl.sh" "$DEPLOY_ROOT/bin/coordctl"
  if [[ -n "$prev_before_upgrade" ]]; then
    swap_symlink_atomic "$prev_before_upgrade" "$DEPLOY_ROOT/previous"
  else
    rm -f "$DEPLOY_ROOT/previous"
  fi

  if [[ -f "$DEEPBOT_COORDINATOR_DB" ]]; then
    if ! "$old_node" "$old_cli" verify-db --db "$DEEPBOT_COORDINATOR_DB"; then
      echo "[upgrade] 严重告警：现行数据库完整性核验失败！系统已停止且绝不自动覆写陈旧备份。" >&2
      if [[ -n "$backup_path" ]]; then
        echo "[upgrade] 已校验的升级前备份位于：$backup_path (sha256=$backup_sha)" >&2
      fi
      echo "[upgrade] 请人工核查受损原因与远端设备租约后再决定手工恢复。" >&2
      exit 1
    fi
  fi

  if start_with_mode "$runtime_mode" "$old_version" "$old_node" "$old_cli"; then
    echo "[upgrade] 已自动回退程序并恢复上一版本 ${old_version} 运行；权威数据库保留当前最新状态未回滚。" >&2
    if [[ -n "$backup_path" ]]; then
      echo "[upgrade] 升级前备份留存于：$backup_path" >&2
    fi
  else
    echo "[upgrade] 回退后启动上一版本 ${old_version} 仍失败，请检查 $DEPLOY_ROOT/logs/coordinator.log" >&2
  fi
  exit 1
}

case "$SUBCOMMAND" in
  preflight) run_preflight ;;
  install) do_install ;;
  upgrade) do_upgrade ;;
esac
