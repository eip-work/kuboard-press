---
description: Kuboard MCP Server 的工具清单——28 个可用工具（27 个只读 + 变更计划 plan）与 13 个写工具，按「读 / 写 / 审批」三类列出名称、关键参数与用途
---

# Kuboard MCP 工具清单

Kuboard MCP Server 向智能体暴露 **28 个工具**：27 个只读工具直接调用即可返回结果，另有 1 个变更计划工具 `plan`，负责所有写操作的提交、等待与执行。**写工具本身不出现在工具列表里**——它们只能作为 `plan` 的步骤、经人工审批后执行。

**适用对象**：需要把 Kuboard 集群操作能力接入智能体（Agent）的运维 / 平台工程师。

::: tip 阅读约定
- 工具名保持英文原名（如 `list_clusters`），智能体调用时直接使用这些名字
- 参数标注 **必填** / （可选）；写工具带 `dryRun`（可选）参数，置为 `true` 时只做服务端校验、不真正执行
- 本页是 [MCP 能力总览](./index) 中「MCP 提供的能力」的详细展开
:::

## 读 / 写 / 审批 三类工具

全部工具按**真实副作用**划分：读取类只查不改；写入类会向集群发起持久化写操作；变更计划（Plan）是写入类唯一的执行入口。

| 类别 | 数量 | 说明 | 是否出现在工具列表 |
|---|---|---|---|
| 读取类 | 27 | 查询集群、工作负载、Pod、日志、指标、关联对象等，不修改任何资源 | 是，调用即返回 |
| 变更计划（Plan） | 1 | `plan`：写操作的唯一入口，用 `action` 选择动作 | 是 |
| 写入类 | 13 | 创建 / 修改 / 删除 K8s 资源、重启与扩缩容、节点排水、Pod 内执行命令、告警静默、调试 Pod | **否**，只能作为 `plan` 的步骤经审批执行 |

::: warning 写工具不在工具列表里，也无法直接调用
写工具**从不注册到 MCP Server**：`tools/list` 里看不到它们，直接按名字调用会得到「工具不存在」的协议层错误（不是业务错误）。唯一入口是变更计划：`plan(action="create")` → `plan(action="append")` × N → `plan(action="finalize")` → 你在 Kuboard UI 审批 → `plan(action="apply")` 执行；一次成型的变更可以直接用 `plan(action="apply_now")`。详见 [变更审批流程](./approval-flow)。
:::

::: tip 旧工具名仍可调用
阶段 13 起 plan 域的 10 个旧工具（`create_plan` / `append_step_to_plan` / `finalize_plan` / `get_plan_approve_status` / `apply_plan` / `apply_plan_after_approval` / `await_plan_result` / `await_plan_results` / `list_plan_events` / `await_plan_events`）合并为唯一的 `plan`。旧名不再出现在 `tools/list`，但调用时会被自动改写成对应的 `plan(action=…)`——旧提示词里写死的工具名不必立刻改。
:::

## 只读工具（27 个）

下表按用途列出全部只读工具。参数只列关键的，配置智能体时以工具实际 schema 为准。

