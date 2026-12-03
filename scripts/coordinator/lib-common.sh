# Shared shell helpers for DeepBot Coordinator deploy & coordctl scripts.
# Sourced by deploy.sh, deploy-docker.sh, coordctl.sh, and coordctl-docker.sh.

extract_json_field() {
  local key="$1"
  local file="$2"
  sed -n "s/^[[:space:]]*\"$key\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | sed -n '1p'
}

normalize_target_dir() {
  local raw="$1"
  if [[ "$raw" == /* ]]; then
    printf '%s\n' "${raw%/}"
  else
    printf '%s/%s\n' "$(pwd -P)" "${raw%/}"
  fi
}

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

resolve_deploy_root() {
  local caller_script="${1:-${BASH_SOURCE[1]:-${BASH_SOURCE[0]}}}"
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
  script_dir="$(cd "$(dirname "$caller_script")" && pwd)"
  if [[ "$(basename "$script_dir")" == "bin" ]]; then
    local parent_dir
    parent_dir="$(cd "$script_dir/.." && pwd)"
    if [[ -e "$parent_dir/current" || -d "$parent_dir/config" || -d "$parent_dir/releases" ]]; then
      printf '%s\n' "$parent_dir"
      return 0
    fi
  fi
  local real_script
  real_script="$(readlink -f "$caller_script")"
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

parse_provision_args() {
  PROVISION_EMAIL=""
  PROVISION_USE_STDIN=0
  local i=1
  while ((i < ${#SUB_ARGS[@]})); do
    case "${SUB_ARGS[$i]}" in
      --email)
        if ((i + 1 >= ${#SUB_ARGS[@]})); then
          echo "[coordctl] --email 缺少参数值" >&2
          exit 2
        fi
        PROVISION_EMAIL="${SUB_ARGS[$((i + 1))]}"
        i=$((i + 2))
        ;;
      --password-stdin)
        PROVISION_USE_STDIN=1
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
  if [[ -z "$PROVISION_EMAIL" ]]; then
    echo "[coordctl] 用法：coordctl provision --email <邮箱> [--password-stdin]" >&2
    exit 2
  fi
}

run_provision_with_password() {
  local runner="$1"
  if [[ "$PROVISION_USE_STDIN" -eq 1 ]]; then
    "$runner"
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

  printf '%s\n' "$pw1" | "$runner"
  pw1=""
  pw2=""
}
