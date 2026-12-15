---
description: "Complete list of Kuboard MCP Server tools — 28 available tools (27 read-only plus the change-plan tool plan) and 13 write tools, with names, key parameters and purpose grouped into read / write / approval categories"
---

# Kuboard MCP Tools

The Kuboard MCP Server exposes **28 tools**: 27 read-only tools that return as soon as they are called, plus one change-plan tool, `plan`, which handles the submission, waiting and execution of every write operation. **The write tools themselves never appear in the tool list** — they can only run as steps of a plan, after human approval.

**Audience**: operations / platform engineers who want to give an AI agent access to Kuboard cluster operations.

::: tip Reading conventions
- Tool names keep their original English names (e.g. `list_clusters`); agents call these tools directly by name
- Parameters are marked **required** / (optional); write tools carry a `dryRun` (optional) parameter — set to `true` it only performs server-side validation and does not really execute
- This page is the detailed expansion of "What MCP provides" in the [MCP capabilities overview](./index)
:::

## Three Tool Categories: Read / Write / Approval

All tools are grouped by their **real side effects**: read tools only query and never modify; write tools issue persistent write operations to the cluster; the change plan (Plan) is the only entry through which write tools execute.

| Category | Count | Description | In the tool list? |
|---|---|---|---|
| Read | 27 | Query clusters, workloads, Pods, logs, metrics, related objects, etc.; never modify any resource | Yes — returns on call |
| Change plan (Plan) | 1 | `plan`: the only entry for write operations, with `action` selecting the step | Yes |
| Write | 13 | Create / modify / delete K8s resources, restart and scale, node drain, run commands in Pods, alert silences, debug Pods | **No** — only as plan steps, after approval |

::: warning Write tools are not in the tool list and cannot be called directly
Write tools are **never registered with the MCP Server**: they do not appear in `tools/list`, and calling one by name returns a protocol-level "tool not found" error (not a business error). The only entry is the change plan: `plan(action="create")` → `plan(action="append")` × N → `plan(action="finalize")` → you approve in the Kuboard UI → `plan(action="apply")` executes; a change that fits in one call can use `plan(action="apply_now")` directly. See [change approval flow](./approval-flow).
:::

::: tip Legacy tool names still work
Since stage 13 the 10 legacy plan tools (`create_plan` / `append_step_to_plan` / `finalize_plan` / `get_plan_approve_status` / `apply_plan` / `apply_plan_after_approval` / `await_plan_result` / `await_plan_results` / `list_plan_events` / `await_plan_events`) are merged into the single `plan` tool. The legacy names no longer appear in `tools/list`, but calls are rewritten to the matching `plan(action=…)` — clients with hard-coded names in old prompts do not have to change immediately.
:::

## Read-Only Tools (27)

The table below lists every read-only tool by purpose. Only key parameters are shown; refer to each tool's actual schema when configuring your agent.

