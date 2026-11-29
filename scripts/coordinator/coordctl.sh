#!/usr/bin/env bash
set -euo pipefail

# DeepBot Coordinator target-host control CLI.
# Runs purely on the bundled Node.js runtime; requires no system git/node/pnpm/curl/sqlite3.

print_usage() {
  cat <<'EOF'
DeepBot Coordinator 服务管理命令 (coordctl)

用法：
  coordctl [--dir <部署目录>] <子命令> [参数]

子命令：
  status                              查看运行状态、当前版本、上一版本、监听地址与健康状态
  start                               普通用户后台启动（已含健康检查）
  stop [--force]                      优雅停止服务（SIGTERM 等待 WAL 收尾）
  restart                             平滑重启并核验健康检查
  exec-serve                          前台 exec 启动（供 systemd ExecStart 使用）
  health [--expect-release <版本>]    本地探测 /health
  logs [行数]                         查看 coordinator.log 尾部（默认 80 行）
  create-invite [--email <邮箱>] [--ttl-hours <小时>]
                                      签发一次性注册邀请码
  provision --email <邮箱> [--password-stdin]
                                      安全初始化唯一账号（默认无回显交互录入或从 stdin 读取）
  backup [--out <路径>]               在线一致性备份 SQLite 并校验完整性与 SHA-256
  verify-db [--db <路径>]             只读校验 SQLite 完整性、外键与元数据表
  rollback                            仅回退程序版本至 previous（绝不自动回滚数据库）
  render-systemd --mode <user|system> [--user <用户名>] [--group <组名>] [--install]
                                      生成或安装 systemd 单元文件
  help                                显示帮助
EOF
}

ARG_DIR=""
SUB_ARGS=()
while (($# > 0)); do
  case "$1" in
    --dir)
      if (($# < 2)); then
        echo "[coordctl] --dir 缺少参数值" >&2
        exit 2
      fi
      ARG_DIR="$2"
      shift 2
      ;;
    --dir=*)
      ARG_DIR="${1#*=}"
      shift
      ;;
    *)
      SUB_ARGS+=("$1")
      shift
      ;;
  esac
done

SUBCOMMAND="${SUB_ARGS[0]:-status}"
if [[ "$SUBCOMMAND" == "help" || "$SUBCOMMAND" == "--help" || "$SUBCOMMAND" == "-h" ]]; then
  print_usage
  exit 0
fi

resolve_deploy_root() {
  if [[ -n "$ARG_DIR" ]]; then
    if [[ ! -d "$ARG_DIR" ]]; then
      echo "[coordctl] 部署目录不存在：$ARG_DIR" >&2
      exit 1
    fi
    (cd "$ARG_DIR" && pwd -P)
    return 0
  fi
  if [[ -n "${DEEPBOT_COORDINATOR_HOME:-}" ]]; then
    if [[ ! -d "$DEEPBOT_COORDINATOR_HOME" ]]; then
      echo "[coordctl] DEEPBOT_COORDINATOR_HOME 不存在：$DEEPBOT_COORDINATOR_HOME" >&2
      exit 1
    fi
    (cd "$DEEPBOT_COORDINATOR_HOME" && pwd -P)
    return 0
  fi
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ "$(basename "$script_dir")" == "bin" ]]; then
    local parent_dir
    parent_dir="$(cd "$script_dir/.." && pwd)"
    if [[ -e "$parent_dir/current" || -d "$parent_dir/config" || -d "$parent_dir/releases" ]]; then
      printf '%s\n' "$parent_dir"
      return 0
    fi
  fi
  local real_script
  real_script="$(readlink -f "${BASH_SOURCE[0]}")"
  local real_dir
  real_dir="$(dirname "$real_script")"
  if [[ "$(basename "$real_dir")" == "bin" ]]; then
    local release_dir
    release_dir="$(cd "$real_dir/.." && pwd)"
    local releases_parent
    releases_parent="$(dirname "$release_dir")"
    if [[ "$(basename "$releases_parent")" == "releases" ]]; then
      (cd "$releases_parent/.." && pwd -P)
      return 0
    fi
  fi
  echo "[coordctl] 无法确定部署目录，请传入 --dir <部署目录> 或设置 DEEPBOT_COORDINATOR_HOME" >&2
  exit 1
}

