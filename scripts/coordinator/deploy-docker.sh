#!/usr/bin/env bash
set -euo pipefail

# DeepBot Coordinator offline Docker (linux/amd64) installer & upgrader.
# Designed for bastion browser-terminal + file-upload servers (including glibc < 2.28 hosts such as 2.23 / Linux 4.15)
# with Docker Engine (or compatible CLI) pre-installed and zero internet/registry pull access.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASE_JSON="$SCRIPT_DIR/release.json"
DOCKER_BIN="${DEEPBOT_COORDINATOR_DOCKER_BIN:-docker}"

print_usage() {
  cat <<'EOF'
DeepBot Coordinator 离线 Docker 部署与更新脚本 (deploy-docker.sh)

用法：
  ./deploy-docker.sh preflight [--dir <部署目录>]
  ./deploy-docker.sh install   [--dir <部署目录>] [--host <监听IP>] [--port <端口>] [--name <容器名>] [--no-start]
  ./deploy-docker.sh upgrade   [--dir <部署目录>] [--host <宿主机发布IP>] [--port <宿主机端口>] [--allow-same-version] [--no-start]

默认值：
  --dir   ${DEEPBOT_COORDINATOR_HOME:-/opt/deepbot-coordinator} (root) 或 $HOME/deepbot-coordinator (普通用户)
  --host  127.0.0.1
  --port  8787
  --name  deepbot-coordinator
EOF
}

extract_json_field() {
  local key="$1"
  local file="$2"
  sed -n "s/^[[:space:]]*\"$key\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | sed -n '1p'
}

if [[ ! -f "$RELEASE_JSON" ]]; then
  echo "[deploy-docker] 缺少版本元数据：$RELEASE_JSON" >&2
  exit 1
fi

PKG_VERSION="$(extract_json_field version "$RELEASE_JSON")"
PKG_ARCH="$(extract_json_field arch "$RELEASE_JSON")"
PKG_IMAGE_REF="$(extract_json_field imageRef "$RELEASE_JSON")"
PKG_IMAGE_FILE="$(extract_json_field imageFile "$RELEASE_JSON")"
PKG_IMAGE_SHA256="$(extract_json_field imageTarSha256 "$RELEASE_JSON")"
PKG_IMAGE_CONFIG_DIGEST="$(extract_json_field imageConfigDigest "$RELEASE_JSON")"
PKG_NODE_VERSION="$(extract_json_field nodeVersion "$RELEASE_JSON")"

if [[ -z "$PKG_VERSION" || -z "$PKG_IMAGE_REF" || -z "$PKG_IMAGE_FILE" || -z "$PKG_IMAGE_CONFIG_DIGEST" ]]; then
  echo "[deploy-docker] release.json 元数据不完整：$RELEASE_JSON" >&2
  exit 1
fi

if [[ -n "${DEEPBOT_COORDINATOR_HOME:-}" ]]; then
  DEFAULT_DEPLOY_ROOT="$DEEPBOT_COORDINATOR_HOME"
elif [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  DEFAULT_DEPLOY_ROOT="/opt/deepbot-coordinator"
else
  DEFAULT_DEPLOY_ROOT="$HOME/deepbot-coordinator"
fi

SUBCOMMAND=""
DEPLOY_ROOT="$DEFAULT_DEPLOY_ROOT"
LISTEN_HOST="127.0.0.1"
LISTEN_PORT="8787"
SET_HOST=0
SET_PORT=0
CONTAINER_NAME="deepbot-coordinator"
NO_START=0
ALLOW_SAME_VERSION=0

while (($# > 0)); do
  case "$1" in
    preflight|install|upgrade)
      if [[ -n "$SUBCOMMAND" ]]; then
        echo "[deploy-docker] 只能指定一个子命令：$SUBCOMMAND / $1" >&2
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
      SET_HOST=1
      LISTEN_HOST="${2:-}"
      shift 2
      ;;
    --host=*)
      SET_HOST=1
      LISTEN_HOST="${1#*=}"
      shift
      ;;
    --port)
      SET_PORT=1
      LISTEN_PORT="${2:-}"
      shift 2
      ;;
    --port=*)
      SET_PORT=1
      LISTEN_PORT="${1#*=}"
      shift
      ;;
    --name)
      CONTAINER_NAME="${2:-}"
      shift 2
      ;;
    --name=*)
      CONTAINER_NAME="${1#*=}"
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
      echo "[deploy-docker] 未知参数：$1" >&2
      print_usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SUBCOMMAND" ]]; then
  print_usage >&2
  exit 2