| Tool | Category | Key parameters | Purpose |
|---|---|---|---|
| `list_clusters` | Read | None | List all clusters the current user can access (id / name); first step of a session |
| `list_namespaces` | Read | `clusterId` | List the namespace tree of the given cluster |
| `list_workloads` | Read | `clusterId`, `namespace`, `limit` (optional) | List Deployments / StatefulSets / DaemonSets |
| `get_workload_history` | Read | `clusterId`, `namespace`, `kind`, `name` | List the workload's historical revisions (view before rollback) |
| `list_endpoints` | Read | `clusterId`, `namespace` (optional), `limit` (optional) | List endpoints (EndpointSlice, falling back to Endpoints on older clusters) to check whether a Service selects its Pods |
| `check_permission` | Read | `clusterId`, `apiGroup`, `resource`, `verb`, `namespace` (optional) | Self-check the current user's permissions with SelfSubjectAccessReview, so a 403 is not mistaken for a missing object |
| `diagnose_workload` | Read | `clusterId`, `namespace`, `name`, `lookbackMinutes`, `metrics`, `metricBaselines`, `maxFindings` | Combined diagnosis: object status + Pod details + Events + Prometheus metrics + audit history (plus a log summary when Loki is enabled); returns conclusions with an evidence chain |
| `get_pod_logs` | Read | `clusterId`, `namespace`, `name`, `tailLines` (default 100, max 1000), `container`, `previous`, `sinceSeconds` | Get Pod logs |
| `exec_pod` | Read | `clusterId`, `namespace`, `name`, `command`, `container` (optional), `timeoutSeconds` (optional) | Run a single **read-only** diagnostic command inside a container (must hit the read-only allowlist and contain no shell metacharacters); returns stdout / stderr / exit status; directly callable, no approval |
| `list_api_resources` | Read | `clusterId`, `kind` (optional), `apiGroup` (optional), `limit` (optional) | Look up apiVersion / plural resource name / whether it is namespaced by Kind; confirm before calling CRDs and aggregated APIs |
| `list_k8s` | Read | `clusterId`, `apiGroup`, `resource`, `namespace` (optional), `fieldSelector`, `labelSelector`, `limit`, `continueToken` | List K8s resources of any registered type (ConfigMap / Secret / Service / Ingress / PVC / CR, etc.); omit `namespace` or pass `*` for all authorized namespaces |
| `get_k8s` | Read | `clusterId`, `apiGroup`, `resource`, `namespace` (optional), `name`, `detail` (optional), `kind` (optional) | Get one K8s resource (by default the CRD schema and last-applied annotation are omitted; `detail=full` returns everything) |
| `list_events` | Read | `clusterId`, `namespace` (optional), `limit` (default 50) | List cluster events; troubleshoot ImagePullBackOff, CrashLoopBackOff, etc. |
| `get_related_objects` | Read | `clusterId`, `resource`, `name`, `namespace` (optional), `apiGroup` (optional), `direction` (optional), `depth` (optional), `categories` (optional) | Query an object's relation neighbours (who depends on it / what it depends on) to answer "what breaks if I change this" |
| `get_node_metrics` | Read | `clusterId`, `name` (optional, all nodes by default), `limit` (optional) | Query real-time node CPU / memory usage (metrics-server) |
| `get_pod_metrics` | Read | `clusterId`, `namespace` (optional), `name` (optional), `limit` (optional) | Query real-time Pod CPU / memory usage (metrics-server) |
| `get_node_logs` | Read | `clusterId`, `nodeName`, `query` (optional), `pattern` (optional), `tailLines` (default 200, max 2000), `sinceTime` (optional) | Read node kubelet logs (via apiserver → kubelet); requires the `nodes/proxy:get` permission |
| `get_node_stats_summary` | Read | `clusterId`, `nodeName`, `includePods` (optional), `topPods` (optional) | Read the kubelet Summary projection of a node (CPU / memory / filesystem / network / PSI); requires the `nodes/proxy:get` permission |
| `prometheus_query` | Read | `clusterId`, `query`, `time` (optional), `timeout` (optional) | PromQL instant query, for current-value questions |
| `prometheus_query_range` | Read | `clusterId`, `query`, `start`, `end`, `step`, `timeout` (optional) | PromQL range query, for trends and flapping |
| `prometheus_label_values` | Read | `clusterId`, `label`, `matchSeries` (optional), `timeout` (optional) | Query label values; check what a label looks like before building a query |
| `prometheus_buildinfo` | Read | `clusterId`, `timeout` (optional) | Query Prometheus version and connectivity |
| `loki_query_range` | Read | `clusterId`, `query`, `namespace` (optional), `sinceSeconds` (optional), `limit` (optional) | LogQL range query; the query must resolve to a single namespace (or the `namespace` parameter injects it) |
| `loki_label_values` | Read | `clusterId`, `label`, `query` (optional), `sinceSeconds` (optional) | Query Loki label values (see the candidates before writing LogQL) |
| `loki_list_instances` | Read | `clusterId` | List the resolved Loki backends (address / source / reachable / latency) to answer "why do I get no logs" |
| `alerts_list` | Read | `clusterId`, `namespace` (optional), `alertname` (optional), `state` (optional), `limit` (optional) | List current Alertmanager alerts (filterable by namespace) |
| `silences_list` | Read | `clusterId`, `namespace` (optional), `limit` (optional), `includeExpired` (optional) | List current Alertmanager silences |

Log parameter notes: `container` is required for multi-container Pods and can be omitted for single-container ones; `previous` set to `true` returns logs from before the last restart (valid only for terminated containers); `sinceSeconds` returns only logs from the last N seconds — use it or `tailLines`, not both.

The `clusterId` / `namespace` needed by read tools usually come from the return values of the first two tools, `list_clusters` and `list_namespaces` — have the agent call them at the start of a session, and every later tool is located by these two values. On single-cluster deployments or when a default cluster is configured, read tools may omit `clusterId` (write tools always require it).

## Write Tools (13, only through change plans)

Write tools do not enter the tool list. They can only be submitted as `plan(action="append")` steps and executed by `plan(action="apply")` after human approval. Use `plan(action="describe_step")` to inspect the full parameter contract of any write tool.