DEPLOY_ROOT="$(resolve_deploy_root)"
ENV_FILE="$DEPLOY_ROOT/config/coordinator.env"
PID_FILE="$DEPLOY_ROOT/run/coordinator.pid"
LOG_FILE="$DEPLOY_ROOT/logs/coordinator.log"

load_env_file() {
  if [[ -f "$ENV_FILE" ]]; then
    set -a
    . "$ENV_FILE"
    set +a
  fi
  DEEPBOT_COORDINATOR_DB="${DEEPBOT_COORDINATOR_DB:-$DEPLOY_ROOT/data/coordinator.sqlite}"
  DEEPBOT_COORDINATOR_HOST="${DEEPBOT_COORDINATOR_HOST:-127.0.0.1}"
  DEEPBOT_COORDINATOR_PORT="${DEEPBOT_COORDINATOR_PORT:-8787}"
  DEEPBOT_COORDINATOR_SINGLE_ACCOUNT="${DEEPBOT_COORDINATOR_SINGLE_ACCOUNT:-1}"
  export DEEPBOT_COORDINATOR_DB DEEPBOT_COORDINATOR_HOST DEEPBOT_COORDINATOR_PORT DEEPBOT_COORDINATOR_SINGLE_ACCOUNT
}

load_release_context() {
  if [[ ! -e "$DEPLOY_ROOT/current" ]]; then
    echo "[coordctl] 未找到 current 链接（$DEPLOY_ROOT/current），请先执行 deploy.sh install" >&2
    exit 1
  fi
  CURRENT_DIR="$(readlink -f "$DEPLOY_ROOT/current")"
  NODE_BIN="$CURRENT_DIR/runtime/bin/node"
  CLI_TS="$CURRENT_DIR/app/src/cli.ts"
  RELEASE_JSON="$CURRENT_DIR/release.json"
  if [[ ! -x "$NODE_BIN" || ! -f "$CLI_TS" || ! -f "$RELEASE_JSON" ]]; then
    echo "[coordctl] 当前版本目录不完整：$CURRENT_DIR" >&2
    exit 1
  fi
  RELEASE_VERSION="$("$NODE_BIN" -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$RELEASE_JSON")"
  export DEEPBOT_COORDINATOR_RELEASE_VERSION="$RELEASE_VERSION"
}

is_coord_pid() {
  local pid="$1"
  [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [[ -r "/proc/$pid/cmdline" ]]; then
    local cmdline
    cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    [[ "$cmdline" == *"cli.ts"* && "$cmdline" == *"serve"* && "$cmdline" == *"$DEEPBOT_COORDINATOR_DB"* ]]
    return $?
  fi
  return 0
}

read_live_pid() {
  if [[ ! -f "$PID_FILE" ]]; then
    return 1
  fi
  local pid
  pid="$(tr -d '[:space:]' < "$PID_FILE" 2>/dev/null || true)"
  if is_coord_pid "$pid"; then
    printf '%s\n' "$pid"
    return 0
  fi
  return 1
}

systemd_user_state() {
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl --user show -p ActiveState --value deepbot-coordinator.service 2>/dev/null || true
}

systemd_system_state() {
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl show -p ActiveState --value deepbot-coordinator.service 2>/dev/null || true
}

detect_runtime_mode() {
  local u_state s_state
  u_state="$(systemd_user_state || true)"
  if [[ "$u_state" == "active" || "$u_state" == "activating" || "$u_state" == "reloading" ]]; then
    echo "systemd-user"
    return 0
  fi
  s_state="$(systemd_system_state || true)"
  if [[ "$s_state" == "active" || "$s_state" == "activating" || "$s_state" == "reloading" ]]; then
    echo "systemd-system"
    return 0
  fi
  if read_live_pid >/dev/null 2>&1; then
    echo "user-background"
    return 0
  fi
  echo "stopped"
}

run_healthcheck() {
  local expect_release="${1:-}"
  local args=(healthcheck --host "$DEEPBOT_COORDINATOR_HOST" --port "$DEEPBOT_COORDINATOR_PORT" --timeout-ms 2500)
  if [[ -n "$expect_release" ]]; then
    args+=(--expect-release "$expect_release")
  fi
  "$NODE_BIN" "$CLI_TS" "${args[@]}"
}

wait_for_health() {
  local expect_release="${1:-}"
  local watch_pid="${2:-}"
  local max_tries=48
  local i=0
  while ((i < max_tries)); do
    if [[ -n "$watch_pid" ]] && ! kill -0 "$watch_pid" 2>/dev/null; then
      return 1
    fi
    if run_healthcheck "$expect_release" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  return 1
}

cmd_exec_serve() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/logs" "$DEPLOY_ROOT/run" "$DEPLOY_ROOT/backups"
  chmod 700 "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/run" "$DEPLOY_ROOT/backups" 2>/dev/null || true
  exec "$NODE_BIN" "$CLI_TS" serve \
    --db "$DEEPBOT_COORDINATOR_DB" \
    --host "$DEEPBOT_COORDINATOR_HOST" \
    --port "$DEEPBOT_COORDINATOR_PORT" \
    --single-account "$DEEPBOT_COORDINATOR_SINGLE_ACCOUNT"
}

