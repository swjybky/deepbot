#!/usr/bin/env bash
set -euo pipefail

# DeepBot Coordinator Docker target-host control CLI.
# Runs offline using pre-loaded local image (`--pull=never`); requires zero host node/git/curl/sqlite3.

print_usage() {
  cat <<'EOF'
DeepBot Coordinator Docker 服务管理命令 (coordctl)

用法：
  coordctl [--dir <部署目录>] <子命令> [参数]

子命令：
  status                              查看容器状态、当前版本、上一版本、监听地址与健康检查
  start                               以默认安全配置启动持久化容器（--read-only / --cap-drop=ALL / 10001）
  stop [--force]                      优雅停止容器（SIGTERM，最长等待 20s 保护 SQLite WAL）
  restart                             重新读取 coordinator.env 并重建启动容器
  health [--expect-release <版本>]    同时核验容器内与宿主机发布端口 /health
  logs [行数]                         查看容器最近日志（默认 80 行）
  create-invite [--email <邮箱>] [--ttl-hours <小时>]
                                      签发一次性注册邀请码
  provision --email <邮箱> [--password-stdin]
                                      安全初始化唯一账号（默认无回显交互录入或从 stdin 读取）
  backup [--out <路径>]               在线一致性备份 SQLite 并校验完整性与 SHA-256
  verify-db [--db <路径>]             只读校验 SQLite 完整性、外键与元数据表
  rollback                            仅回退容器镜像至 previous（绝不自动回滚权威数据库）
  help                                显示帮助
EOF
}

extract_json_field() {
  local key="$1"
  local file="$2"
  sed -n "s/^[[:space:]]*\"$key\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | sed -n '1p'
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

load_env_file() {
  if [[ -f "$ENV_FILE" ]]; then
    set -a
    . "$ENV_FILE"
    set +a
  fi
  DEEPBOT_COORDINATOR_HOST="${DEEPBOT_COORDINATOR_HOST:-127.0.0.1}"
  DEEPBOT_COORDINATOR_PORT="${DEEPBOT_COORDINATOR_PORT:-8787}"
  DEEPBOT_COORDINATOR_SINGLE_ACCOUNT="${DEEPBOT_COORDINATOR_SINGLE_ACCOUNT:-1}"
  DEEPBOT_COORDINATOR_CONTAINER_NAME="${DEEPBOT_COORDINATOR_CONTAINER_NAME:-deepbot-coordinator}"
  DEEPBOT_COORDINATOR_CONTAINER_UID="${DEEPBOT_COORDINATOR_CONTAINER_UID:-10001}"
  DEEPBOT_COORDINATOR_CONTAINER_GID="${DEEPBOT_COORDINATOR_CONTAINER_GID:-10001}"
  DOCKER_BIN="${DEEPBOT_COORDINATOR_DOCKER_BIN:-docker}"
}

load_release_context() {
  if [[ ! -e "$DEPLOY_ROOT/current" ]]; then
    echo "[coordctl] 未找到 current 链接（$DEPLOY_ROOT/current），请先执行 deploy-docker.sh install" >&2
    exit 1
  fi
  CURRENT_DIR="$(readlink -f "$DEPLOY_ROOT/current")"
  RELEASE_JSON="$CURRENT_DIR/release.json"
  if [[ ! -f "$RELEASE_JSON" ]]; then
    echo "[coordctl] 当前版本目录不完整：$CURRENT_DIR" >&2
    exit 1
  fi
  RELEASE_VERSION="$(extract_json_field version "$RELEASE_JSON")"
  IMAGE_REF="$(extract_json_field imageRef "$RELEASE_JSON")"
  if [[ -z "$RELEASE_VERSION" || -z "$IMAGE_REF" ]]; then
    echo "[coordctl] release.json 缺少 version 或 imageRef：$RELEASE_JSON" >&2
    exit 1
  fi
}

container_exists() {
  "$DOCKER_BIN" container inspect "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1
}

container_running() {
  local state
  state="$("$DOCKER_BIN" container inspect --format '{{.State.Running}}' "$DEEPBOT_COORDINATOR_CONTAINER_NAME" 2>/dev/null || echo "false")"
  [[ "$state" == "true" ]]
}

run_host_healthcheck() {
  local expect_release="${1:-}"
  local probe_host="$DEEPBOT_COORDINATOR_HOST"
  case "$probe_host" in 0.0.0.0) probe_host=127.0.0.1 ;; ::) probe_host=::1 ;; esac
  local args=(healthcheck --host "$probe_host" --port "$DEEPBOT_COORDINATOR_PORT" --timeout-ms 2500)
  if [[ -n "$expect_release" ]]; then
    args+=(--expect-release "$expect_release")
  fi
  "$DOCKER_BIN" run --rm --pull=never --network host \
    --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=64 \
    "$IMAGE_REF" "${args[@]}"
}