| Write tool | Category | Danger | Key parameters | Purpose |
|---|---|---|---|---|
| `apply_k8s` | Write | MEDIUM | `clusterId`, `apiGroup`, `resource`, `namespace`, `yaml`, `dryRun` (optional) | Apply a whole YAML document: update if the resource exists, create if not (the complete desired state, not an incremental patch) |
| `patch_k8s` | Write | MEDIUM | `clusterId`, `apiGroup`, `resource`, `name`, `patches`, `namespace` (optional) | Modify specific fields with RFC 6902 JSON Patch |
| `delete_k8s` | Write | MEDIUM | `clusterId`, `apiGroup`, `resource`, `name`, `namespace` (optional), `dryRun` (optional) | Delete a single resource; idempotently returns success when it does not exist |
| `delete_k8s_collection` | Write | HIGH | `clusterId`, `apiGroup`, `resource`, `namespace` (optional), `labelSelector` / `fieldSelector` (optional), `propagationPolicy` (optional) | Delete an entire resource collection; without a selector this deletes every object of that type in the namespace — pass `Foreground` when deleting a PVC collection |
| `restart_workload` | Write | MEDIUM | `clusterId`, `namespace`, `kind`, `name`, `dryRun` (optional) | Restart a workload (rollingly recreate Pods) |
| `scale_workload` | Write | MEDIUM | `clusterId`, `namespace`, `kind` (deployment / statefulset), `name`, `replicas`, `dryRun` (optional) | Change the replica count of a workload |
| `rollback_workload` | Write | MEDIUM | `clusterId`, `namespace`, `kind`, `name`, `revisionToRollback` (optional) | Roll back to a historical revision (Deployment only); without a revision it rolls back to the previous one |
| `drain_node` | Write | HIGH | `clusterId`, `nodeName`, `force` (optional), `gracePeriodSeconds` (optional), `dryRun` (optional) | Drain a node: mark it unschedulable first, then evict all its Pods; `force=true` ignores PodDisruptionBudget |
| `evict_pod` | Write | HIGH | `clusterId`, `namespace`, `podName`, `force` (optional), `gracePeriodSeconds` (optional), `dryRun` (optional) | Evict a single Pod |
| `exec_pod_change` | Write | HIGH | `clusterId`, `namespace`, `name`, `command`, `container` (optional), `timeoutSeconds` (optional) | Run an arbitrary command inside a container (including state-changing ones) |
| `run_debug_pod` | Write | MEDIUM | `clusterId`, `namespace`, `image`, `name` (optional), `command` (optional), `env` (optional), `resources` (optional), `ttlSeconds` (optional), `dryRun` (optional) | Create a one-shot debug Pod (`restartPolicy=Never` + TTL cleanup) when there is no Pod to exec into; **off by default**, the image must be on the administrator allowlist |
| `silence_create` | Write | MEDIUM | `clusterId`, `matchers`, `endsAt`, `comment`, `startsAt` (optional), `dryRun` (optional) | Create an alert silence; matchers must contain an exact namespace match and `endsAt` is required with a maximum duration |
| `silence_delete` | Write | LOW | `clusterId`, `silenceId`, `dryRun` (optional) | Revoke an alert silence (revoking restores alert notifications) |

::: tip The danger level only affects how prominently it is shown
`LOW` / `MEDIUM` / `HIGH` decide how prominently the approval UI highlights a step — **not whether approval is required**: every write goes through a plan. See [danger level mechanism](./danger-levels).
:::

## The Change Plan Tool `plan`

`plan` is the only tool of the plan domain; `action` selects the step:

| Tool | Category | Key parameters | Purpose |
|---|---|---|---|
| `plan` | Approval | `action` (required) plus each action's own parameters | The only entry for change plans: create, append, submit, wait and execute write operations |

What each `action` does:

| `action` | Key parameters | Purpose |
|---|---|---|
| `create` | `description`, `taskId` (recommended), `taskTitle` (optional) | Create an empty plan and return `planId`; `description` is shown at the top of the approval page |
| `append` | `planId`, `tool`, `args`, `description`, `dangerLevel` (optional) | Append a write operation as one step; a dry-run rehearsal runs before it is accepted |
| `describe_step` | `tool` (optional; omit for all) | Inspect a write tool's parameter contract (write tools are not in the tool list, so fetch them on demand) |
| `finalize` | `planId` | Submit the plan into pending-approval; it becomes visible and approvable in the Kuboard UI |
| `apply_now` | `description`, `steps` (1-10 items) | One call doing create → append × N → finalize; executes immediately when the auto-approve policy matches, otherwise stops at pending approval |
| `apply` | `planId`, `approvalToken` (optional) | Execute after approval; when the token is omitted the server reads the plan's already-issued token |
| `await` | `planId`, `waitSeconds` (1800 recommended), `sinceSeq` | Block until the approval / execution result arrives; returns `nextAction` telling the agent what to do next |
| `await_batch` | `planIds` (1-20), `waitSeconds`, `cursor`, `waitFor` | Batch wait: returns as soon as any plan is actionable or terminal; the whole batch uses one waiter slot |
| `status` | `planId` | Read each step's approval result and the `approvalToken` |
| `events` | `cursor`, `limit`, `scope` (task / user), `taskId`, `planIds` | Pull approval / execution events for a scope by cursor (pull mode) |
| `await_events` | `cursor`, `waitSeconds`, `scope`, `taskId` | Block until any new event appears in the scope; same payload as `events` plus `timedOut` |

