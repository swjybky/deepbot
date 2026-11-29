# 在堡垒机升级已有 DeepBot 中继

适用于已经使用 Docker 的 x86_64 Linux 服务器。保留原域名、账号、设备和部署目录 `/opt/deepbot-coordinator`。新版 PC 和现有 Android APK 共用这个域名。升级会短暂停止协调服务，在线 PC 随后自动重连。

## 1. 上传并校验

从本次交付的 **coordinator** 目录上传 Docker 压缩包和同目录的 `SHA256SUMS`。在堡垒机网页上传到服务器的 `/root/upload`。打开服务器的 root 终端，执行下列命令。同一个 shell 继续执行后续步骤。

```bash
set -e
cd /root/upload
sha256sum -c SHA256SUMS
BUNDLE=$(awk '$2 ~ /^deepbot-coordinator-[0-9A-Za-z.-]+-docker-linux-amd64\.tar\.gz$/ {print $2}' SHA256SUMS)
test -f "$BUNDLE"
PKG=${BUNDLE%.tar.gz}
VERSION=${PKG#deepbot-coordinator-}
VERSION=${VERSION%-docker-linux-amd64}
tar -xzf "$BUNDLE"
cd "$PKG"
ROOT=/opt/deepbot-coordinator
test -L "$ROOT/current"
test -s "$ROOT/config/coordinator.env"
readlink "$ROOT/current"
./deploy-docker.sh preflight --dir "$ROOT"
```

看到压缩包校验 `OK`，并且 preflight 成功导入及运行镜像，才继续。保留屏幕上原来的 current 目标，现场可能是 `releases/0.1.0-r20261127144413`。preflight 会用服务器自己的内核、Docker 和 seccomp 运行镜像自检，宿主机无需安装 Node 或更换 glibc。

## 2. 备份并明确发布地址

这台服务器需要从现有网关访问宿主机的 8787 端口。Docker 发布端口可能绕过宿主机 INPUT/UFW。先在现有安全组、网关或 DOCKER-USER 转发规则中确认可达来源符合现场要求。将原域名继续映射至**网关能访问的服务器地址**及 8787 端口。`0.0.0.0` 表示监听所有 IPv4 接口，网关的上游目的地址填实际服务器 IP 或原先可达的名称。

```bash
"$ROOT/bin/coordctl" backup
./deploy-docker.sh upgrade --dir "$ROOT" --host 0.0.0.0 --port 8787
"$ROOT/bin/coordctl" health --expect-release "$VERSION"
```

升级会保存原配置到 `config/coordinator.env.before-upgrade.*`，对停机 SQLite 做一致性备份，并把明确传入的发布参数写入有效配置。重新启动容器时仍会读取这两个值。镜像启动或健康核验失败时，升级脚本尝试还原原配置和旧镜像。持久数据位于 `$ROOT/data`，备份及摘要在 `$ROOT/backups`。

## 3. 核对容器监听、宿主机映射和域名

```bash
NAME=$( . "$ROOT/config/coordinator.env"; printf '%s' "${DEEPBOT_COORDINATOR_CONTAINER_NAME:-deepbot-coordinator}" )
docker exec "$NAME" awk '$2=="00000000:2253" && $4=="0A"{print "LISTEN 0.0.0.0:8787"; found=1} END{exit !found}' /proc/net/tcp
docker port "$NAME" 8787/tcp | grep -Fx '0.0.0.0:8787'
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}} -> {{.Destination}}{{end}}{{end}}' "$NAME"
```

三项应分别显示容器内 `LISTEN 0.0.0.0:8787`、Docker 实际发布 `0.0.0.0:8787`、`/opt/deepbot-coordinator/data -> /data`。第一项检查 Linux TCP 套接字，第二项检查正在运行的容器。配置文件里写有地址，只能证明已保存设置。

