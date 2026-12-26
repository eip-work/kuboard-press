# 文档 AI 问答服务（doc-qa）

Kuboard 文档站（VitePress）配套的站内 AI 问答服务。

## 架构

- **单容器**：nginx 监听 `80`（唯一入口）同时托管静态文档与反代 `/api/doc-qa`；Node `qa-service` 监听容器内 `127.0.0.1:8000`。
- **进程守护**：`supervisord` 同时管理 nginx 与 qa-service，任一崩溃自动重启；qa-service 挂掉不影响静态文档站（仅 `/api/doc-qa` 返回 502）。
- **本地检索**：构建期把中英文文档切成 chunk 并生成 BM25 索引（`qa-service/data/qa-index.{zh,en}.json`），无向量 / embedding / 外部数据库依赖。
- **模型调用**：通过 OpenAI 兼容的 `/chat/completions` 流式接口（默认 `http://k3s:20129/v1`，模型 `kb-website-qa`）生成回答，前端通过 SSE 接收流式输出。
- **零 npm 依赖**：qa-service 只用 Node 内置模块，Node 22 / 24 均可运行。

```
浏览器 ──▶ nginx :80 ──▶ /           静态文档（/usr/share/nginx/html）
                    └──▶ /api/doc-qa 反代 ──▶ qa-service 127.0.0.1:8000 ──▶ 模型网关
```

## 本地开发

```bash
pnpm install
pnpm qa:index      # 生成 BM25 索引到 qa-service/data/
pnpm qa:serve      # 启动问答服务，默认 127.0.0.1:8000
pnpm docs:dev      # VitePress 开发服务器（已内置 /api/doc-qa 代理到 127.0.0.1:8000）
pnpm qa:test       # 运行 qa-service 单元测试
```

## 构建 / 运行镜像

镜像构建阶段会执行 `pnpm docs:build` 与 `pnpm qa:index`，把静态站与问答索引一起打进镜像；**构建期不需要任何模型密钥**。

```bash
# 构建（GIT_COMMIT 会写入 qa-index-meta.json 的 docsCommit）
cd website
docker build \
  --build-arg GIT_COMMIT=$(git rev-parse --short HEAD) \
  -t kuboard-press-v4:local .

# 运行（映射 80 端口，挂载日志卷）
docker run -d --name kuboard-press-v4 \
  -p 80:80 \
  -v qa-logs:/data/qa-logs \
  -e DOC_QA_LLM_BASE_URL=http://k3s:20129/v1 \
  kuboard-press-v4:local

# 或使用 docker compose（含 build args / 环境变量 / 日志卷）
docker compose up -d --build
```

> 容器内需能解析并访问 `DOC_QA_LLM_BASE_URL` 指向的模型网关（默认 `k3s:20129`）；不同网络环境请修改 base URL 或通过 `extra_hosts` 等方式打通。

## 环境变量

所有变量均可选（有默认值），部署时按需覆盖。`DOC_QA_HOST` 等默认值已写入 Dockerfile，本地开发使用代码内默认值。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DOC_QA_HOST` | `127.0.0.1` | 监听地址；容器内由 nginx 反代，保持回环即可 |
| `DOC_QA_PORT` | `8000` | 监听端口 |
| `DOC_QA_INDEX_PATH` | `website/qa-service/data`（镜像内 `/app/qa-service/data`） | BM25 索引目录（含 `qa-index.zh.json` / `qa-index.en.json` / `qa-index-meta.json`） |
| `DOC_QA_LOG_DIR` | `website/qa-service/data/logs`（镜像内 `/data/qa-logs`） | JSONL 日志目录 |
| `DOC_QA_LOG_RETENTION_DAYS` | `365` | 日志保留天数，启动时清理超期文件 |
| `DOC_QA_TIMEZONE` | `Asia/Shanghai` | 日志按日切分的时区，也用于每日请求上限的日期口径 |
| `DOC_QA_LLM_BASE_URL` | `http://k3s:20129/v1` | 模型网关 base URL（OpenAI 兼容） |
| `DOC_QA_LLM_MODEL` | `kb-website-qa` | 模型名 |
| `DOC_QA_LLM_API_KEY` | 空 | 模型访问密钥；为空时不带 `Authorization` 头。**不要放进前端或镜像**，需要时通过 K8s Secret / 部署环境注入 |
| `DOC_QA_LLM_TEMPERATURE` | `0.15` | 生成温度 |
| `DOC_QA_LLM_MAX_TOKENS` | `2048` | 单次回答最大 token 数 |
| `DOC_QA_REQUEST_TIMEOUT_MS` | `45000` | 单次模型请求超时（毫秒）；nginx 反代超时为 120s |
| `DOC_QA_MIN_SCORE` | `2.0` | BM25 相关性阈值，低于阈值直接返回"无相关文档"不调用模型 |
| `DOC_QA_RATE_LIMIT_PER_MIN` | `20` | 单 IP 每分钟问答请求上限（60s 滑动窗口），超限返回 429 `RATE_LIMITED` |
| `DOC_QA_DAILY_REQUEST_CAP` | `2000` | **全站每日**问答请求总上限（按 `DOC_QA_TIMEZONE` 切日），作为成本兜底；超限返回 429 `DAILY_LIMIT_EXCEEDED` |
| `DOC_QA_MAX_CONCURRENCY` | `8` | 同时进行的问答请求上限，超限返回 503 `BUSY` |