Plan status flow: `CREATED` (being built; visible in the list but not approvable) → `PENDING` (awaiting approval) → `APPROVED` → `APPLYING` → `APPLIED` / `PARTIAL_APPLIED` / `FAILED`, plus `REJECTED` (rejected), `CANCELED` (canceled), and `EXPIRED` (expired).

::: tip Usage suggestions
- Write operations must be added to a plan first: `append` only accepts the 13 write tools listed above
- To reduce the number of approvals, combine the changes under the same purpose into a single plan
- After the approval result arrives the agent should follow the returned `nextAction` rather than stopping to ask you
- Wait with a large value in one call (`waitSeconds=1800`): waiting is event-driven, so approval returns immediately — do not burn tokens with short polling
:::

## Tools That Must Be Enabled First

Some tools depend on external components or are off by default and only appear in the tool list once enabled:

| Tool | Prerequisite |
|---|---|
| `prometheus_*` | Turn on the master switch under **System Settings → MCP Server → Prometheus Tools**, and at least one reachable cluster must resolve a Prometheus |
| `loki_*` | Turn on **MCP Server → Logs (Loki)** and make a Loki backend discoverable |
| `alerts_list` / `silences_list` / `silence_*` | Turn on **MCP Server → Alerts (Alertmanager)** |
| `get_node_logs` / `get_node_stats_summary` | The cluster credential needs `nodes/proxy:get` and kubelet must enable node log query; can be turned off entirely in the Node diagnostics card |
| `exec_pod` / `exec_pod_change` | Enable **MCP Server → High-risk tools → Pod command execution** and choose a command policy |
| `run_debug_pod` | Enable **MCP Server → High-risk tools → Debug Pod** and configure the image allowlist |

## Metrics and Prometheus Queries

::: tip Prerequisites
- The node / Pod metrics tools require **metrics-server** installed in the cluster; without it they return an error like "metrics.k8s.io unavailable"
- The Prometheus tools need a data source configured under **System Settings → MCP Server → Prometheus** first, see [server configuration](./server-config); unconfigured tools return a disabled notice
:::

Prometheus queries are subject to cluster RBAC and rate limits: complex aggregate queries are rejected under the REJECT policy, and results exceeding the per-query series / points limit return `PROM_TOO_LARGE`. On failure the error code is passed through via `meta.errorCode`: `PROM_NOT_FOUND` (no Prometheus service found), `PROM_UNREACHABLE` (unreachable), `PROM_QUERY_ERROR` (query error), `PROM_AUTH_FAILED` (insufficient permission), `PROM_SCOPE_TOO_LARGE` (aggregation scope exceeds the limit).

Both metrics tools return normalized values: CPU converted to cores, memory to MiB — usable directly for alerting or comparison.

## Typical Usage Flow

Once your agent is connected, a conversation like "restart nginx for me" roughly goes through these steps; the only thing you need to do is the approval in the middle:

1. The agent calls `list_clusters` / `list_workloads` to locate the cluster and workload — read tools return immediately, no involvement needed from you
2. The agent calls `plan(action="create")` to create a change plan, adds write operations such as `restart_workload` via `plan(action="append")`, then submits with `plan(action="finalize")`
3. The agent blocks on `plan(action="await")` while you see the plan in the pending list in the Kuboard UI, review the objects and parameters, and approve
4. The agent follows the returned `nextAction` and calls `plan(action="apply")` to execute; you can watch the progress and final result in the UI (all succeeded or partial failure)

## Related Pages

- [MCP usage overview](./index)
- [Server configuration](./server-config) (tool switches, Prometheus / Loki / Alertmanager data sources, rate limits)
- [Change approval flow](./approval-flow) (submit → approve → execute, the full flow)
- [Danger level mechanism](./danger-levels) (danger level grading and HIGH operation details)