fi

if [[ ! "$LISTEN_HOST" =~ ^[0-9a-fA-F:.]+$ || ! "$LISTEN_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || ((10#$LISTEN_PORT > 65535)); then
  echo "无效的宿主机发布 IP 或端口" >&2
  exit 2
fi

if [[ -z "$DEPLOY_ROOT" || "$DEPLOY_ROOT" == *'$'* || "$DEPLOY_ROOT" == *'`'* || "$DEPLOY_ROOT" == *'"'* ]]; then
  echo "[deploy-docker] 部署目录路径无效或不安全：$DEPLOY_ROOT" >&2
  exit 2
fi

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
    x86_64|amd64) host_arch="amd64" ;;
    *)
      echo "[preflight] 本 Docker 离线包仅支持 linux/amd64 (x86_64)，当前机器为：$raw_arch" >&2
      exit 1
      ;;
  esac

  if [[ "$host_arch" != "$PKG_ARCH" ]]; then
    echo "[preflight] 架构不匹配：当前机器为 $raw_arch ($host_arch)，包目标为 $PKG_ARCH" >&2
    exit 1
  fi

  local cmd
  for cmd in tar mkdir cp mv ln chmod readlink rm date sha256sum id; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "[preflight] 缺少基础系统命令：$cmd" >&2
      exit 1
    fi
  done

  if ! command -v "$DOCKER_BIN" >/dev/null 2>&1; then
    echo "[preflight] 未找到容器 CLI：$DOCKER_BIN" >&2
    exit 1
  fi

  local info_line server_os server_arch server_ver api_ver
  if ! info_line="$("$DOCKER_BIN" info --format '{{.OSType}}|{{.Architecture}}|{{.ServerVersion}}' 2>&1)"; then
    echo "[preflight] 无法连接 Docker daemon（请确认 docker 服务运行中且当前用户有权访问 docker.sock）：" >&2
    echo "$info_line" >&2
    exit 1
  fi
  IFS='|' read -r server_os server_arch server_ver <<< "$info_line"
  api_ver="$("$DOCKER_BIN" version --format '{{.Server.APIVersion}}' 2>/dev/null || echo "unknown")"

  if [[ "$server_os" != "linux" ]]; then
    echo "[preflight] 容器守护进程非 Linux 模式：$server_os" >&2
    exit 1
  fi
  case "$server_arch" in
    x86_64|amd64) ;;
    *)
      echo "[preflight] 容器守护进程架构不匹配：$server_arch（要求 amd64/x86_64）" >&2
      exit 1
      ;;
  esac

  local kernel_rel kernel_maj_min host_glibc="unknown"
  kernel_rel="$(uname -r)"
  kernel_maj_min="$(printf '%s\n' "$kernel_rel" | grep -oE '^[0-9]+\.[0-9]+' || true)"
  if command -v ldd >/dev/null 2>&1; then
    host_glibc="$(LC_ALL=C ldd --version 2>&1 | sed -n '1p' | grep -oE '[0-9]+\.[0-9]+' | tail -n 1 || echo "unknown")"
  fi

  if [[ -n "$kernel_maj_min" ]] && ! version_ge "$kernel_maj_min" "4.18"; then
    echo "[preflight] 提示：宿主机内核为 $kernel_rel（宿主 glibc=${host_glibc}）。Node.js v${PKG_NODE_VERSION} Tier 1 官方基线为 kernel>=4.18（BUILDING.md 注记旧内核可能可用，libuv>=3.10）；容器内自带 Debian 12 glibc 2.36，下面将在默认 seccomp 下直接实测自检。"
  fi

  local image_dir="$SCRIPT_DIR/image"
  if [[ ! -f "$image_dir/IMAGE.sha256" || ! -f "$image_dir/$PKG_IMAGE_FILE" ]]; then
    echo "[preflight] 离线镜像文件缺失：$image_dir/$PKG_IMAGE_FILE" >&2
    exit 1
  fi
  if ! (cd "$image_dir" && sha256sum -c IMAGE.sha256 >/dev/null); then
    echo "[preflight] 镜像 tar 包 SHA-256 校验失败：$image_dir/$PKG_IMAGE_FILE" >&2
    exit 1
  fi

  check_writable_target

  echo "[preflight] 正在离线导入镜像（不拉取外网）：$PKG_IMAGE_FILE"
  "$DOCKER_BIN" load -i "$image_dir/$PKG_IMAGE_FILE"

  local inspect_line loaded_id loaded_os loaded_arch
  if ! inspect_line="$("$DOCKER_BIN" image inspect --format '{{.Id}}|{{.Os}}|{{.Architecture}}' "$PKG_IMAGE_REF" 2>&1)"; then
    echo "[preflight] 镜像导入后检查失败：$PKG_IMAGE_REF" >&2
    echo "$inspect_line" >&2
    exit 1
  fi
  IFS='|' read -r loaded_id loaded_os loaded_arch <<< "$inspect_line"
  if [[ "$loaded_os" != "linux" || "$loaded_arch" != "amd64" ]]; then
    echo "[preflight] 镜像平台不匹配：$loaded_os/$loaded_arch" >&2
    exit 1
  fi
  if [[ "$loaded_id" != "$PKG_IMAGE_CONFIG_DIGEST" ]]; then
    echo "[preflight] 警告：已加载镜像 ID ($loaded_id) 与构建清单 ($PKG_IMAGE_CONFIG_DIGEST) 不一致" >&2
    exit 1
  fi

  local selfcheck_err
  if ! selfcheck_err="$("$DOCKER_BIN" run --rm --pull=never --network none \
    --user 10001:10001 \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=64 \
    "$PKG_IMAGE_REF" --help 2>&1 >/dev/null)"; then
    echo "[preflight] 容器内 Coordinator CLI 自检失败（kernel=${kernel_rel}, docker=${server_ver}）：" >&2
    echo "$selfcheck_err" >&2
    exit 1
  fi

  if ! selfcheck_err="$("$DOCKER_BIN" run --rm --pull=never --network none \
    --user 10001:10001 \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop=ALL \
    --security-opt=no-new-privileges:true \
    --pids-limit=64 \
    --entrypoint /opt/deepbot-coordinator/runtime/bin/node \
    "$PKG_IMAGE_REF" \
    -e 'const {DatabaseSync}=require("node:sqlite");const {scryptSync}=require("node:crypto");const d=new DatabaseSync(":memory:");d.exec("CREATE TABLE t(x INT);INSERT INTO t VALUES(1);");if(d.prepare("SELECT x FROM t").get().x!==1)process.exit(1);d.close();scryptSync("pw","salt",16);' 2>&1 >/dev/null)"; then
    echo "[preflight] 容器内 node:sqlite / node:crypto 兼容性自检失败（kernel=${kernel_rel}）：" >&2
    echo "$selfcheck_err" >&2
    exit 1
  fi

  echo "[preflight] 通过：hostArch=${raw_arch}, kernel=${kernel_rel}, hostGlibc=${host_glibc}, docker=${server_ver} (API ${api_ver}), image=${PKG_IMAGE_REF}, node=v${PKG_NODE_VERSION}"
}

