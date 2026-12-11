---
description: 推理发布预检：Deployment / StatefulSet / DaemonSet 保存前的 7 条风险提示（GPU 配额、滚动更新、启动探针、进度截止、优雅退出、PDB、GPU 污点容忍），含 gaps 与权限说明
---

# 推理发布预检

在 Deployment / StatefulSet / DaemonSet 的**创建页与编辑页**，保存前会出现一块「**发布预检**」横幅：用 **7 条规则**检查这次发布最可能踩的坑，告诉你会出什么问题、为什么、以及具体怎么改。

它只提示、**不阻断保存**（横幅上写着「参考提示，不影响保存」）。目标是让「模型加载半小时被判定失败反复重建」「滚动更新把唯一副本全停了」这类事故在点保存之前就被看见，而不是等上线后从 CrashLoopBackOff 里反推。

## 在哪里能看到它

| 位置 | 说明 |
| --- | --- |
| 工作负载创建页 / 编辑页 | Deployment、StatefulSet、DaemonSet 三种；同页的「表单 / 模型服务模板」方式都覆盖（模板生成的 Deployment 同样过一遍规则） |
| MCP 变更计划（dry-run） | agent 提出写操作时，dry-run 响应里附带同一份预检结论 |
| 变更审批抽屉 | 打开计划详情，能看到「预检结论（执行前）」—— 与 MCP dry-run 是同一份字节 |
| 审计 | 每次预检都会写一条审计事件（只含命中码与严重度摘要，不含节点名 / PDB 名等细节） |
| 通知 | 有具体对象名的既有工作负载命中**高风险**时，会产出一条 `gpu:preflight` 事件（5 分钟节流，同对象不重复刷） |

::: tip 通用「通过 YAML 创建」对话框不做实时预检
列表页 → 新增 → **YAML** 直接粘贴提交时，走的是通用 YAML 编辑器对话框，不会调用预检端点。想先看结论，请走工作负载的创建页 / 编辑页（表单或模板方式），或让 AI 助手先做一次 MCP dry-run（审批抽屉里能看到预检结论）。
:::

### 需要什么权限

| 权限 | 用途 |
| --- | --- |
| `cluster.kuboard.cn` → `inference-preflight` → **list** | 检查已存在的工作负载（编辑页打开时） |
| `cluster.kuboard.cn` → `inference-preflight` → **create** | 检查编辑中的草稿（每改一次表单就会重新检查） |
| `cluster.kuboard.cn` → `inference-preflight` → **get** | 读取「模型服务模板」的默认值 |
| 目标对象的 **get** | 读既有工作负载（fail-closed：读不到就不给结论） |