cmd_start() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/logs" "$DEPLOY_ROOT/run" "$DEPLOY_ROOT/backups"
  chmod 700 "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/run" "$DEPLOY_ROOT/backups"

  local mode
  mode="$(detect_runtime_mode)"
  if [[ "$mode" != "stopped" ]]; then
    echo "[coordctl] 服务已在运行（模式：$mode），正在复核健康状态..."
    run_healthcheck "$RELEASE_VERSION"
    return 0
  fi

  rm -f "$PID_FILE"
  nohup "$NODE_BIN" "$CLI_TS" serve \
    --db "$DEEPBOT_COORDINATOR_DB" \
    --host "$DEEPBOT_COORDINATOR_HOST" \
    --port "$DEEPBOT_COORDINATOR_PORT" \
    --single-account "$DEEPBOT_COORDINATOR_SINGLE_ACCOUNT" \
    </dev/null >>"$LOG_FILE" 2>&1 &
  local child_pid=$!
  printf '%s\n' "$child_pid" > "$PID_FILE"
  chmod 600 "$PID_FILE"

  if ! wait_for_health "$RELEASE_VERSION" "$child_pid"; then
    echo "[coordctl] 服务启动失败或未通过健康检查" >&2
    if kill -0 "$child_pid" 2>/dev/null; then
      kill -TERM "$child_pid" 2>/dev/null || true
      sleep 1
      kill -KILL "$child_pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
    if [[ -f "$LOG_FILE" ]]; then
      echo "--- 最近日志 ($LOG_FILE) ---" >&2
      tail -n 30 "$LOG_FILE" >&2 || true
    fi
    exit 1
  fi

  sleep 0.5 2>/dev/null || sleep 1
  if ! is_coord_pid "$child_pid"; then
    echo "[coordctl] 服务在健康检查后意外退出" >&2
    rm -f "$PID_FILE"
    if [[ -f "$LOG_FILE" ]]; then
      tail -n 30 "$LOG_FILE" >&2 || true
    fi
    exit 1
  fi

  local health_json
  health_json="$(run_healthcheck "$RELEASE_VERSION")"
  echo "[coordctl] 已启动 DeepBot Coordinator (pid=$child_pid, version=$RELEASE_VERSION)"
  echo "$health_json"
}

cmd_stop() {
  local force=0
  local arg
  for arg in "${SUB_ARGS[@]:1}"; do
    if [[ "$arg" == "--force" ]]; then
      force=1
    else
      echo "[coordctl] stop 未知参数：$arg" >&2
      exit 2
    fi
  done

  load_env_file
  local mode
  mode="$(detect_runtime_mode)"

  if [[ "$mode" == "systemd-user" ]]; then
    systemctl --user stop deepbot-coordinator.service
    echo "[coordctl] 已停止 systemd --user 服务"
    return 0
  fi

  if [[ "$mode" == "systemd-system" ]]; then
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      systemctl stop deepbot-coordinator.service
    elif command -v sudo >/dev/null 2>&1 && sudo -n systemctl stop deepbot-coordinator.service 2>/dev/null; then
      :
    else
      echo "[coordctl] 当前由系统级 systemd 托管，需要特权停止：sudo systemctl stop deepbot-coordinator.service" >&2
      exit 1
    fi
    echo "[coordctl] 已停止系统级 systemd 服务"
    return 0
  fi

  local pid
  if pid="$(read_live_pid)"; then
    kill -TERM "$pid"
    local i=0
    while ((i < 60)); do
      if ! kill -0 "$pid" 2>/dev/null; then
        rm -f "$PID_FILE"
        echo "[coordctl] 服务已优雅停止 (pid=$pid)"
        return 0
      fi
      sleep 0.25 2>/dev/null || sleep 1
      i=$((i + 1))
    done
    if [[ "$force" -eq 1 ]]; then
      kill -KILL "$pid" 2>/dev/null || true
      sleep 0.2 2>/dev/null || true
      rm -f "$PID_FILE"
      echo "[coordctl] 服务已强制终止 (pid=$pid)"
      return 0
    fi
    echo "[coordctl] 进程 $pid 在 15s 内未优雅退出，拒绝强杀以保护 SQLite WAL 状态；请排查日志或显式加 --force" >&2
    exit 1
  fi

  rm -f "$PID_FILE"
  echo "[coordctl] 服务当前未运行"
}