check_publication() {
  local actual
  actual="$("$DOCKER_BIN" inspect --format '{{range (index .NetworkSettings.Ports "8787/tcp")}}{{println .HostIp .HostPort}}{{end}}' "$DEEPBOT_COORDINATOR_CONTAINER_NAME")" || return 1
  if ! grep -Fxq -- "$DEEPBOT_COORDINATOR_HOST $DEEPBOT_COORDINATOR_PORT" <<< "$actual"; then
    echo "[coordctl] Docker 实际发布端点与配置不符。要求 $DEEPBOT_COORDINATOR_HOST:$DEEPBOT_COORDINATOR_PORT → 8787/tcp，实际为 ${actual:-未发布}" >&2
    return 1
  fi
  "$DOCKER_BIN" exec "$DEEPBOT_COORDINATOR_CONTAINER_NAME" /opt/deepbot-coordinator/runtime/bin/node -e '
    const rows = require("node:fs").readFileSync("/proc/net/tcp", "utf8").trim().split("\n");
    if (!rows.some(row => { const f = row.trim().split(/\s+/); return f[1] === "00000000:2253" && f[3] === "0A"; })) {
      console.error("容器内缺少 0.0.0.0:8787 的 IPv4 LISTEN 套接字");
      process.exit(1);
    }'
}

run_container_healthcheck() {
  local expect_release="${1:-}"
  local args=(healthcheck --host 127.0.0.1 --port 8787 --timeout-ms 2500)
  if [[ -n "$expect_release" ]]; then
    args+=(--expect-release "$expect_release")
  fi
  "$DOCKER_BIN" exec "$DEEPBOT_COORDINATOR_CONTAINER_NAME" \
    /opt/deepbot-coordinator/runtime/bin/node /opt/deepbot-coordinator/app/src/cli.ts "${args[@]}"
}

wait_for_health() {
  local expect_release="${1:-}"
  local max_tries=48
  local i=0
  while ((i < max_tries)); do
    if ! container_running; then
      return 1
    fi
    if run_container_healthcheck "$expect_release" >/dev/null 2>&1; then
      if run_host_healthcheck "$expect_release" >/dev/null 2>&1 && check_publication; then
        return 0
      fi
    fi
    sleep 0.25 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  return 1
}

