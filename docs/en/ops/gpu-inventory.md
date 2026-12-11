---
description: "GPU Compute: per-cluster card types, allocated / free / pending, node / namespace / workload drill-down, the three 'unavailable' states, permissions, the cross-cluster tightness ranking and a 30-day trend"
---

# GPU Compute

Open **Ops & Observability → GPU Compute** to answer three questions: **where the cards are, who is holding them, and whether there is any left**.

It is meant for capacity planning: checking headroom before rolling out a new model, spotting cards that are allocated but idle, and finding out why a batch of Pods is stuck waiting for a GPU. Card counts and allocation come entirely from Kuboard's cluster cache — **no extra collector is required**. Per-node GPU utilization and memory curves come from DCGM metrics inside the cluster, which is a separate pipeline: without dcgm-exporter the page still shows counts and allocation, it just does not draw utilization.

## Opening the page

1. Sign in and go to **Ops & Observability → GPU Compute**;
2. The page requires **list** on `cluster.kuboard.cn` → `gpu-inventory`; card types and allocatable cards additionally require cluster-scoped **nodes list** (see [Configuring permissions](#configuring-permissions));
3. The menu item can be disabled in **System Settings → Menu Settings**.

<!-- screenshot-todo: GPU Compute first screen: cluster card grid (card types / allocated / free / pods) plus the node-dimension table of the selected cluster -->

The page has two parts: the **cluster card grid** (cross-cluster tightness ranking) and the **drill-down area** (node / namespace / workload, switched in place).

## Reading the page

### Cluster cards (cross-cluster ranking)

- Cards are ordered by **tightness**: free cards ascending → allocated descending → cluster ID. Unreadable clusters (no node authority / syncing / timed out) **come last** — "unknown" must not read as "most constrained".
- Each card shows: card types (up to 4, the rest collapsed into **+N**, click to expand), allocated / free / pods.
- When Pods are waiting for a GPU, a separate line at the bottom of the card reads "**N more pods are waiting for a GPU**" (not mutually exclusive with allocated — see below).
- The ranking is a single aggregate request: a slow cluster (10s timeout) is marked unavailable without affecting the others.

### Three drill-down dimensions

| Dimension | One row is | Sortable by | Extra action |
| --- | --- | --- | --- |
| Nodes | card type, allocatable / allocated / free and pod count of one node | allocated / free / card type / pods | click the row to open the GPU utilization drawer |
| Namespaces | allocated cards, memory, compute, pod count and share of one namespace | allocated / pods | click the namespace to open the 30-day trend |
| Workloads | allocated cards of one Deployment / StatefulSet / DaemonSet (or the "unattributed" bucket) | allocated / pods | click the name to jump to the detail page |

- **Search** filters by node name / namespace / workload name, case-insensitive and fuzzy; an empty keyword means no filter, and zero matches shows a hint to change the keyword or reset.
- **Sorting** toggles by clicking a header; **missing values always sort last in both directions** ("unknown" should not read as "smallest"). Switching to a dimension without the free / card-type columns reverts to "allocated descending".
- The "**unattributed (bare Pods / Jobs)**" bucket holds Pods that do hold a GPU but do not belong to one of the three workload kinds.

## "Allocated" is not "in use"

| Metric | Meaning | Source |
| --- | --- | --- |
| Allocatable | Total **allocatable** GPUs reported by nodes | sum of GPU keys in node `status.allocatable` |
| Allocated | Sum of **declared** GPU requests of all Pods | non-terminal Pods' `requests` (falls back to `limits`, max over init containers) |
| Free | allocatable − allocated, floored at 0 | computed |
| Utilization / memory | What the cards are **actually** doing | DCGM metrics from the in-cluster Prometheus (dcgm-exporter required) |

"Allocated" is **demand**, not measured utilization: a Pod that requested a whole card but is idle or still loading is still counted as allocated. Only with dcgm-exporter does the page show utilization; the node drawer then flags "**allocated but idle**" when the 15-minute average is very low while cards are allocated.

::: tip Allocatable is not capacity
kubelet reservations make a node's `capacity` higher than its `allocatable`; Kuboard only counts `allocatable` so reserved cards are not presented as available.
:::

When allocated exceeds allocatable, the page shows **overcommitted** in red: the scheduler's accounting is already over the limit and a batch of Pods will stay Pending. Switch to the node dimension to see which machine is overcommitted.

## Why "allocated / free / N more waiting" are not contradictory

The three numbers are **three independent facts**, not an equation:

- **Allocated**: demand already accounted for by the scheduler — **including Pending Pods that request a GPU** (Kubernetes accounts for the request, not for whether it is running);
- **Free**: allocatable − allocated;
- **N more Pods waiting**: those Pods are already part of allocated, they simply **have not been scheduled onto a node yet**.

So do not read it as "allocated + waiting = total", and do not add them up. The card only turns amber when cards are exactly saturated **and** Pods are waiting (queued, still self-healing); only overcommitment is red; everything else stays neutral — real idleness should not be painted as an emergency.

::: warning Unreadable is not zero
A `-` in a numeric column means **unavailable** (no permission / syncing / missing data), not zero cards. When the pending count is unknown, "0 Pods waiting" is not displayed either.
:::

## The three "unavailable" states

| Page message | Reason code | Why it happens | What to do |
| --- | --- | --- | --- |
| Syncing · "Data is syncing" | `syncing` | After an upgrade the cluster cache has not finished a full sync, so the GPU request column is still empty | Use the on-page "go to sync status and restart full sync" button; numbers appear after one full sync round (minutes on large clusters) |
| No permission · "No node read permission" | `no-node-authority` | Your account lacks cluster-scoped **nodes read** permission, so card types and allocatable counts are **not shown** (total card counts are sensitive; Kuboard fails closed) | Ask an administrator to grant "Nodes → view"; namespace and workload dimensions remain visible (scoped to namespaces you may read) |
| Cache not ready | `cache-not-ready` | The cluster cache is not healthy (sync failed / first import unfinished) | Check [Platform Health](./health-diagnostics) for sync issues, or use "Restart full sync" |
| "Unavailable" | others | Missing response / parse failure, etc. | Click "Retry"; if it persists check cluster cache state in [Platform Health](./health-diagnostics) |

The page also lists **gaps** (what this screen is missing). Each is a checkable cause, not an error:

| Gap | Meaning | What to do |
| --- | --- | --- |
| `node-authority` | No node authority; card types and allocatable counts were not computed | Grant nodes read |
| `cache-not-ready` / `syncing` | Cache not ready / GPU requests not synced yet | Wait for sync or restart full sync |
| `unparsable-nodes` | Some node objects could not be parsed; counts may be low | Check whether those node objects were rewritten into an invalid shape |
| `workload-scan-truncated` | Workload attribution only scanned part of the namespaces (max 50) | Expected; narrow your focus |
| `namespaces-truncated` | The namespace list was truncated at the cap (500 rows) | Use search to narrow |
| `metrics-unavailable` | No DCGM GPU metrics in the cluster (no dcgm-exporter / different names / query failed) | See Common issues below and the health finding `gpu-metrics-missing` |

The node drawer additionally reports `metrics-node-unlinked`: DCGM's `Hostname` does not match the node name, so that node's utilization cannot be linked. Kuboard matches exactly and never guesses; make dcgm-exporter report a `Hostname` identical to the node name.

## Configuring permissions

`gpu-inventory` is a **Kuboard-level (kuboard scope)** resource; node and namespace data are scoped by **cluster / namespace** permissions. Three grants decide how deep you can see:

| To see | Permission required | Scope |
| --- | --- | --- |
| Open the page, see allocation and rankings | `cluster.kuboard.cn` → `gpu-inventory` → **list** | kuboard |
| Namespace / workload rows (only namespaces you may read) | `api` → `pods` → **list** | namespace |
| Card types, allocatable counts, node dimension | `api` → `nodes` → **list** | cluster |

How to grant (business view):

1. **System Management → Users & Permissions → Roles**, open the target role (or create one with the scope from the table above);
2. Open the role's **Privileges** tab and switch to **Business View**;
3. Expand **Ops & Observability → GPU Compute** and tick "view" (list), then save;
4. Grant nodes under **Nodes & Runtime → Nodes**; grant namespaces on the corresponding namespaced resources;
5. Bind the role to a user group — effective immediately, no restart.

::: tip Scope type cannot be changed later
Roles of kuboard / cluster / namespace scope cannot be converted into each other. To give one account both platform-level inventory and node reads, bind the roles of each scope to its user group separately.
:::

## 30-day trend

In the namespace dimension, click any row to open the **30-day trend**: a sparkline of the last daily sample of allocated cards.

- A daily snapshot is written hourly (overwriting the same day) and kept for **180 days**; the trend shows 30 days by default.
- **Missing dates are not filled with 0**: no snapshot means a gap, not "nothing was allocated".
- At least **2 days of data** are needed; right after deployment, "not enough history yet" is expected.

## Jumping to nodes / namespaces / workloads

- A node row's **node name** → node detail; clicking the row → the GPU utilization drawer (two distinct actions, so you never land on the wrong page).
- A namespace row → namespace detail; the trend button on the same row → the 30-day trend.
- A workload row → Deployment / StatefulSet / DaemonSet detail. Only these three built-in kinds are jumpable; the "unattributed" bucket and other kinds are not.
- Detail paths come from Kuboard's menu template: with no permission or no detail page, you are never sent to an empty page.

## Asking an AI assistant (MCP tool `gpu_inventory`)

Kuboard's MCP server exposes a read-only **`gpu_inventory`** tool backed by the **same conclusion** as the page (same analyzer), suited to planning questions like "how many cards are left in this cluster — can I add two 4-GPU replicas?".

| Parameter | Required | Description |
| --- | --- | --- |
| `clusterId` | yes | Cluster ID |
| `namespace` | no | Only this namespace; omit for the whole cluster |
| `workload` | no | Only this workload |

It returns `counts` (allocatable / allocated / free / pending / overcommitted), `pendingPodsByNamespace`, `namespaces`, `workloads`, `nodes` (at most 50 rows), `gaps`, `metricsAvailable`, plus a one-line summary. Usage notes:

- **`null` means unknown, not 0**: without node authority `allocatableGpu` / `freeGpu` are `null` and the summary says `unknown`;
- Tool permissions match the page (`gpu-inventory` list); namespace and node dimensions are scoped the same way;
- Waiting Pods are **already counted** in allocated — the agent must not add the two either.

## Common issues

**There are GPU nodes, yet the page shows `-` or "no permission".**
Check the reason code first: `syncing` means sync has not finished, `no-node-authority` means node permission is missing, `cache-not-ready` means the cache is not ready. None of them means "0 cards".

**Allocated is higher than the Pods actually running.**
Pending Pods that request a GPU are counted as allocated; also, when a container only sets `limits`, Kuboard falls back to `limits`.

**The card-type column is empty.**
Without node permission card types are not shown; with permission and still empty, the nodes carry no `*gpu*`-style labels (e.g. labels were cleaned up).

**The utilization column is always `-`.**
There are no DCGM metrics. Check `gpu-metrics-missing` in [Platform Health](./health-diagnostics) (it distinguishes "no Prometheus" from "Prometheus but no DCGM") and install dcgm-exporter following the command shown in the node drawer; hints disappear within 5 minutes after metrics are scraped.

**The trend dialog says permission denied.**
The trend is scoped by `api → pods : list`: you need read access to that namespace to see its history.

---

Further reading: cross-cluster elasticity risks in [Ops visualization](../guide/ops/); platform cache and sync issues in [Platform Health](./health-diagnostics); queue depth / KV cache / P99 in [Serving Metrics](./serving-metrics).