在手机实际使用的网络上用浏览器打开 `https://现有域名/health`，检查 JSON 中 `ok` 为 true、`releaseVersion` 是本次版本、`version` 为 1。要同时核对 HTTP 和 WebSocket 路由，可在能访问该域名的服务器终端继续执行以下命令。输入根域名，例如 `https://relay.example.org`。

```bash
read -r -p '现有中继 HTTPS 根地址：' ORIGIN
IMAGE=$(docker inspect --format '{{.Config.Image}}' "$NAME")
docker run --rm -i --pull=never --network host --read-only --cap-drop=ALL \
  --entrypoint /opt/deepbot-coordinator/runtime/bin/node "$IMAGE" --input-type=module - "$ORIGIN" "$VERSION" < check-gateway.mjs
```

探针核对 HTTPS 证书、发布版本、设备挑战与票据接口。空挑战请求返回 `400 MISSING_FIELD`，无凭据申请票据返回 `401 UNAUTHORIZED`。不带票据的 WS Upgrade 请求返回 401 或 403。

1. 在手机和 PC 输入同一服务地址、邮箱、口令并登录。PC 的「已绑定设备」出现 Android 手机，手机首页出现在线电脑的 Bot。
2. 在测试 Bot 双向发送文本，分别在另一端核对收到推送。断开再恢复网络，核对原会话继续更新。
3. 点开远端原图，核对网关的 `/ws/v1/control` 和 `/ws/v1/bulk` 请求均出现 101。日志仅记录路径和状态，遮盖查询串、授权头和消息正文。

## 定位故障

| 观察结果 | 下一处检查 |
| --- | --- |
| preflight 失败 | 读失败行，核对包摘要、x86_64、Docker 服务及默认 seccomp。保留运行中的旧版。 |
| Docker 显示 127.0.0.1 或其它端口 | 核对本次执行的是解包目录里的新版 upgrade 命令，两个参数都已明确传入。核对 current、容器名和上面的实际映射。相同包需重新升级时，确认当前版本后，使用同一命令并追加 `--allow-same-version`。 |
| 本机 health 成功，域名超时或 502 | 从现有网关所在网络请求服务器可达 IP 的 `/health`，先核对路由、来源放行和 8787。能直达后再核对域名解析、TLS 和现有上游目标。 |
| 域名返回 HTML、404、跳转或旧版本 | 核对当前域名、路径重写、缓存及各上游。保持 `/health`、`/api/v1/*`、`/ws/v1/control`、`/ws/v1/bulk` 原路径。 |
| health 正确，登录或远端详情失败 | 核对账号挑战响应、设备签名、票据接口及归属电脑版本与在线状态。检查现有网关透传 Authorization、请求体、响应和 WebSocket Upgrade。 |
| 简单 HTTP 成功，WS 或图片失败 | 在现有反代核对两条 WS 路由的 HTTP/1.1 Upgrade、Connection、查询参数及空闲超时。用有效客户端看 101；只有 control 成功时单独核对 bulk 路由。 |

## 回退并保留最新数据

确认旧镜像仍在、previous 指向目标版本后执行。此步骤会短暂停机；按需安排到维护时段。

```bash
readlink "$ROOT/previous"
"$ROOT/bin/coordctl" backup
"$ROOT/bin/coordctl" rollback
readlink "$ROOT/current"
"$ROOT/bin/coordctl" verify-db
"$ROOT/bin/coordctl" health
docker port "$NAME" 8787/tcp
```

手动回退沿用已生效的 `0.0.0.0:8787` 和现行 SQLite，核对旧版健康和原有 PC 数据。回退后重新核对账号挑战、票据及两条中继通道。旧版本可能重新启用旧配对入口。保留 releases、镜像、配置备份、data 和 backups。若数据库自身损坏，先停服务、保全当前数据目录（含 WAL、SHM）和配置，再在副本上执行 `sha256sum -c` 及 `coordctl verify-db --db 备份文件`。还原旧数据库可能丢失新账号授权或回拨设备租约，需核对停机后的变更再决定恢复点。
