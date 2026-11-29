# DeepBot Coordinator — Offline Single-Arch (linux/amd64) Reference Dockerfile
# Note: Reproducible offline `docker load` archives are built by
#   pnpm --filter @deepbot/coordinator package:docker -- --version <ver>
# from this exact pinned base image digest and official Node.js LTS v24.22.1.

FROM debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f

ARG COORDINATOR_VERSION=0.1.0
ARG NODE_VERSION=24.22.1

RUN groupadd --gid 10001 --system deepbot \
 && useradd --uid 10001 --gid 10001 --system --home-dir /opt/deepbot-coordinator --shell /usr/sbin/nologin deepbot \
 && mkdir -p /opt/deepbot-coordinator/runtime/bin /opt/deepbot-coordinator/app /data /backups \
 && chown 10001:10001 /data /backups \
 && chmod 0700 /data /backups

COPY runtime/bin/node /opt/deepbot-coordinator/runtime/bin/node
COPY LICENSE-Node /opt/deepbot-coordinator/LICENSE-Node
COPY LICENSE-DeepBot /opt/deepbot-coordinator/LICENSE-DeepBot
COPY release.json /opt/deepbot-coordinator/release.json
COPY app /opt/deepbot-coordinator/app

ENV PATH=/opt/deepbot-coordinator/runtime/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    DEEPBOT_COORDINATOR_DB=/data/coordinator.sqlite \
    DEEPBOT_COORDINATOR_HOST=0.0.0.0 \
    DEEPBOT_COORDINATOR_PORT=8787 \
    DEEPBOT_COORDINATOR_SINGLE_ACCOUNT=1 \
    DEEPBOT_COORDINATOR_RELEASE_VERSION=${COORDINATOR_VERSION}

WORKDIR /opt/deepbot-coordinator/app
USER 10001:10001

EXPOSE 8787/tcp
VOLUME ["/data"]
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD ["/opt/deepbot-coordinator/runtime/bin/node", "/opt/deepbot-coordinator/app/src/cli.ts", "healthcheck", "--host", "127.0.0.1", "--port", "8787", "--timeout-ms", "2500"]

ENTRYPOINT ["/opt/deepbot-coordinator/runtime/bin/node", "/opt/deepbot-coordinator/app/src/cli.ts"]
CMD ["serve"]