> 每日总请求数达到上限后，当天所有新的提问都会被拒绝，次日自动重置；已接受的请求会写入当天 JSONL 日志，服务重启后从当天日志恢复已用计数。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/doc-qa` | 问答接口，请求体 `{ question, lang?, history?, page? }`，响应为 SSE 流（`meta` → `delta`* → `done`；错误可能为 JSON 或 SSE `error` 事件） |
| `POST` | `/api/doc-qa/feedback` | 回答反馈，请求体 `{ requestId, helpful }`，返回 `{ ok: true }` |
| `GET` | `/api/doc-qa/health` | 健康检查，返回索引信息（`docsCommit` / `generatedAt` / `counts`）、模型配置（不含密钥）与限流参数 |

常见错误码：`400 INVALID_REQUEST` / `413 PAYLOAD_TOO_LARGE` / `429 RATE_LIMITED` / `429 DAILY_LIMIT_EXCEEDED` / `503 BUSY` / `502 UPSTREAM_ERROR`。

## 日志与保留

- 日志写入 `$DOC_QA_LOG_DIR/qa-YYYY-MM-DD.jsonl`（默认 `/data/qa-logs`），每行一条 JSON。
- 默认保留 365 天（`DOC_QA_LOG_RETENTION_DAYS`），服务启动时会清理超期文件。
- 记录包含问题、回答、引用文档、耗时、`ipHash`、`requestId`、模型用量等，用于后续分析与反馈溯源。
- K8s 部署必须把 `/data/qa-logs` 挂到 PVC（见下方清单），否则 Pod 重建后日志会丢失，且当天每日计数无法恢复。
- 每日请求计数从当天日志中的 `type: "qa"` 记录恢复，因此日志卷是计数的唯一事实来源。

## K8s 部署

清单：[`k8s/kuboard-press-v4.yaml`](k8s/kuboard-press-v4.yaml)

```bash
kubectl apply -f qa-service/k8s/kuboard-press-v4.yaml
```

要点与占位符提醒：

- **单副本 Deployment + `strategy: Recreate` + RWO PVC**：日志为每日 JSONL 文件、单写者，滚动更新会短暂中断服务，但能避免 RWO 卷双挂与并发写；同时保证文档与问答索引随同一镜像版本一起更新。
- **占位符**：镜像 tag、PVC `storageClassName` / 容量、模型网关地址 `DOC_QA_LLM_BASE_URL`（`http://k3s:20129/v1` 在集群内可能需换成实际 Service/DNS）、资源名（如生产已有不同的 `kuboard-press-v4` Service/Deployment，请按实际改名避免覆盖）。
- **模型网关连通性**：`DOC_QA_LLM_BASE_URL` 必须从 Pod 内可解析且可达，否则 `/api/doc-qa` 返回 502 `UPSTREAM_ERROR`（静态文档站不受影响）。`DOC_QA_LLM_API_KEY` 可通过 Secret 注入，默认不配置。
- **探针**：readiness/liveness 探测 `GET /`（80 端口），只反映静态站是否可用，不依赖模型网关。
- **故障隔离**：qa-service 进程崩溃由 supervisor 自动重启；期间静态站正常访问，`/api/doc-qa` 由 nginx 返回 502。

## 排查

```bash
# 健康检查（查看索引版本、模型配置、限流参数）
curl -s http://localhost:80/api/doc-qa/health

# 本地（容器内）直查 qa-service
docker exec kuboard-press-v4 curl -s http://127.0.0.1:8000/api/doc-qa/health

# 查看容器日志（supervisor 把 qa/nginx 日志输出到 stdout/stderr）
docker logs -f kuboard-press-v4
kubectl logs deploy/kuboard-press-v4 -f

# 查看问答 JSONL 日志（K8s 挂载 PVC 后）
ls -lh /data/qa-logs/
tail -n 20 /data/qa-logs/qa-$(date +%F).jsonl
```

若 `/api/doc-qa` 返回 502：先看 `docker logs` / `kubectl logs` 中 qa-service 是否因索引缺失或模型网关不可达退出；若静态站正常但问答不可用，检查 `DOC_QA_LLM_BASE_URL` 的 Pod 内连通性（如 `kubectl exec deploy/kuboard-press-v4 -- node -e "fetch('http://...')"`）。
