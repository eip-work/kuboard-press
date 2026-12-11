---
description: 推理服务指标：为 vLLM / SGLang 的 /metrics 装 ServiceMonitor，在算力（GPU）页与工作负载详情读取排队深度、等待数、KV cache 与 P99 延迟；含指标名差异与「未接入」的判定
---

# 推理服务指标

GPU 利用率只回答「卡忙不忙」，回答不了运维最常问的三件事：**现在多少请求在算、多少在等、KV cache 满了没有、是不是变慢了**。这三件事来自推理服务自己暴露的指标（vLLM / SGLang 的 `/metrics`），经集群内的 Prometheus 抓取后，Kuboard 在 **算力（GPU）页**与**工作负载详情**里直接展示。

Kuboard **只读**这些指标：不代装 Prometheus、不代装 exporter、也不写任何东西到你的推理服务。你需要做的只有一件事 —— 让 Prometheus 抓到 `/metrics`（通常是装一个 ServiceMonitor）。**装好就有，没装就显示「未接入」**，没有开关可配。

## 前提

1. 集群里有可用的 **Prometheus**（Kuboard 会自动发现 kube-prometheus-stack 的标准 Service；命名特殊时可在 **设置 → 系统设置 → MCP Server → Prometheus 工具** 里按集群指定 `labelSelector` / `serviceName`）；
2. 推理服务在容器端口上暴露 **`/metrics`**（vLLM 默认 `8000`，SGLang 默认 `30000`，与 Kuboard 模型服务模板生成的容器端口一致）；
3. 给这个端口创建 **ServiceMonitor**（或等价抓取配置），让 Prometheus 定期抓取。

::: tip 指标是「按命名空间」读的
Kuboard 用 Prometheus 样本上的 `namespace` 标签聚合读数（kube-prometheus-stack 默认会给抓取目标打上该标签），因此不依赖 Pod 级标签：只要 ServiceMonitor 选中了某个命名空间里的推理服务，该命名空间就有数据。
:::

## 安装 ServiceMonitor

下面两份示例与 Kuboard 模型服务模板生成的 Deployment / Service 完全对齐：模板给 Service 打 `app: <名称>` 标签，容器端口与 Service 端口都叫 `http`。把 `<名称>` 换成你的推理服务名即可。

### vLLM

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: vllm
  namespace: monitoring          # ServiceMonitor 自己放哪都行，由 Prometheus 的选择器决定
  labels:
    release: prometheus          # 必须匹配你的 Prometheus 的 serviceMonitorSelector
spec:
  namespaceSelector:
    matchNames:
      - llm-serving             # 推理服务所在的命名空间
  selector:
    matchLabels:
      app: qwen2-5-7b           # 模板给 Service 打的标签 app=<名称>
  endpoints:
    - port: http                # 引用 Service 的端口名，不写死端口号
      path: /metrics
      interval: 15s
      scrapeTimeout: 10s
```

### SGLang

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: sglang
  namespace: monitoring
  labels:
    release: prometheus
spec:
  namespaceSelector:
    matchNames:
      - llm-serving
  selector:
    matchLabels:
      app: sglang-qwen3
  endpoints:
    - port: http
      path: /metrics
      interval: 15s
      scrapeTimeout: 10s
```

::: warning 最常见的「装了但还是未接入」
ServiceMonitor 的 `labels` / `selector` 必须与你的 Prometheus 实例的 `serviceMonitorSelector` / `serviceMonitorNamespaceSelector` 匹配（用 kube-prometheus-stack 的默认 Helm values 时就是 `release: prometheus`）。不匹配时 Prometheus **静默忽略**这个 ServiceMonitor，页面上不会有任何报错。
:::

装好后在集群的 Prometheus 里试查一下指标名（见下表），能查到即接入成功；Kuboard 最多等 5 分钟（探测结果缓存）再刷新页面。

## vLLM / SGLang 指标名差异

Kuboard **不硬编码厂商**：内置一张候选指标表，探测 `count by (__name__)` 命中哪一组就用哪一组（同一次探测也决定后端「本集群有没有推理指标」）。

| 读什么 | vLLM | SGLang | 单位差异 |
| --- | --- | --- | --- |
| 正在算的请求数 | `vllm:num_requests_running` | `sglang:num_running_reqs` | 都是瞬时值（个数） |
| 排队等算的请求数 | `vllm:num_requests_waiting` | `sglang:num_queue_reqs` | 都是瞬时值（个数） |
| KV cache 占用 | `vllm:gpu_cache_usage_perc` | `sglang:token_usage` | vLLM 已是**百分比**；SGLang 是 **0~1 比例**，Kuboard 会换算成百分比 |
| P99 端到端延迟 | `vllm:e2e_request_latency_seconds`（直方图） | `sglang:e2e_request_latency_seconds`（直方图） | 都是秒，展示时换算为毫秒 |

如果某个版本改了指标名，页面会显示「**没有识别到 vLLM / SGLang 指标**」（Prometheus 里有指标，但都不是候选表里的名字），此时请反馈指标名以便补充候选表。

## 口径：数字怎么算出来的