没有权限时横幅显示**降级态**「预检没跑成」+ 原因 + 「联系管理员申请」的出口 —— **不是**「没有风险」。授权方法见下文 [授权目录里怎么给](#授权目录里怎么给)。

## 怎么读一条结论

每条结论都按「结论 → 为什么 → 怎么改 → 依据」组织，默认只显示标题与严重度，展开才看到细节（渐进披露）：

- **严重度**：`高风险`（很可能直接导致发布失败或服务中断）/ `需要确认`（在特定条件下会出问题）/ `提示`（可选的加固建议）；
- **为什么**：带上具体数字（副本数、折算后的不可用数、剩余卡数、秒数），不用「建议优化配置」这种空话；
- **怎么改**：可执行的改法（例如「把 `maxUnavailable` 改为 0、`maxSurge` 改为 1」）；
- **依据**：可核对的原始事实（副本数、策略原文、命中的污点 key 等），便于对账。

排序固定为 高风险 → 需要确认 → 提示。

## 7 条规则

| # | 规则 | 判据 | 严重度 | 适用范围 | 怎么改 |
| --- | --- | --- | --- | --- | --- |
| 1 | `GPU_QUOTA_INSUFFICIENT` | 副本数 × 每 Pod 整卡请求 > 集群当前**空闲**整卡数 | 高风险 | 三种工作负载；仅整卡口径 | 把副本降到「空闲 / 每 Pod 卡数」以内，或先释放卡，或扩容 GPU 节点 |
| 2 | `ROLLOUT_KILLS_ALL_REPLICAS` | 折算后「一次滚动会同时不可用的副本数」≥ 副本数 | 高风险（副本由 HPA 接管时降为**提示**） | **仅 Deployment / StatefulSet**（DaemonSet 不判） | Deployment：`maxUnavailable: 0` + `maxSurge: 1`；StatefulSet：把 `updateStrategy.rollingUpdate.maxUnavailable` 改为 0；副本由 HPA 控制时同时确认 `minReplicas ≥ 2` |
| 3 | `NO_STARTUP_PROBE` | 请求了 GPU，但 Pod 模板里有容器没有 `startupProbe` | 需要确认 | 三种；仅请求 GPU 的工作负载 | 加 `startupProbe`（模板默认 `periodSeconds: 10` × `failureThreshold: 60` ≈ 10 分钟冷启动窗口） |
| 4 | `PROGRESS_DEADLINE_TOO_SHORT` | 请求了 GPU，且 `progressDeadlineSeconds` 未设置（K8s 默认 600 秒）或小于 600 | 需要确认 | **仅 Deployment**（该字段是 Deployment 独有） | 设为 1800 秒或更大（模板默认 1800） |
| 5 | `GRACEFUL_SHUTDOWN_MISSING` | 请求了 GPU，且容器没有 `preStop`，或 `terminationGracePeriodSeconds` < 30 | 需要确认 | 三种；仅请求 GPU 的工作负载 | 加 `preStop`（`sleep 10`），并把 `terminationGracePeriodSeconds` 调到 60 |
| 6 | `NO_PDB` | 副本数 > 1，且命名空间里**确认没有**匹配该工作负载的 PDB | 提示 | 三种 | 创建 PDB：selector 与工作负载一致，`minAvailable` 设为「副本数 − 1」 |
| 7 | `GPU_TOLERATION_MISSING` | 请求了 GPU，GPU 节点带污点，但 Pod 模板没有对应 toleration | 高风险 | 三种；仅请求 GPU 的工作负载 | 加 toleration：`key=<节点污点 key>`、`operator: Exists`、`effect: NoSchedule`（模板预填 `nvidia.com/gpu`） |

### 几条规则的实现细节（决定你会不会觉得它「误报」）

- **滚动更新按副本数折算**：Deployment 未设 `maxUnavailable` 时按 K8s 默认的 `25%`，并按副本数**向上取整** —— 因此**单副本 Deployment 必中**（0.25 → 1 个，更新期间全部不可用）。`strategy.type: Recreate` 等价于「先全停再起」，同样命中。
- **StatefulSet 读的是 `spec.updateStrategy.rollingUpdate.maxUnavailable`**，不是 Deployment 的 `spec.strategy`；未设置时按 K8s 默认的 **1 个（整数，不是百分比）**。`type: OnDelete` 不自动滚动，这条规则不判。
- **DaemonSet 不做滚动更新规则**：它没有 `spec.replicas`，「一次更新带走全部副本」对它没有语义 —— 这是**跳过**，不是降级成提示。
- **模型服务就绪度三条（3 / 4 / 5）只对请求 GPU 的工作负载生效**：否则每编辑一个 nginx 都会被警告，用户很快就会永久忽略这块横幅。
- **GPU 配额只按整卡比较**：vGPU 显存切片（`nvidia.com/gpumem` 等）与算力切片无法与整卡可分配量直接换算，因此不进这条规则（第 7 条的污点容忍仍按「请求了 GPU」判定）。
- **「确认没有 PDB」才算命中**：读不到 PDB（无权限 / 未安装）只会进 gaps，不会被说成「没有 PDB」。

### 什么时候可以不理会

| 规则 | 可以不理会的情形 |
| --- | --- |
| GPU 配额不够 | 你确实在等其他任务结束释放卡，且接受这段时间 Pod Pending；或已经安排扩容 GPU 节点 |
| 滚动更新全断 | 你能接受发布期间短暂不可用（例如离线批处理、内部测试服务），或副本由 HPA 控制且 `minReplicas` 足够 |
| 没有启动探针 | 模型加载远快于就绪探针阈值（小模型 / 本地权重），或镜像自带健康检查机制 |
| 进度截止时间不足 | 权重已打进镜像、冷启动稳定在几分钟以内 |
| 缺优雅退出 | 客户端能容忍连接重置，或推理请求本身是无状态短请求 |
| 没有 PDB | 单副本或可接受节点维护时中断，或集群维护窗口能提前摘流量 |
| 缺 GPU 污点容忍 | 你的 GPU 节点没有污点（规则只在「节点确实带污点」时命中），或调度由自定义调度器负责 |

## gaps：没判不等于没问题

页面底部（或「有 N 项没判」的独立横幅）会列出 **gaps**：这一屏**因为缺少权限或数据而没判**的规则。这是刻意设计 —— **「看不到」不等于「没问题」**。

| gap 来源 | 典型原因 | 影响的规则 | 怎么解决 |
| --- | --- | --- | --- |
| GPU 余量（`gpu-inventory`） | 无节点权限（`no-node-authority`）、同步中（`syncing`）、缓存未就绪（`cache-not-ready`）、读取失败 | 1（配额）、7（污点） | 授予节点读取权限、等同步完成，或到 [平台健康诊断](./health-diagnostics) 重启全量同步 |
| 节点信息（`nodes`） | 读不到节点对象 / 解析异常 | 7（污点） | 同上；确认集群缓存里的节点对象可解析 |
| PodDisruptionBudget（`poddisruptionbudgets`） | 无 `policy → poddisruptionbudgets : list` 权限、资源未安装 | 6（PDB） | 授予该名称空间的 PDB 查看权限 |
| 弹性伸缩（`horizontalpodautoscalers`） | 无 `autoscaling → horizontalpodautoscalers : list` 权限 | 2（影响严重度判定） | 授予 HPA 查看权限；否则只会按「非 HPA」给出高风险 |
| 工作负载对象（`object`） | 读不到对象 / 网关不可用 | 全部 | 确认该对象存在且有 get 权限 |

三种可见状态**不可混淆**：

1. 有命中（findings）→ 正常列表，可能附带「另有 N 项没判」一行；
2. **0 条命中但有 gaps** → 横幅显示「有 N 项没判」并逐条给原因 —— 不能说「无问题」；
3. `available = false`（对象读不到 / 不支持的资源类型 / 无权限）→ 中性色的「预检没跑成」+ 原因 + 联系管理员。

::: tip 为什么缺节点权限时最明显
「GPU 余量」与「节点污点」都依赖集群级节点读取权限。没有 `nodes : list` 时，预检能判的只剩启动探针、进度截止、优雅退出、PDB 这几条 —— 横幅会明说「GPU 余量、节点信息没判」，而不是把 GPU 规则当成通过。
:::

## 为什么只提示、不阻断

- **预检是建议，不是准入闸门**：不同团队的集群约定差异很大（自建调度器、vGPU 超分、共享卡池、离线批处理），强行阻断会把一次**误报**变成一次发布事故；
- **误报成本高于漏报成本**：规则只覆盖「有公认最佳实践」的 7 件事，宁可少报也不滥报（所以有「只对请求 GPU 的工作负载判就绪度」这类收窄）；
- **结论可见、可核对**：每条都带数字与依据，你可以自己判断并选择忽略；如果某条规则在你的环境里长期误报，请按它的「怎么改」调整配置，或联系技术支持反馈。

## 模板默认值：怎么做到「0 条高风险」

创建页的 **模型服务模板（vLLM / SGLang）** 会生成 Deployment + Service + PodDisruptionBudget（可选 Ingress），它写进 YAML 的默认值就是为这套规则设计的；默认值由后端统一下发（与规则同源），前端不持有第二份：

| 字段 | 默认值 | 对应的规则 |
| --- | --- | --- |
| `strategy.rollingUpdate.maxUnavailable` / `maxSurge` | 0 / 1 | 滚动更新全断 |
| `startupProbe.periodSeconds` / `failureThreshold` | 10 / 60（≈10 分钟） | 没有启动探针 |
| `progressDeadlineSeconds` | 1800 | 进度截止时间不足 |
| `lifecycle.preStop` / `terminationGracePeriodSeconds` | `sleep 10` / 60 | 缺优雅退出 |
| PDB `minAvailable` | 1 | 没有 PDB |
| GPU toleration | 预填 `nvidia.com/gpu`（`Exists` / `NoSchedule`） | 缺 GPU 污点容忍 |
| `/dev/shm` `emptyDir.sizeLimit` | 2Gi | （与预检无关，但 vLLM / SGLang 需要） |

模板之外手工写的 YAML，可以照这张表对齐，就能把高风险项清零。

## 授权目录里怎么给

「推理发布预检」没有独立页面（它是编辑页里的一块横幅），但它**在角色授权目录里有一项**：

1. **系统管理 → 用户与权限 → 角色**，打开目标角色；
2. 角色详情 →「**授权操作**」页签 → 切到 **业务视图**；
3. 展开 **工作负载 → 推理发布预检**，勾选「查看」（list）；需要草稿实时检查的角色再勾选「创建」（create）；
4. 保存授权并绑定用户组。

::: tip 隐藏菜单项也会出现在授权目录
「推理发布预检」是 `isHide` 菜单项：它不出现在左侧菜单，但仍在授权目录里可勾选 —— 隐藏的是**入口**，不是**权限**。既有角色**不会**因此自动获得这项权限（权限必须显式授予）；未授权用户的横幅是降级态，不会显示成「无问题」。
:::

## 常见问题

**创建页没看到横幅。**
原因可能是：这次草稿**既没有命中任何规则、也没有 gaps**（这种情况下整块不渲染，避免刷屏）；或者你的账号没有 `inference-preflight` 权限（此时应看到「预检没跑成」+ 联系管理员）；或者你用的是列表页的「YAML 创建」对话框（不做实时预检）。

**单副本 Deployment 每次都提示滚动更新会中断。**
这是 K8s 默认行为：`maxUnavailable` 默认 25%，单副本向上取整为 1。改成 `maxUnavailable: 0` + `maxSurge: 1` 即可。

**StatefulSet 没有提示滚动更新。**
多副本 StatefulSet 默认 `maxUnavailable` 为 1 个，小于副本数，不会「一次全部不可用」，因此不报；单副本仍会报。

**每次编辑都提示同一条。**
说明配置确实还没改；按「怎么改」里的字段调整后，下一轮检查就会消失。

**横幅说「有 N 项没判」，但我看配置没问题。**
「没判」是权限或数据问题，不是配置问题：补齐上面表格里的权限（最关键是 `nodes : list`）或等集群同步完成后，重新打开本页即可。

---

延伸阅读：卡数、余量与节点维度见 [算力（GPU）](./gpu-inventory)；推理服务的排队深度与 KV cache 见 [推理服务指标](./serving-metrics)；同步与缓存异常的排查见 [平台健康诊断](./health-diagnostics)。