cmd_restart() {
  load_env_file
  local mode
  mode="$(detect_runtime_mode)"
  if [[ "$mode" == "systemd-user" ]]; then
    load_release_context
    systemctl --user restart deepbot-coordinator.service
    wait_for_health "$RELEASE_VERSION"
    run_healthcheck "$RELEASE_VERSION"
    return 0
  fi
  if [[ "$mode" == "systemd-system" ]]; then
    load_release_context
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      systemctl restart deepbot-coordinator.service
    elif command -v sudo >/dev/null 2>&1 && sudo -n systemctl restart deepbot-coordinator.service 2>/dev/null; then
      :
    else
      echo "[coordctl] 请使用管理员权限重启：sudo systemctl restart deepbot-coordinator.service" >&2
      exit 1
    fi
    wait_for_health "$RELEASE_VERSION"
    run_healthcheck "$RELEASE_VERSION"
    return 0
  fi
  cmd_stop
  cmd_start
}

cmd_status() {
  load_env_file
  load_release_context
  local mode pid="none" prev_ver="none" health_status="unreachable"
  mode="$(detect_runtime_mode)"
  if [[ "$mode" == "user-background" ]]; then
    pid="$(read_live_pid || echo "unknown")"
  elif [[ "$mode" == "systemd-user" ]]; then
    pid="$(systemctl --user show -p MainPID --value deepbot-coordinator.service 2>/dev/null || echo "unknown")"
  elif [[ "$mode" == "systemd-system" ]]; then
    pid="$(systemctl show -p MainPID --value deepbot-coordinator.service 2>/dev/null || echo "unknown")"
  fi
  if [[ -e "$DEPLOY_ROOT/previous" ]]; then
    local prev_dir
    prev_dir="$(readlink -f "$DEPLOY_ROOT/previous" 2>/dev/null || true)"
    if [[ -n "$prev_dir" && -f "$prev_dir/release.json" ]]; then
      prev_ver="$("$NODE_BIN" -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$prev_dir/release.json" 2>/dev/null || echo "unknown")"
    fi
  fi
  if health_json="$(run_healthcheck 2>/dev/null)"; then
    health_status="$health_json"
  fi
  printf 'deployRoot: %s\n' "$DEPLOY_ROOT"
  printf 'currentRelease: %s (%s)\n' "$RELEASE_VERSION" "$CURRENT_DIR"
  printf 'previousRelease: %s\n' "$prev_ver"
  printf 'mode: %s\n' "$mode"
  printf 'pid: %s\n' "$pid"
  printf 'listen: %s:%s\n' "$DEEPBOT_COORDINATOR_HOST" "$DEEPBOT_COORDINATOR_PORT"
  printf 'dbPath: %s\n' "$DEEPBOT_COORDINATOR_DB"
  printf 'health: %s\n' "$health_status"
}

cmd_health() {
  load_env_file
  load_release_context
  local expect_release=""
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --expect-release)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --expect-release 缺少版本参数" >&2
          exit 2
        fi
        expect_release="${SUB_ARGS[$((i + 1))]}"
        i=$((i + 2))
        ;;
      *)
        echo "[coordctl] health 未知参数：${SUB_ARGS[$i]}" >&2
        exit 2
        ;;
    esac
  done
  run_healthcheck "$expect_release"
}