cmd_start() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups"
  chmod 700 "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups"
  if [[ "${EUID:-$(id -u)}" -eq 0 && "$DEEPBOT_COORDINATOR_CONTAINER_UID" == "10001" ]]; then
    chown 10001:10001 "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups"
  fi

  if container_running; then
    echo "[coordctl] 容器已在运行（$DEEPBOT_COORDINATOR_CONTAINER_NAME），正在复核健康状态..."
    check_publication
    run_host_healthcheck "$RELEASE_VERSION"
    return 0
  fi

  if ! "$DOCKER_BIN" image inspect "$IMAGE_REF" >/dev/null 2>&1; then
    echo "[coordctl] 本地未找到镜像：$IMAGE_REF，请重新执行 ./deploy-docker.sh preflight" >&2
    exit 1
  fi

  if container_exists; then
    "$DOCKER_BIN" rm -f "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1 || true
  fi

  "$DOCKER_BIN" run -d --pull=never \
    --name "$DEEPBOT_COORDINATOR_CONTAINER_NAME" \
    --restart unless-stopped \
    --init \
    --stop-signal SIGTERM \
    --stop-timeout 20 \
    --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=256 \
    --log-driver json-file \
    --log-opt max-size=10m \
    --log-opt max-file=5 \
    -p "${DEEPBOT_COORDINATOR_HOST}:${DEEPBOT_COORDINATOR_PORT}:8787" \
    -v "$DEPLOY_ROOT/data:/data:rw" \
    -e "DEEPBOT_COORDINATOR_DB=/data/coordinator.sqlite" \
    -e "DEEPBOT_COORDINATOR_HOST=0.0.0.0" \
    -e "DEEPBOT_COORDINATOR_PORT=8787" \
    -e "DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=${DEEPBOT_COORDINATOR_SINGLE_ACCOUNT}" \
    -e "DEEPBOT_COORDINATOR_RELEASE_VERSION=${RELEASE_VERSION}" \
    "$IMAGE_REF" serve >/dev/null

  if ! wait_for_health "$RELEASE_VERSION"; then
    echo "[coordctl] 容器启动失败或未通过健康检查 ($DEEPBOT_COORDINATOR_CONTAINER_NAME)" >&2
    if container_exists; then
      echo "--- 容器日志尾部 ($DEEPBOT_COORDINATOR_CONTAINER_NAME) ---" >&2
      "$DOCKER_BIN" logs --tail 30 "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >&2 || true
      "$DOCKER_BIN" rm -f "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1 || true
    fi
    exit 1
  fi

  sleep 0.5 2>/dev/null || sleep 1
  if ! container_running; then
    echo "[coordctl] 容器在健康检查后意外退出 ($DEEPBOT_COORDINATOR_CONTAINER_NAME)" >&2
    "$DOCKER_BIN" logs --tail 30 "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >&2 || true
    exit 1
  fi

  local health_json
  health_json="$(run_host_healthcheck "$RELEASE_VERSION")"
  echo "[coordctl] 已启动 DeepBot Coordinator 容器 (name=$DEEPBOT_COORDINATOR_CONTAINER_NAME, image=$IMAGE_REF, listen=${DEEPBOT_COORDINATOR_HOST}:${DEEPBOT_COORDINATOR_PORT})"
  echo "$health_json"
}

cmd_stop() {
  local force=0
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    local arg="${SUB_ARGS[$i]}"
    if [[ "$arg" == "--force" ]]; then
      force=1
    else
      echo "[coordctl] stop 未知参数：$arg" >&2
      exit 2
    fi
    i=$((i + 1))
  done

  load_env_file
  if ! container_exists; then
    echo "[coordctl] 容器当前不存在或未创建：$DEEPBOT_COORDINATOR_CONTAINER_NAME"
    return 0
  fi

  if ! container_running; then
    echo "[coordctl] 容器当前处于已停止状态：$DEEPBOT_COORDINATOR_CONTAINER_NAME"
    return 0
  fi

  if "$DOCKER_BIN" stop --time 20 "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1; then
    echo "[coordctl] 容器已优雅停止：$DEEPBOT_COORDINATOR_CONTAINER_NAME"
    return 0
  fi

  if [[ "$force" -eq 1 ]]; then
    "$DOCKER_BIN" kill "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1 || true
    echo "[coordctl] 容器已强制终止：$DEEPBOT_COORDINATOR_CONTAINER_NAME"
    return 0
  fi

  echo "[coordctl] 容器在 20s 内未优雅退出，拒绝强杀以保护 SQLite WAL；请查看日志或显式加 --force" >&2
  exit 1
}

cmd_restart() {
  load_env_file
  cmd_stop
  cmd_start
}