| 工具 | 类别 | 关键参数 | 用途 |
|---|---|---|---|
| `list_clusters` | 读 | 无 | 列出当前用户可访问的所有集群（id / name），会话第一步 |
| `list_namespaces` | 读 | `clusterId` | 列出指定集群的命名空间树 |
| `list_workloads` | 读 | `clusterId`、`namespace`、`limit`（可选） | 列出 Deployment / StatefulSet / DaemonSet |
| `get_workload_history` | 读 | `clusterId`、`namespace`、`kind`、`name` | 列出工作负载的历史 revision（回滚前查看） |
| `list_endpoints` | 读 | `clusterId`、`namespace`（可选）、`limit`（可选） | 列出端点（EndpointSlice，低版本回落 Endpoints），核对 Service 是否选到 Pod |
| `check_permission` | 读 | `clusterId`、`apiGroup`、`resource`、`verb`、`namespace`（可选） | 用 SelfSubjectAccessReview 自查当前用户权限，避免把 403 误判成对象不存在 |
| `diagnose_workload` | 读 | `clusterId`、`namespace`、`name`、`lookbackMinutes`、`metrics`、`metricBaselines`、`maxFindings` | 组合诊断：对象状态 + Pod 明细 + Event + Prometheus 指标 + 审计变更史（开启 Loki 后追加日志摘要），返回「结论 + 证据链」 |
| `get_pod_logs` | 读 | `clusterId`、`namespace`、`name`、`tailLines`（默认 100，上限 1000）、`container`、`previous`、`sinceSeconds` | 获取 Pod 日志 |
| `exec_pod` | 读 | `clusterId`、`namespace`、`name`、`command`、`container`（可选）、`timeoutSeconds`（可选） | 在容器内执行一条**只读**诊断命令（须命中只读白名单、不含 shell 元字符），返回 stdout / stderr / 退出状态；直接可调用，不进审批 |
| `list_api_resources` | 读 | `clusterId`、`kind`（可选）、`apiGroup`（可选）、`limit`（可选） | 按 Kind 查 apiVersion / 复数资源名 / 是否 namespaced；调用 CRD 与聚合 API 前先确认 |
| `list_k8s` | 读 | `clusterId`、`apiGroup`、`resource`、`namespace`（可选）、`fieldSelector`、`labelSelector`、`limit`、`continueToken` | 列出任意已注册类型的 K8s 资源（ConfigMap / Secret / Service / Ingress / PVC / CR 等）；省略 `namespace` 或传 `*` = 全部已授权命名空间 |
| `get_k8s` | 读 | `clusterId`、`apiGroup`、`resource`、`namespace`（可选）、`name`、`detail`（可选）、`kind`（可选） | 获取单个 K8s 资源详情（默认省略 CRD schema 与 last-applied 注解，`detail=full` 取全量） |
| `list_events` | 读 | `clusterId`、`namespace`（可选）、`limit`（默认 50） | 列出集群事件，排查 ImagePullBackOff、CrashLoopBackOff 等故障 |
| `get_related_objects` | 读 | `clusterId`、`resource`、`name`、`namespace`（可选）、`apiGroup`（可选）、`direction`（可选）、`depth`（可选）、`categories`（可选） | 查询对象的关系邻居（谁依赖它 / 它依赖谁），回答「改这个会影响哪些下游」 |
| `get_node_metrics` | 读 | `clusterId`、`name`（可选，缺省全部节点）、`limit`（可选） | 查询节点 CPU / 内存实时用量（metrics-server） |
| `get_pod_metrics` | 读 | `clusterId`、`namespace`（可选）、`name`（可选）、`limit`（可选） | 查询 Pod CPU / 内存实时用量（metrics-server） |
| `get_node_logs` | 读 | `clusterId`、`nodeName`、`query`（可选）、`pattern`（可选）、`tailLines`（默认 200，上限 2000）、`sinceTime`（可选） | 查看节点 kubelet 日志（经 apiserver → kubelet）；需要 `nodes/proxy:get` 权限 |
| `get_node_stats_summary` | 读 | `clusterId`、`nodeName`、`includePods`（可选）、`topPods`（可选） | 查看节点 kubelet Summary 投影（CPU / 内存 / 文件系统 / 网络 / PSI）；需要 `nodes/proxy:get` 权限 |
| `prometheus_query` | 读 | `clusterId`、`query`、`time`（可选）、`timeout`（可选） | PromQL 瞬时查询，用于当前值类问题 |
| `prometheus_query_range` | 读 | `clusterId`、`query`、`start`、`end`、`step`、`timeout`（可选） | PromQL 范围查询，用于趋势 / 抖动 |
| `prometheus_label_values` | 读 | `clusterId`、`label`、`matchSeries`（可选）、`timeout`（可选） | 查询 label 取值，构造查询前先确认 label 长什么样 |
| `prometheus_buildinfo` | 读 | `clusterId`、`timeout`（可选） | 查询 Prometheus 版本与连通性 |
| `loki_query_range` | 读 | `clusterId`、`query`、`namespace`（可选）、`sinceSeconds`（可选）、`limit`（可选） | LogQL 范围查询；查询必须能定位到一个命名空间（或由 `namespace` 参数注入） |
| `loki_label_values` | 读 | `clusterId`、`label`、`query`（可选）、`sinceSeconds`（可选） | 查询 Loki 标签取值（构造 LogQL 前先看候选） |
| `loki_list_instances` | 读 | `clusterId` | 列出 Loki 后端解析结果（地址 / 来源 / 是否可达 / 耗时），回答「为什么查不到日志」 |
| `alerts_list` | 读 | `clusterId`、`namespace`（可选）、`alertname`（可选）、`state`（可选）、`limit`（可选） | 列出 Alertmanager 当前告警（可按命名空间过滤） |
| `silences_list` | 读 | `clusterId`、`namespace`（可选）、`limit`（可选）、`includeExpired`（可选） | 列出 Alertmanager 当前静默 |

