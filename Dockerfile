# 基础镜像与 npm 源均可通过 ARG 覆盖：
#   默认使用 Docker Hub 与官方 npm registry；离线/受限环境可传镜像代理或内网源参数。
# GIT_COMMIT 用于把文档提交号写入 QA 索引元信息（qa-index-meta.json）。
ARG NODE_IMAGE=node:22-alpine
ARG NGINX_IMAGE=nginx:alpine
ARG NPM_REGISTRY=https://registry.npmjs.org/

FROM ${NODE_IMAGE} AS build
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=${GIT_COMMIT}
WORKDIR /app
RUN apk add --no-cache git
RUN npm install -g pnpm@11.27.0 --registry=${NPM_REGISTRY} --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile --registry=${NPM_REGISTRY}
COPY docs ./docs
COPY qa-service ./qa-service
RUN pnpm docs:build
RUN pnpm qa:index

FROM ${NGINX_IMAGE}
# 同一容器内运行 nginx（80，唯一入口）+ node qa-service（127.0.0.1:8000），
# 由 supervisor 守护两个进程：qa-service 崩溃自动重启，且其故障不影响静态站。
RUN apk add --no-cache nodejs supervisor

COPY --from=build /app/docs/.vitepress/dist /usr/share/nginx/html
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/supervisord.conf /etc/supervisord.conf
COPY --from=build /app/qa-service/src /app/qa-service/src
COPY --from=build /app/qa-service/data /app/qa-service/data

# 运行期默认值（均可由 docker compose / K8s / docker run 覆盖）
ENV DOC_QA_HOST=127.0.0.1 \
    DOC_QA_PORT=8000 \
    DOC_QA_INDEX_PATH=/app/qa-service/data \
    DOC_QA_LOG_DIR=/data/qa-logs \
    DOC_QA_LOG_RETENTION_DAYS=365 \
    DOC_QA_TIMEZONE=Asia/Shanghai \
    DOC_QA_LLM_BASE_URL=http://k3s:20129/v1 \
    DOC_QA_LLM_MODEL=kb-website-qa \
    DOC_QA_DAILY_REQUEST_CAP=2000 \
    DOC_QA_RATE_LIMIT_PER_MIN=20 \
    DOC_QA_MAX_CONCURRENCY=8

VOLUME ["/data/qa-logs"]
EXPOSE 80

# 保留 nginx 镜像默认 ENTRYPOINT（/docker-entrypoint.sh）：
# 它执行完 /docker-entrypoint.d 下的初始化脚本后会 exec "$@"，即启动 supervisord。
# supervisord 再分别拉起 nginx 与 node qa-service。
CMD ["/usr/bin/supervisord", "-c", "/etc/supervisord.conf"]