cmd_status() {
  load_env_file
  load_release_context
  local c_state="absent" c_health="none" c_pid="none" prev_ver="none" prev_img="none" health_status="unreachable"
  if container_exists; then
    c_state="$("$DOCKER_BIN" container inspect --format '{{.State.Status}}' "$DEEPBOT_COORDINATOR_CONTAINER_NAME" 2>/dev/null || echo "unknown")"
    c_pid="$("$DOCKER_BIN" container inspect --format '{{.State.Pid}}' "$DEEPBOT_COORDINATOR_CONTAINER_NAME" 2>/dev/null || echo "unknown")"
    c_health="$("$DOCKER_BIN" container inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$DEEPBOT_COORDINATOR_CONTAINER_NAME" 2>/dev/null || echo "none")"
  fi
  if [[ -e "$DEPLOY_ROOT/previous" ]]; then
    local prev_dir
    prev_dir="$(readlink -f "$DEPLOY_ROOT/previous" 2>/dev/null || true)"
    if [[ -n "$prev_dir" && -f "$prev_dir/release.json" ]]; then
      prev_ver="$(extract_json_field version "$prev_dir/release.json")"
      prev_img="$(extract_json_field imageRef "$prev_dir/release.json")"
    fi
  fi
  if container_running; then
    if health_json="$(run_host_healthcheck 2>/dev/null)"; then
      health_status="$health_json"
    fi
  fi

  printf 'deployRoot: %s\n' "$DEPLOY_ROOT"
  printf 'currentRelease: %s (%s)\n' "$RELEASE_VERSION" "$CURRENT_DIR"
  printf 'currentImage: %s\n' "$IMAGE_REF"
  printf 'previousRelease: %s (%s)\n' "$prev_ver" "$prev_img"
  printf 'containerName: %s\n' "$DEEPBOT_COORDINATOR_CONTAINER_NAME"
  printf 'containerState: %s (health=%s, pid=%s)\n' "$c_state" "$c_health" "$c_pid"
  printf 'listen: %s:%s\n' "$DEEPBOT_COORDINATOR_HOST" "$DEEPBOT_COORDINATOR_PORT"
  printf 'dataDir: %s/data\n' "$DEPLOY_ROOT"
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
  container_running || { echo '[coordctl] 目标容器未运行' >&2; return 1; }
  check_publication
  run_container_healthcheck "$expect_release" >/dev/null
  run_host_healthcheck "$expect_release"
}

cmd_logs() {
  load_env_file
  local lines="${SUB_ARGS[1]:-80}"
  if ! [[ "$lines" =~ ^[0-9]+$ ]]; then
    echo "[coordctl] logs 行数必须为正整数：$lines" >&2
    exit 2
  fi
  if container_exists; then
    "$DOCKER_BIN" logs --tail "$lines" "$DEEPBOT_COORDINATOR_CONTAINER_NAME"
  else
    echo "[coordctl] 容器尚未创建：$DEEPBOT_COORDINATOR_CONTAINER_NAME" >&2
    exit 1
  fi
}

run_cli_with_data_mount() {
  "$DOCKER_BIN" run --rm --pull=never --network none \
    --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=64 \
    -v "$DEPLOY_ROOT/data:/data:rw" \
    -e "DEEPBOT_COORDINATOR_DB=/data/coordinator.sqlite" \
    -e "DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=${DEEPBOT_COORDINATOR_SINGLE_ACCOUNT}" \
    "$IMAGE_REF" "$@"
}