日志参数说明：`container` 多容器 Pod 必须指定、单容器可省略；`previous` 置 `true` 时返回上一次重启前的日志（仅对已终止容器有效）；`sinceSeconds` 仅返回最近 N 秒的日志，与 `tailLines` 二选一。

读取类工具所需的 `clusterId` / `namespace` 通常来自前两个工具 `list_clusters`、`list_namespaces` 的返回值——会话开始时先让智能体调用它们，后续所有工具都基于这两个值定位。单集群部署或配置了「默认集群」时，只读工具可以省略 `clusterId`（写工具永远必填）。

## 写工具（13 个，只能通过变更计划执行）

写工具不进入工具列表，只能作为 `plan(action="append")` 的步骤提交、经人工审批后由 `plan(action="apply")` 执行。用 `plan(action="describe_step")` 可以查看每个写工具的完整参数契约。

| 写工具 | 类别 | 危险度 | 关键参数 | 用途 |
|---|---|---|---|---|
| `apply_k8s` | 写 | MEDIUM | `clusterId`、`apiGroup`、`resource`、`namespace`、`yaml`、`dryRun`（可选） | 应用整份 YAML：资源存在则更新、不存在则创建（是完整期望状态，不是增量 patch） |
| `patch_k8s` | 写 | MEDIUM | `clusterId`、`apiGroup`、`resource`、`name`、`patches`、`namespace`（可选） | RFC 6902 JSON Patch 局部修改指定字段 |
| `delete_k8s` | 写 | MEDIUM | `clusterId`、`apiGroup`、`resource`、`name`、`namespace`（可选）、`dryRun`（可选） | 删除单个资源，不存在时幂等返回成功 |
| `delete_k8s_collection` | 写 | HIGH | `clusterId`、`apiGroup`、`resource`、`namespace`（可选）、`labelSelector` / `fieldSelector`（可选）、`propagationPolicy`（可选） | 删除整个资源集合；不传 selector 等于删除命名空间内该类型的全部对象，删 PVC 集合建议 `Foreground` |
| `restart_workload` | 写 | MEDIUM | `clusterId`、`namespace`、`kind`、`name`、`dryRun`（可选） | 重启工作负载（滚动重建 Pod） |
| `scale_workload` | 写 | MEDIUM | `clusterId`、`namespace`、`kind`（deployment / statefulset）、`name`、`replicas`、`dryRun`（可选） | 修改工作负载副本数（扩缩容） |
| `rollback_workload` | 写 | MEDIUM | `clusterId`、`namespace`、`kind`、`name`、`revisionToRollback`（可选） | 回滚到历史 revision（仅 Deployment 支持）；省略 revision 时回滚到上一个版本 |
| `drain_node` | 写 | HIGH | `clusterId`、`nodeName`、`force`（可选）、`gracePeriodSeconds`（可选）、`dryRun`（可选） | 节点排水：先标记不可调度，再驱逐该节点全部 Pod；`force=true` 时忽略 PodDisruptionBudget |
| `evict_pod` | 写 | HIGH | `clusterId`、`namespace`、`podName`、`force`（可选）、`gracePeriodSeconds`（可选）、`dryRun`（可选） | 驱逐单个 Pod |
| `exec_pod_change` | 写 | HIGH | `clusterId`、`namespace`、`name`、`command`、`container`（可选）、`timeoutSeconds`（可选） | 在容器内执行任意命令（含会改动状态的命令） |
| `run_debug_pod` | 写 | MEDIUM | `clusterId`、`namespace`、`image`、`name`（可选）、`command`（可选）、`env`（可选）、`resources`（可选）、`ttlSeconds`（可选）、`dryRun`（可选） | 创建一次性调试 Pod（`restartPolicy=Never` + TTL 自动回收），用于没有可 exec 的 Pod 时排查镜像 / 网络 / 节点问题；**默认关闭**，镜像须在管理员白名单内 |
| `silence_create` | 写 | MEDIUM | `clusterId`、`matchers`、`endsAt`、`comment`、`startsAt`（可选）、`dryRun`（可选） | 创建告警静默；matchers 必须含一个命名空间的精确匹配，`endsAt` 必填且有上限 |
| `silence_delete` | 写 | LOW | `clusterId`、`silenceId`、`dryRun`（可选） | 撤销一条告警静默（撤销即恢复告警通知） |