cmd_logs() {
  local lines="${SUB_ARGS[1]:-80}"
  if ! [[ "$lines" =~ ^[0-9]+$ ]]; then
    echo "[coordctl] logs 行数必须为正整数：$lines" >&2
    exit 2
  fi
  if [[ -f "$LOG_FILE" ]]; then
    tail -n "$lines" "$LOG_FILE"
  else
    echo "[coordctl] 尚未生成文件日志（$LOG_FILE）；若通过 systemd 运行请执行：journalctl --user -u deepbot-coordinator -n $lines 或 sudo journalctl -u deepbot-coordinator -n $lines"
  fi
}

cmd_create_invite() {
  load_env_file
  load_release_context
  mkdir -p "$(dirname "$DEEPBOT_COORDINATOR_DB")"
  "$NODE_BIN" "$CLI_TS" create-invite --db "$DEEPBOT_COORDINATOR_DB" "${SUB_ARGS[@]:1}"
}

cmd_provision() {
  load_env_file
  load_release_context
  mkdir -p "$(dirname "$DEEPBOT_COORDINATOR_DB")"

  local email=""
  local use_stdin=0
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --email)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --email 缺少参数值" >&2
          exit 2
        fi
        email="${SUB_ARGS[$((i + 1))]}"
        i=$((i + 2))
        ;;
      --password-stdin)
        use_stdin=1
        i=$((i + 1))
        ;;
      --password|--password=*)
        echo "[coordctl] 出于堡垒机安全考虑，禁止通过命令行参数传入 --password；请省略口令进行无回显交互输入，或使用 --password-stdin" >&2
        exit 2
        ;;
      *)
        echo "[coordctl] provision 未知参数：${SUB_ARGS[$i]}" >&2
        exit 2
        ;;
    esac
  done

  if [[ -z "$email" ]]; then
    echo "[coordctl] 用法：coordctl provision --email <邮箱> [--password-stdin]" >&2
    exit 2
  fi

  if [[ "$use_stdin" -eq 1 ]]; then
    "$NODE_BIN" "$CLI_TS" provision --db "$DEEPBOT_COORDINATOR_DB" --email "$email" --password-stdin
    return 0
  fi

  local tty_fd="/dev/tty"
  if [[ ! -r "$tty_fd" ]]; then
    if [[ -t 0 ]]; then
      tty_fd="/dev/stdin"
    else
      echo "[coordctl] 未检测到交互终端；请改用 --password-stdin 或在交互终端执行" >&2
      exit 1
    fi
  fi

  local pw1="" pw2=""
  IFS= read -r -s -p "请输入管理员口令 (8-256位，不回显): " pw1 < "$tty_fd"
  printf '\n' > /dev/stderr
  IFS= read -r -s -p "请再次输入以确认口令: " pw2 < "$tty_fd"
  printf '\n' > /dev/stderr

  if [[ "$pw1" != "$pw2" ]]; then
    pw1=""
    pw2=""
    echo "[coordctl] 两次输入的口令不一致，已取消" >&2
    exit 1
  fi
  if ((${#pw1} < 8 || ${#pw1} > 256)); then
    pw1=""
    pw2=""
    echo "[coordctl] 口令长度须在 8 到 256 个字符之间" >&2
    exit 1
  fi

  printf '%s\n' "$pw1" | "$NODE_BIN" "$CLI_TS" provision --db "$DEEPBOT_COORDINATOR_DB" --email "$email" --password-stdin
  pw1=""
  pw2=""
}

cmd_backup() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/backups"
  chmod 700 "$DEPLOY_ROOT/backups"

  local out_path=""
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --out)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --out 缺少路径参数" >&2
          exit 2
        fi
        out_path="${SUB_ARGS[$((i + 1))]}"
        i=$((i + 2))
        ;;
      *)
        echo "[coordctl] backup 未知参数：${SUB_ARGS[$i]}" >&2
        exit 2
        ;;
    esac
  done

  if [[ -z "$out_path" ]]; then
    out_path="$DEPLOY_ROOT/backups/coordinator-$(date +%Y%m%d-%H%M%S)-${RELEASE_VERSION}.sqlite"
  fi

  local backup_json
  backup_json="$("$NODE_BIN" "$CLI_TS" backup --db "$DEEPBOT_COORDINATOR_DB" --out "$out_path")"
  local sha_val
  sha_val="$("$NODE_BIN" -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(0,"utf8")).sha256);' <<< "$backup_json")"
  printf '%s  %s\n' "$sha_val" "$(basename "$out_path")" > "${out_path}.sha256"
  chmod 600 "${out_path}.sha256"
  printf '%s\n' "$backup_json" > "${out_path}.meta.json"
  chmod 600 "${out_path}.meta.json"
  printf '%s\n' "$backup_json"
}