cmd_create_invite() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/data"
  chmod 700 "$DEPLOY_ROOT/data"
  if [[ "${EUID:-$(id -u)}" -eq 0 && "$DEEPBOT_COORDINATOR_CONTAINER_UID" == "10001" ]]; then
    chown 10001:10001 "$DEPLOY_ROOT/data"
  fi
  local extra=()
  if ((${#SUB_ARGS[@]} > 1)); then
    extra=("${SUB_ARGS[@]:1}")
  fi
  if container_running; then
    "$DOCKER_BIN" exec "$DEEPBOT_COORDINATOR_CONTAINER_NAME" \
      /opt/deepbot-coordinator/runtime/bin/node /opt/deepbot-coordinator/app/src/cli.ts \
      create-invite --db /data/coordinator.sqlite ${extra[@]+"${extra[@]}"}
  else
    run_cli_with_data_mount create-invite --db /data/coordinator.sqlite ${extra[@]+"${extra[@]}"}
  fi
}

cmd_provision() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/data"
  chmod 700 "$DEPLOY_ROOT/data"
  if [[ "${EUID:-$(id -u)}" -eq 0 && "$DEEPBOT_COORDINATOR_CONTAINER_UID" == "10001" ]]; then
    chown 10001:10001 "$DEPLOY_ROOT/data"
  fi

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
        echo "[coordctl] 出于堡垒机与容器参数安全考虑，禁止通过命令行传入 --password；请省略口令进行无回显交互输入，或使用 --password-stdin" >&2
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

  local run_provision_cmd
  run_provision_cmd() {
    if container_running; then
      "$DOCKER_BIN" exec -i "$DEEPBOT_COORDINATOR_CONTAINER_NAME" \
        /opt/deepbot-coordinator/runtime/bin/node /opt/deepbot-coordinator/app/src/cli.ts \
        provision --db /data/coordinator.sqlite --email "$email" --password-stdin
    else
      "$DOCKER_BIN" run --rm -i --pull=never --network none \
        --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
        --read-only \
        --tmpfs /tmp:rw,noexec,nosuid,size=64m \
        --cap-drop=ALL \
        --security-opt=no-new-privileges:true \
        --pids-limit=64 \
        -v "$DEPLOY_ROOT/data:/data:rw" \
        -e "DEEPBOT_COORDINATOR_DB=/data/coordinator.sqlite" \
        -e "DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=${DEEPBOT_COORDINATOR_SINGLE_ACCOUNT}" \
        "$IMAGE_REF" provision --db /data/coordinator.sqlite --email "$email" --password-stdin
    fi
  }

  if [[ "$use_stdin" -eq 1 ]]; then
    run_provision_cmd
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

  printf '%s\n' "$pw1" | run_provision_cmd
  pw1=""
  pw2=""
}

normalize_host_path() {
  local raw="$1"
  if [[ "$raw" == /* ]]; then
    printf '%s\n' "$raw"
  else
    printf '%s/%s\n' "$(pwd -P)" "$raw"
  fi
}

cmd_backup() {
  load_env_file
  load_release_context
  mkdir -p "$DEPLOY_ROOT/backups"
  chmod 700 "$DEPLOY_ROOT/backups"
  if [[ "${EUID:-$(id -u)}" -eq 0 && "$DEEPBOT_COORDINATOR_CONTAINER_UID" == "10001" ]]; then
    chown 10001:10001 "$DEPLOY_ROOT/backups"
  fi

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
  else
    out_path="$(normalize_host_path "$out_path")"
    mkdir -p "$(dirname "$out_path")"
    if [[ "${EUID:-$(id -u)}" -eq 0 && "$DEEPBOT_COORDINATOR_CONTAINER_UID" == "10001" ]]; then
      chown 10001:10001 "$(dirname "$out_path")"
    fi
  fi

  local out_dir out_base backup_json sha_val
  out_dir="$(cd "$(dirname "$out_path")" && pwd -P)"
  out_base="$(basename "$out_path")"
  out_path="$out_dir/$out_base"

  backup_json="$("$DOCKER_BIN" run --rm --pull=never --network none \
    --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=64 \
    -v "$DEPLOY_ROOT/data:/data:rw" \
    -v "$out_dir:/backup-out:rw" \
    "$IMAGE_REF" \
    backup --db /data/coordinator.sqlite --out "/backup-out/$out_base")"

  sha_val="$(printf '%s' "$backup_json" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([a-f0-9]*\)".*/\1/p')"
  if [[ -z "$sha_val" ]]; then
    echo "[coordctl] 备份输出缺少 sha256：$backup_json" >&2
    exit 1
  fi
  printf '%s  %s\n' "$sha_val" "$out_base" > "${out_path}.sha256"
  chmod 600 "${out_path}.sha256"
  printf '%s\n' "$backup_json" > "${out_path}.meta.json"
  chmod 600 "${out_path}.meta.json"
  printf '%s\n' "$backup_json"
}

cmd_verify_db() {
  load_env_file
  load_release_context
  local target_db="$DEPLOY_ROOT/data/coordinator.sqlite"
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --db)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --db 缺少路径参数" >&2
          exit 2
        fi
        target_db="$(normalize_host_path "${SUB_ARGS[$((i + 1))]}")"
        i=$((i + 2))
        ;;
      *)
        echo "[coordctl] verify-db 未知参数：${SUB_ARGS[$i]}" >&2
        exit 2
        ;;
    esac
  done

  if [[ ! -f "$target_db" ]]; then
    echo "[coordctl] 数据库文件不存在：$target_db" >&2
    exit 1
  fi
  local db_dir db_base
  db_dir="$(cd "$(dirname "$target_db")" && pwd -P)"
  db_base="$(basename "$target_db")"

  "$DOCKER_BIN" run --rm --pull=never --network none \
    --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=64 \
    -v "$db_dir:/dbdir:rw" \
    "$IMAGE_REF" \
    verify-db --db "/dbdir/$db_base"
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
  local target_json="$target_dir/release.json"
  if [[ ! -f "$target_json" || ! -f "$target_dir/bin/coordctl-docker.sh" ]]; then
    echo "[coordctl] previous 版本目录不完整：$target_dir" >&2
    exit 1
  fi
  local target_ver target_image
  target_ver="$(extract_json_field version "$target_json")"
  target_image="$(extract_json_field imageRef "$target_json")"
  if ! "$DOCKER_BIN" image inspect "$target_image" >/dev/null 2>&1; then
    echo "[coordctl] 本地未找到上一版本镜像 $target_image，无法回退" >&2
    exit 1
  fi

  echo "[coordctl] 仅回退容器镜像版本（${RELEASE_VERSION} -> ${target_ver}），绝不自动回滚权威租约数据库！"

  cmd_stop

  local db_file="$DEPLOY_ROOT/data/coordinator.sqlite"
  if [[ -f "$db_file" ]]; then
    if ! "$DOCKER_BIN" run --rm --pull=never --network none \
      --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
      --read-only \
      --tmpfs /tmp:rw,noexec,nosuid,size=64m \
      --cap-drop=ALL \
      --security-opt=no-new-privileges:true \
      --pids-limit=64 \
      -v "$DEPLOY_ROOT/data:/data:rw" \
      "$target_image" \
      verify-db --db /data/coordinator.sqlite; then
      echo "[coordctl] 现行数据库完整性核验失败，已拒绝启动！请先手工检查 $db_file 与 $DEPLOY_ROOT/backups/ 下的校验文件" >&2
      exit 1
    fi
  fi

  local cur_link_target target_link_target
  cur_link_target="$(release_link_target "$CURRENT_DIR")"
  target_link_target="$(release_link_target "$target_dir")"
  swap_symlink_atomic "$cur_link_target" "$DEPLOY_ROOT/previous"
  swap_symlink_atomic "$target_link_target" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl-docker.sh" "$DEPLOY_ROOT/bin/coordctl"

  "$DEPLOY_ROOT/bin/coordctl" start
  echo "[coordctl] 已完成容器镜像版本回退：$target_ver（权威数据库保持原样未回滚）"
}

case "$SUBCOMMAND" in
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
  *)
    echo "[coordctl] 未知子命令：$SUBCOMMAND" >&2
    print_usage >&2
    exit 2
    ;;
esac