::: tip 危险度只影响提示强度
`LOW` / `MEDIUM` / `HIGH` 决定审批界面提示的醒目程度，**不决定是否需要审批**——写工具一律经计划审批。详见 [危险级别机制](./danger-levels)。
:::

## 变更计划工具 `plan`

`plan` 是 plan 域的唯一工具，用 `action` 选择动作：

| 工具 | 类别 | 关键参数 | 用途 |
|---|---|---|---|
| `plan` | 审批 | `action`（必填）+ 各动作自己的参数 | 变更计划的唯一入口：创建、追加、提交、等待、执行写操作 |

各 `action` 的含义：

| `action` | 关键参数 | 作用 |
|---|---|---|
| `create` | `description`、`taskId`（建议）、`taskTitle`（可选） | 创建空计划，返回 `planId`；`description` 显示在审批界面顶部 |
| `append` | `planId`、`tool`、`args`、`description`、`dangerLevel`（可选） | 把写操作追加为计划的一个步骤；加入前先做 dry-run 预演 |
| `describe_step` | `tool`（可选，省略 = 全部） | 查看写工具的参数契约（写工具不在工具列表里，用它可以按需取） |
| `finalize` | `planId` | 提交计划进入待审批状态，此后在 Kuboard UI 可见并可审批 |
| `apply_now` | `description`、`steps`（1~10 项） | 一次调用完成 create → append × N → finalize；自动批准策略命中时直接执行，否则停在待审批 |
| `apply` | `planId`、`approvalToken`（可省略） | 审批通过后执行；省略令牌时由服务端读取该计划已签发的令牌 |
| `await` | `planId`、`waitSeconds`（建议 1800）、`sinceSeq` | 阻塞等待审批 / 执行结果，返回 `nextAction` 指引下一步 |
| `await_batch` | `planIds`（1~20）、`waitSeconds`、`cursor`、`waitFor` | 批量等待：任一计划可执行或进入终态即返回，整批只占 1 个等待者配额 |
| `status` | `planId` | 查询每个步骤的审批结果，并返回 `approvalToken` |
| `events` | `cursor`、`limit`、`scope`（task / user）、`taskId`、`planIds` | 按游标拉取作用域内的审批 / 执行事件（pull 模式） |
| `await_events` | `cursor`、`waitSeconds`、`scope`、`taskId` | 阻塞等待作用域内出现任意新事件，返回结构同 `events`，并带 `timedOut` |