cmd_verify_db() {
  load_env_file
  load_release_context
  local target_db="$DEEPBOT_COORDINATOR_DB"
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --db)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --db 缺少路径参数" >&2
          exit 2
        fi
        target_db="${SUB_ARGS[$((i + 1))]}"
        i=$((i + 2))
        ;;
      *)
        echo "[coordctl] verify-db 未知参数：${SUB_ARGS[$i]}" >&2
        exit 2
        ;;
    esac
  done
  "$NODE_BIN" "$CLI_TS" verify-db --db "$target_db"
}

swap_symlink_atomic() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.tmp.$$"
  ln -sfn "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

release_link_target() {
  local abs_dir="$1"
  local releases_root="$DEPLOY_ROOT/releases"
  if [[ "$(dirname "$abs_dir")" == "$releases_root" ]]; then
    printf 'releases/%s\n' "$(basename "$abs_dir")"
  else
    printf '%s\n' "$abs_dir"
  fi
}

cmd_rollback() {
  load_env_file
  load_release_context

  if [[ ! -e "$DEPLOY_ROOT/previous" ]]; then
    echo "[coordctl] 未找到可回退的 previous 版本链接" >&2
    exit 1
  fi
  local target_dir
  target_dir="$(readlink -f "$DEPLOY_ROOT/previous")"
  if [[ "$target_dir" == "$CURRENT_DIR" ]]; then
    echo "[coordctl] previous 与 current 指向同一版本：$CURRENT_DIR" >&2
    exit 1
  fi
  local target_node="$target_dir/runtime/bin/node"
  local target_cli="$target_dir/app/src/cli.ts"
  local target_json="$target_dir/release.json"
  if [[ ! -x "$target_node" || ! -f "$target_cli" || ! -f "$target_json" ]]; then
    echo "[coordctl] previous 版本目录不完整：$target_dir" >&2
    exit 1
  fi
  local target_ver
  target_ver="$("$target_node" -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version);' "$target_json")"

  echo "[coordctl] 仅回退程序版本（${RELEASE_VERSION} -> ${target_ver}），绝不自动回滚权威租约数据库！"

  local prev_mode
  prev_mode="$(detect_runtime_mode)"
  if [[ "$prev_mode" != "stopped" ]]; then
    cmd_stop
  fi

  if [[ -f "$DEEPBOT_COORDINATOR_DB" ]]; then
    if ! "$target_node" "$target_cli" verify-db --db "$DEEPBOT_COORDINATOR_DB"; then
      echo "[coordctl] 现行数据库完整性核验失败，已拒绝启动！请先手工检查 $DEEPBOT_COORDINATOR_DB 与 $DEPLOY_ROOT/backups/ 下的校验文件" >&2
      exit 1
    fi
  fi

  local cur_link_target target_link_target
  cur_link_target="$(release_link_target "$CURRENT_DIR")"
  target_link_target="$(release_link_target "$target_dir")"
  swap_symlink_atomic "$cur_link_target" "$DEPLOY_ROOT/previous"
  swap_symlink_atomic "$target_link_target" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl.sh" "$DEPLOY_ROOT/bin/coordctl"

  load_release_context
  if [[ "$prev_mode" == "systemd-user" ]]; then
    systemctl --user start deepbot-coordinator.service
    wait_for_health "$RELEASE_VERSION"
  elif [[ "$prev_mode" == "systemd-system" ]]; then
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      systemctl start deepbot-coordinator.service
    else
      sudo -n systemctl start deepbot-coordinator.service
    fi
    wait_for_health "$RELEASE_VERSION"
  else
    cmd_start
  fi

  echo "[coordctl] 已完成程序版本回退：$target_ver（权威数据库保持原样未回滚）"
}