| 列 | 查询口径 | 读法 |
| --- | --- | --- |
| 「排队中」 | `sum by (namespace) (num_requests_running)` | **正在算**的请求数（不是队列长度） |
| 「等待中」 | `sum by (namespace) (num_requests_waiting)` | **排队等算**的请求数（单独一列，不和上面相加成「总量」） |
| KV cache | `max by (namespace) (...)` | 该命名空间内**最满**的实例占用率，避免多副本被平均成「还有余量」 |
| P99 延迟 | `histogram_quantile(0.99, sum by (le, namespace) (rate(..._bucket[5m])))` | 近 5 分钟窗口的 P99 |

- 表格列名「排队中 / 等待中」对应上面两个指标，**等待中才是队列**；
- **P99 样本不足时显示 `-`**：低流量下 `histogram_quantile` 返回 NaN，Kuboard 不会显示成 `0 ms`（那会被读成「很快」）；
- 所有「看不到」都是 `-`，与 0 严格区分。

## 「未接入」与「0」的区别

| 页面表现 | 含义 | 怎么办 |
| --- | --- | --- |
| 「未接入推理服务指标」+ 安装指引 | Prometheus 里**根本没有** vLLM / SGLang 指标（没装 ServiceMonitor / 指标名不匹配 / 查询失败） | 按上文装 ServiceMonitor；Kuboard 连 Prometheus 都不发，不会画 0 |
| 「未检测到 Prometheus」 | 集群里没发现可用的 Prometheus | 装 kube-prometheus-stack，或在 MCP 的 Prometheus 工具里指定数据源 |
| 「没有识别到 vLLM / SGLang 指标」 | 有指标，但都不在候选表里 | 确认指标名（见上表），反馈补充 |
| 「暂时没有推理服务数据」 | 指标存在，但这一段时间没有采到样本（服务刚启动 / 无流量） | 稍后刷新 |
| 某列为 `-` | 已接入，但该列这次没有有效样本（如 P99） | 正常；低流量时 P99 样本不足 |
| 数字为 `0` | 真的没有请求在算 / 在等 | 无需处理 |

## 两个中性提示怎么读

在 GPU 页的节点行与工作负载行上，如果「有请求在等」，会出现两条**中性色**提示（不标红 —— 它们可能只是正常推理间隙或一次突发流量）：

### 「GPU 在算，仍有 N 个请求在等」

GPU 利用率 ≥ 10%（确实在算），同时等待数 > 0。说明**算力用上了但吞吐不够**：常见原因是 batch 偏小、单实例并发上限偏低、副本数不足。先看等待数是否持续增长，再考虑加副本或调整推理框架的并发 / batch 参数。

### 「GPU 利用率 ≈ 0，但有 N 个请求在等」

卡基本闲着，却有请求排队。说明**瓶颈不在算力**：可能是网络 / 序列化开销、模型权重还在下载、首 token 前处理慢，或者请求打在了错误的实例上。这时加卡通常没用，先看推理服务日志与延迟分布。

::: tip 等待数是命名空间级事实
节点行上的提示用的是**全集群**的等待数（节点拿不到 per-namespace 归属），不要把「集群内有 N 个在等」读成「这台机器上在等」。工作负载行则用同名称空间的等待数 + 该工作负载是否持卡。
:::

## 不新增开关

「有没有指标」完全由 Prometheus 自动判定（后端每 5 分钟探测一次），**没有配置项**：

- 装了 ServiceMonitor 就有数据；
- 没装就是「未接入」；
- 指标名变了就是「没有识别到」；
- 不存在「接了一半」的状态，也没有「关闭指标」的开关 —— 页面里不渲染 0 就是正确的降级。

## 常见问题

**装了 ServiceMonitor，页面还是「未接入」。**
按顺序排查：① ServiceMonitor 的 `labels` 是否匹配 Prometheus 的 `serviceMonitorSelector`；② `namespaceSelector` 是否包含推理服务所在的命名空间；③ `endpoints[].port` 是否是 Service 里的端口**名**（写数字时必须是端口号）；④ Prometheus 目标页里该 target 是否 UP；⑤ 等 5 分钟后刷新（探测结果有缓存）。

**GPU 页有数字，但工作负载行是 `-`。**
读数按 `namespace` 聚合：工作负载所在命名空间没有样本（ServiceMonitor 选错了命名空间）时就对不上。

**P99 一直是 `-`。**
大概率是低流量导致直方图样本不足；也可能是只抓了部分指标（抓取路径 / 端口不对）。先在 Prometheus 里直接查 `histogram_quantile(0.99, ...)` 验证。

**数字突然全变成 `-` 或提示读取失败。**
Prometheus 暂时不可用（重启 / 网络）。页面会给出「推理服务指标读取失败」，稍后重试即可；它不会把失败画成 0。

**我只想知道集群还剩几张卡，需要装这些吗？**
不需要。卡数与占用量来自 Kuboard 的集群缓存，见 [算力（GPU）](./gpu-inventory)；本页的指标只影响「排队深度 / KV cache / P99」这几列。

---

延伸阅读：卡型、余量与节点维度见 [算力（GPU）](./gpu-inventory)；发布前的风险提示见 [推理发布预检](./inference-preflight)；Prometheus 数据源与工具配置见 [系统配置项](../reference/system-config)。