计划的状态流转：`CREATED`（构建中，列表可见但不可审批）→ `PENDING`（待审批）→ `APPROVED` → `APPLYING` → `APPLIED` / `PARTIAL_APPLIED` / `FAILED`，另有 `REJECTED`（拒绝）、`CANCELED`（取消）、`EXPIRED`（过期）。

::: tip 使用建议
- 写操作必须先加入计划：`append` 的 `tool` 只接受上表 13 个写工具
- 为减少你的审批次数，建议把同一目的下的多个变更合并到一个计划中提交
- 智能体拿到审批结果后应按返回的 `nextAction` 行动，不要停下来等你追问
- 等待用大值一次等到底（`waitSeconds=1800`）：等待是事件驱动的，审批发生即立刻返回，不要用短轮询烧 token
:::

## 需要先开启的工具

部分工具依赖外部组件或默认关闭，开启后才出现在工具列表里：

| 工具 | 前置条件 |
|---|---|
| `prometheus_*` | 在「系统设置 → MCP Server → Prometheus 工具」打开总开关，且至少一个可达集群能发现 Prometheus |
| `loki_*` | 在「MCP Server → 日志（Loki）」打开开关，并能发现 Loki 后端 |
| `alerts_list` / `silences_list` / `silence_*` | 在「MCP Server → 告警（Alertmanager）」打开开关 |
| `get_node_logs` / `get_node_stats_summary` | 集群凭据需具备 `nodes/proxy:get`，且 kubelet 已开启节点日志查询（Node log query）；可在「节点诊断」卡片整体关闭 |
| `exec_pod` / `exec_pod_change` | 在「MCP Server → 高风险工具 → Pod 命令执行」中开启并选择命令策略 |
| `run_debug_pod` | 在「MCP Server → 高风险工具 → 调试 Pod」中开启，并配置镜像白名单 |

## 指标与 Prometheus 查询

::: tip 前置条件
- 节点 / Pod 指标工具依赖集群已安装 **metrics-server**，未安装时返回「metrics.k8s.io 不可用」的错误提示
- Prometheus 工具需要先在「系统设置 → MCP Server → Prometheus」配置数据源，详见 [服务端配置](./server-config)；未配置时工具返回禁用提示
:::

Prometheus 查询受集群 RBAC 与限流约束：复杂聚合查询在 REJECT 策略下会被拒绝，结果超过单次查询的 series / points 上限时返回 `PROM_TOO_LARGE`。查询失败时，错误码通过 `meta.errorCode` 透传：`PROM_NOT_FOUND`（未发现 Prometheus 服务）、`PROM_UNREACHABLE`（不可达）、`PROM_QUERY_ERROR`（查询错误）、`PROM_AUTH_FAILED`（权限不足）、`PROM_SCOPE_TOO_LARGE`（聚合维度超限）。

两个指标工具的返回值都经过归一化：CPU 换算为核数，内存换算为 MiB，可直接用于告警或对比判断。

## 典型使用流程

智能体接入后，一次「帮我重启 nginx」的对话大致走这几步，你需要做的只有中间的审批：

1. 智能体先调用 `list_clusters` / `list_workloads` 定位集群与工作负载——读取类工具随调随返回，无需你参与
2. 智能体调用 `plan(action="create")` 创建变更计划，把 `restart_workload` 等写操作通过 `plan(action="append")` 加入计划，再 `plan(action="finalize")` 提交
3. 智能体用 `plan(action="await")` 阻塞等待，你在 Kuboard UI 的待审批列表中看到该计划，核对对象与参数后批准
4. 智能体收到 `nextAction` 指引后调用 `plan(action="apply")` 执行；你在界面上能看到执行进度与最终结果（全部成功或部分失败）

## 相关页面

- [MCP 使用总览](./index)
- [服务端配置](./server-config)（工具开关、Prometheus / Loki / Alertmanager 数据源、限流）
- [变更审批流程](./approval-flow)（提交 → 审批 → 执行全流程）
- [危险级别机制](./danger-levels)（危险度分级与 HIGH 操作说明）