cmd_render_systemd() {
  load_release_context
  local mode="user"
  local run_user
  local run_group
  run_user="$(id -un)"
  run_group="$(id -gn)"
  local install_flag=0

  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --mode)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --mode 缺少参数（user 或 system）" >&2
          exit 2
        fi
        mode="${SUB_ARGS[$((i + 1))]}"
        i=$((i + 2))
        ;;
      --user)
        run_user="${SUB_ARGS[$((i + 1))]:-}"
        i=$((i + 2))
        ;;
      --group)
        run_group="${SUB_ARGS[$((i + 1))]:-}"
        i=$((i + 2))
        ;;
      --install)
        install_flag=1
        i=$((i + 1))
        ;;
      *)
        echo "[coordctl] render-systemd 未知参数：${SUB_ARGS[$i]}" >&2
        exit 2
        ;;
    esac
  done

  if [[ "$mode" != "user" && "$mode" != "system" ]]; then
    echo "[coordctl] --mode 仅支持 user 或 system：$mode" >&2
    exit 2
  fi

  local tpl="$CURRENT_DIR/deploy/deepbot-coordinator-${mode}.service.template"
  if [[ ! -f "$tpl" ]]; then
    echo "[coordctl] 未找到 systemd 模板：$tpl" >&2
    exit 1
  fi

  local rendered
  rendered="$("$NODE_BIN" -e '
    const fs = require("node:fs");
    const [tplPath, root, user, group] = process.argv.slice(1);
    const out = fs.readFileSync(tplPath, "utf8")
      .replaceAll("{{DEPLOY_ROOT}}", root)
      .replaceAll("{{RUN_USER}}", user)
      .replaceAll("{{RUN_GROUP}}", group);
    process.stdout.write(out);
  ' "$tpl" "$DEPLOY_ROOT" "$run_user" "$run_group")"

  if [[ "$install_flag" -eq 0 ]]; then
    printf '%s' "$rendered"
    echo ""
    if [[ "$mode" == "user" ]]; then
      echo "# 安装到用户级 systemd："
      echo "#   $DEPLOY_ROOT/bin/coordctl render-systemd --mode user --install"
      echo "#   systemctl --user daemon-reload && systemctl --user enable --now deepbot-coordinator.service"
      echo "# 注意：普通用户退出堡垒机终端后保持常驻需一次性由管理员执行："
      echo "#   sudo loginctl enable-linger $run_user"
    else
      echo "# 管理员安装系统级 systemd："
      echo "#   $DEPLOY_ROOT/bin/coordctl render-systemd --mode system --user $run_user --group $run_group | sudo tee /etc/systemd/system/deepbot-coordinator.service >/dev/null"
      echo "#   sudo systemctl daemon-reload && sudo systemctl enable --now deepbot-coordinator.service"
    fi
    return 0
  fi

  if [[ "$mode" == "user" ]]; then
    local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$unit_dir"
    local unit_file="$unit_dir/deepbot-coordinator.service"
    printf '%s' "$rendered" > "$unit_file"
    chmod 644 "$unit_file"
    echo "[coordctl] 已写入用户级单元：$unit_file"
    echo "下一步请执行："
    echo "  systemctl --user daemon-reload && systemctl --user enable --now deepbot-coordinator.service"
    echo "若需退出登录后保持常驻，请联系管理员执行一次："
    echo "  sudo loginctl enable-linger $run_user"
  else
    if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
      echo "[coordctl] 安装系统级 systemd 需要 root 权限，请执行：" >&2
      echo "  $DEPLOY_ROOT/bin/coordctl render-systemd --mode system --user $run_user --group $run_group | sudo tee /etc/systemd/system/deepbot-coordinator.service >/dev/null" >&2
      echo "  sudo systemctl daemon-reload && sudo systemctl enable --now deepbot-coordinator.service" >&2
      exit 1
    fi
    local unit_file="/etc/systemd/system/deepbot-coordinator.service"
    printf '%s' "$rendered" > "$unit_file"
    chmod 644 "$unit_file"
    echo "[coordctl] 已写入系统级单元：$unit_file"
    echo "下一步请执行：systemctl daemon-reload && systemctl enable --now deepbot-coordinator.service"
  fi
}

case "$SUBCOMMAND" in
  exec-serve) cmd_exec_serve ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_restart ;;
  status) cmd_status ;;
  health) cmd_health ;;
  logs) cmd_logs ;;
  create-invite) cmd_create_invite ;;
  provision) cmd_provision ;;
  backup) cmd_backup ;;
  verify-db) cmd_verify_db ;;
  rollback) cmd_rollback ;;
  render-systemd) cmd_render_systemd ;;
  *)
    echo "[coordctl] 未知子命令：$SUBCOMMAND" >&2
    print_usage >&2
    exit 2
    ;;
esac