swap_symlink_atomic() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.tmp.$$"
  ln -sfn "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

stage_release_metadata_dir() {
  local rel_name="$1"
  local final_dir="$DEPLOY_ROOT/releases/$rel_name"
  local staging_dir="$DEPLOY_ROOT/releases/.staging-${rel_name}-$$"
  rm -rf "$staging_dir"
  mkdir -p "$staging_dir/bin" "$staging_dir/deploy"
  cp -a "$SCRIPT_DIR/release.json" "$staging_dir/release.json"
  cp -a "$SCRIPT_DIR/bin/coordctl-docker.sh" "$staging_dir/bin/coordctl-docker.sh"
  cp -a "$SCRIPT_DIR/deploy/." "$staging_dir/deploy/"
  chmod 755 "$staging_dir/bin/coordctl-docker.sh"
  mv -T "$staging_dir" "$final_dir"
}

do_install() {
  run_preflight

  if [[ -e "$DEPLOY_ROOT/current" ]]; then
    echo "[install] 检测到已有部署（$DEPLOY_ROOT/current）；为避免覆盖现有配置与数据，请改用：./deploy-docker.sh upgrade --dir \"$DEPLOY_ROOT\"" >&2
    exit 1
  fi

  if ! [[ "$LISTEN_PORT" =~ ^[0-9]+$ ]] || ((LISTEN_PORT < 1 || LISTEN_PORT > 65535)); then
    echo "[install] 无效端口：$LISTEN_PORT" >&2
    exit 2
  fi
  if [[ -z "$LISTEN_HOST" || "$LISTEN_HOST" == *'"'* || "$LISTEN_HOST" == *'$'* || "$LISTEN_HOST" == *'`'* ]]; then
    echo "[install] 无效监听地址：$LISTEN_HOST" >&2
    exit 2
  fi
  if [[ ! "$CONTAINER_NAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]; then
    echo "[install] 无效容器名：$CONTAINER_NAME" >&2
    exit 2
  fi
  if "$DOCKER_BIN" container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    echo "[install] 同名容器已存在：$CONTAINER_NAME。如为全新实例请传 --name <新容器名>；如为既有部署请使用 upgrade。" >&2
    exit 1
  fi

  if [[ "$LISTEN_HOST" != "127.0.0.1" && "$LISTEN_HOST" != "::1" ]]; then
    echo "[install] 注意：已将端口发布到非环回地址 ${LISTEN_HOST}:${LISTEN_PORT}。Docker 端口转发会绕过 UFW/INPUT 链，请务必在云安全组或 DOCKER-USER 链限制仅允许反代来源 IP 访问 ${LISTEN_PORT}。" >&2
  fi

  local run_uid=10001
  local run_gid=10001
  mkdir -p "$DEPLOY_ROOT/releases" "$DEPLOY_ROOT/config" "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups" "$DEPLOY_ROOT/bin"
  chmod 700 "$DEPLOY_ROOT/config" "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups"
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    chown 10001:10001 "$DEPLOY_ROOT/data" "$DEPLOY_ROOT/backups"
  else
    run_uid="$(id -u)"
    run_gid="$(id -g)"
  fi

  stage_release_metadata_dir "$PKG_VERSION"

  local env_file="$DEPLOY_ROOT/config/coordinator.env"
  if [[ ! -f "$env_file" ]]; then
    cat > "$env_file" <<EOF
DEEPBOT_COORDINATOR_HOST="$LISTEN_HOST"
DEEPBOT_COORDINATOR_PORT="$LISTEN_PORT"
DEEPBOT_COORDINATOR_SINGLE_ACCOUNT="1"
DEEPBOT_COORDINATOR_CONTAINER_NAME="$CONTAINER_NAME"
DEEPBOT_COORDINATOR_CONTAINER_UID="$run_uid"
DEEPBOT_COORDINATOR_CONTAINER_GID="$run_gid"
DEEPBOT_COORDINATOR_DOCKER_BIN="$DOCKER_BIN"
EOF
    chmod 600 "$env_file"
  fi

  swap_symlink_atomic "releases/$PKG_VERSION" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl-docker.sh" "$DEPLOY_ROOT/bin/coordctl"

  echo "[install] 已完成离线容器镜像导入与部署配置：$PKG_IMAGE_REF -> $DEPLOY_ROOT (container=$CONTAINER_NAME)"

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

do_upgrade() {
  run_preflight

  if [[ ! -e "$DEPLOY_ROOT/current" || ! -f "$DEPLOY_ROOT/config/coordinator.env" ]]; then
    echo "[upgrade] 未检测到现有安装（$DEPLOY_ROOT），请先执行：./deploy-docker.sh install --dir \"$DEPLOY_ROOT\"" >&2
    exit 1
  fi

  set -a
  . "$DEPLOY_ROOT/config/coordinator.env"
  set +a
  DEEPBOT_COORDINATOR_HOST="${DEEPBOT_COORDINATOR_HOST:-127.0.0.1}"
  DEEPBOT_COORDINATOR_PORT="${DEEPBOT_COORDINATOR_PORT:-8787}"
  DEEPBOT_COORDINATOR_SINGLE_ACCOUNT="${DEEPBOT_COORDINATOR_SINGLE_ACCOUNT:-1}"
  DEEPBOT_COORDINATOR_CONTAINER_NAME="${DEEPBOT_COORDINATOR_CONTAINER_NAME:-deepbot-coordinator}"
  DEEPBOT_COORDINATOR_CONTAINER_UID="${DEEPBOT_COORDINATOR_CONTAINER_UID:-10001}"
  DEEPBOT_COORDINATOR_CONTAINER_GID="${DEEPBOT_COORDINATOR_CONTAINER_GID:-10001}"
  DOCKER_BIN="${DEEPBOT_COORDINATOR_DOCKER_BIN:-$DOCKER_BIN}"
  export DEEPBOT_COORDINATOR_HOST DEEPBOT_COORDINATOR_PORT DEEPBOT_COORDINATOR_SINGLE_ACCOUNT \
    DEEPBOT_COORDINATOR_CONTAINER_NAME DEEPBOT_COORDINATOR_CONTAINER_UID DEEPBOT_COORDINATOR_CONTAINER_GID \
    DEEPBOT_COORDINATOR_DOCKER_BIN="$DOCKER_BIN"

  local old_dir old_version old_image old_link_target
  old_dir="$(readlink -f "$DEPLOY_ROOT/current")"
  old_version="$(extract_json_field version "$old_dir/release.json")"
  old_image="$(extract_json_field imageRef "$old_dir/release.json")"
  if [[ -z "$old_image" ]]; then
    echo "[upgrade] 旧版本 release.json 缺少 imageRef：$old_dir/release.json" >&2
    exit 1
  fi
  if ! "$DOCKER_BIN" image inspect "$old_image" >/dev/null 2>&1; then
    echo "[upgrade] 未在本地 Docker 中找到上一版本镜像 $old_image，无法保证失败回退能力，已中止" >&2
    exit 1
  fi
  if [[ "$(dirname "$old_dir")" == "$DEPLOY_ROOT/releases" ]]; then
    old_link_target="releases/$(basename "$old_dir")"
  else
    old_link_target="$old_dir"
  fi

  local target_rel_name="$PKG_VERSION"
  if [[ -e "$DEPLOY_ROOT/releases/$target_rel_name" ]]; then
    if [[ "$ALLOW_SAME_VERSION" -ne 1 ]]; then
      echo "[upgrade] 版本目录已存在（releases/$target_rel_name）。如需同版本覆盖请附加 --allow-same-version" >&2
      exit 1
    fi
    target_rel_name="${PKG_VERSION}-r$(date +%Y%m%d%H%M%S)"
  fi

  local config="$DEPLOY_ROOT/config/coordinator.env" saved_config="" new_config=""
  if (( SET_HOST || SET_PORT )); then
    saved_config="$(mktemp "$DEPLOY_ROOT/config/coordinator.env.before-upgrade.XXXXXXXX")"
    cp -p -- "$config" "$saved_config"
    new_config="$(mktemp "$DEPLOY_ROOT/config/.coordinator.env.XXXXXXXX")"
    cp -p -- "$config" "$new_config"
    # Keep other settings, including comments and any site-specific shell defaults.
    # Last assignments take effect when coordctl sources the file on every restart.
    printf '\n# Host port publication set by upgrade %s\n' "$PKG_VERSION" >> "$new_config"
    if (( SET_HOST )); then printf 'DEEPBOT_COORDINATOR_HOST="%s"\n' "$LISTEN_HOST" >> "$new_config"; fi
    if (( SET_PORT )); then printf 'DEEPBOT_COORDINATOR_PORT="%s"\n' "$LISTEN_PORT" >> "$new_config"; fi
    # Check effective values even if the previous file returns early or sets readonly variables.
    if ! ( . "$new_config" &&
      { (( ! SET_HOST )) || [[ "$DEEPBOT_COORDINATOR_HOST" == "$LISTEN_HOST" ]]; } &&
      { (( ! SET_PORT )) || [[ "$DEEPBOT_COORDINATOR_PORT" == "$LISTEN_PORT" ]]; }); then
      echo "[upgrade] 配置未采用指定发布地址，旧容器仍在运行" >&2
      exit 1
    fi
    echo "[upgrade] 已保存原配置：$saved_config"
  fi
  stage_release_metadata_dir "$target_rel_name"

  "$DEPLOY_ROOT/bin/coordctl" stop

  local db_file="$DEPLOY_ROOT/data/coordinator.sqlite"
  local backup_name="" backup_path="" backup_sha=""
  if [[ -f "$db_file" ]]; then
    mkdir -p "$DEPLOY_ROOT/backups"
    chmod 700 "$DEPLOY_ROOT/backups"
    if [[ "${EUID:-$(id -u)}" -eq 0 && "$DEEPBOT_COORDINATOR_CONTAINER_UID" == "10001" ]]; then
      chown 10001:10001 "$DEPLOY_ROOT/backups"
    fi
    backup_name="coordinator-pre-upgrade-$(date +%Y%m%d-%H%M%S)-from-${old_version}-to-${PKG_VERSION}.sqlite"
    backup_path="$DEPLOY_ROOT/backups/$backup_name"
    local backup_json
    if ! backup_json="$("$DOCKER_BIN" run --rm --pull=never --network none \
      --user "${DEEPBOT_COORDINATOR_CONTAINER_UID}:${DEEPBOT_COORDINATOR_CONTAINER_GID}" \
      --read-only \
      --tmpfs /tmp:rw,noexec,nosuid,size=64m \
      --cap-drop=ALL \
      --security-opt=no-new-privileges:true \
      --pids-limit=64 \
      -v "$DEPLOY_ROOT/data:/data:rw" \
      -v "$DEPLOY_ROOT/backups:/backups:rw" \
      "$old_image" \
      backup --db /data/coordinator.sqlite --out "/backups/$backup_name")"; then
      echo "[upgrade] 升级前数据库一致性备份失败，已中止更新并恢复原版本容器启动" >&2
      "$DEPLOY_ROOT/bin/coordctl" start || true
      exit 1
    fi
    backup_sha="$(printf '%s' "$backup_json" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([a-f0-9]*\)".*/\1/p')"
    if [[ -z "$backup_sha" || ! -f "$backup_path" ]]; then
      echo "[upgrade] 无法读取备份校验结果，已中止更新并恢复原版本容器启动" >&2
      "$DEPLOY_ROOT/bin/coordctl" start || true
      exit 1
    fi
    printf '%s  %s\n' "$backup_sha" "$backup_name" > "${backup_path}.sha256"
    chmod 600 "${backup_path}.sha256"
    printf '%s\n' "$backup_json" > "${backup_path}.meta.json"
    chmod 600 "${backup_path}.meta.json"
    echo "[upgrade] 已完成升级前在线安全备份与完整性校验：$backup_path (sha256=$backup_sha)"
  else
    echo "[upgrade] 提示：当前尚无数据文件（$db_file），跳过升级前备份"
  fi

  local prev_before_upgrade=""
  if [[ -L "$DEPLOY_ROOT/previous" ]]; then
    prev_before_upgrade="$(readlink "$DEPLOY_ROOT/previous" 2>/dev/null || true)"
  fi

  if [[ -n "$new_config" ]] && ! mv -fT -- "$new_config" "$config"; then
    "$DEPLOY_ROOT/bin/coordctl" start
    return 1
  fi

  swap_symlink_atomic "$old_link_target" "$DEPLOY_ROOT/previous"
  swap_symlink_atomic "releases/$target_rel_name" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl-docker.sh" "$DEPLOY_ROOT/bin/coordctl"

  if [[ "$NO_START" -eq 1 ]]; then
    if [[ -f "$db_file" ]]; then
      "$DEPLOY_ROOT/bin/coordctl" verify-db --db "$db_file"
    fi
    echo "[upgrade] 已切换版本：$old_version -> $PKG_VERSION（按 --no-start 未启动容器）"
    return 0
  fi

  local upgrade_ok=0
  "$DOCKER_BIN" rm -f "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1 || true
  if "$DEPLOY_ROOT/bin/coordctl" start; then
    sleep 1
    if "$DEPLOY_ROOT/bin/coordctl" health --expect-release "$PKG_VERSION" >/dev/null 2>&1; then
      upgrade_ok=1
    fi
  fi

  if [[ "$upgrade_ok" -eq 1 ]]; then
    echo "[upgrade] 升级成功：$old_version -> $PKG_VERSION，已保留上一版本镜像 $old_image 与持久数据卷"
    "$DEPLOY_ROOT/bin/coordctl" health --expect-release "$PKG_VERSION"
    return 0
  fi

  echo "[upgrade] 升级失败：新版本 $PKG_VERSION 容器未通过健康检查或启动后退出！" >&2
  if "$DOCKER_BIN" container inspect "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1; then
    echo "--- 失败容器日志尾部 ($DEEPBOT_COORDINATOR_CONTAINER_NAME) ---" >&2
    "$DOCKER_BIN" logs --tail 40 "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >&2 || true
    "$DOCKER_BIN" rm -f "$DEEPBOT_COORDINATOR_CONTAINER_NAME" >/dev/null 2>&1 || true
  fi

  echo "[upgrade] 升级失败：正在自动回退容器镜像至 ${old_version}（${old_image}）；严禁且不会自动回滚权威租约数据库！" >&2
  if [[ -n "$saved_config" ]]; then
    cp -p -- "$saved_config" "$config.restore.$$"
    mv -fT -- "$config.restore.$$" "$config"
  fi
  swap_symlink_atomic "$old_link_target" "$DEPLOY_ROOT/current"
  swap_symlink_atomic "../current/bin/coordctl-docker.sh" "$DEPLOY_ROOT/bin/coordctl"
  if [[ -n "$prev_before_upgrade" ]]; then
    swap_symlink_atomic "$prev_before_upgrade" "$DEPLOY_ROOT/previous"
  else
    rm -f "$DEPLOY_ROOT/previous"
  fi

  if [[ -f "$db_file" ]]; then
    if ! "$DEPLOY_ROOT/bin/coordctl" verify-db --db "$db_file"; then
      echo "[upgrade] 严重告警：现行数据库完整性核验失败！系统已停止且绝不自动覆写陈旧备份。" >&2
      if [[ -n "$backup_path" ]]; then
        echo "[upgrade] 已校验的升级前备份位于：$backup_path (sha256=$backup_sha)" >&2
      fi
      echo "[upgrade] 请人工核查受损原因与远端设备租约后再决定手工恢复。" >&2
      exit 1
    fi
  fi

  if "$DEPLOY_ROOT/bin/coordctl" start; then
    echo "[upgrade] 已自动回退容器镜像并恢复上一版本 ${old_version} 运行；权威数据库保留当前最新状态未回滚。" >&2
    if [[ -n "$backup_path" ]]; then
      echo "[upgrade] 升级前备份留存于：$backup_path" >&2
    fi
  else
    echo "[upgrade] 回退后启动上一版本 ${old_version} 容器仍失败，请检查 docker logs $DEEPBOT_COORDINATOR_CONTAINER_NAME" >&2
  fi
  exit 1
}

case "$SUBCOMMAND" in
  preflight) run_preflight ;;
  install) do_install ;;
  upgrade) do_upgrade ;;
esac
