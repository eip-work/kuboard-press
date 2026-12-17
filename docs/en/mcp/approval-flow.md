---
description: "Kuboard MCP's Agent Change Approval (Approval Flow): an agent first submits a change plan, you approve it in the Kuboard Web UI and the agent then continues automatically; covers the 5-phase flow, the one-time token, waiting and rollback rules"
---

# Agent Change Approval Flow

An agent cannot modify the cluster directly: it first submits a "Change Plan", and only after you approve it does the actual write happen.

This page is for **users who approve AI changes in the Kuboard Web UI** and **developers who configure the change flow for agents**. It expands on the "Agent Change Approval" section of the [MCP integration overview](./index).

## 5-Phase Flow Overview

A change plan's full approval flow (Approval Flow) consists of 5 phases, mapped to the various statuses of the plan on the server:

```mermaid
flowchart LR
    A["CREATED<br/>Agent appends steps"] -->|plan finalize| B["PENDING<br/>Waiting for manual approval"]
    B -->|Approve| C["APPROVED<br/>Issue one-time token"]
    C -->|plan apply| D["APPLYING<br/>Execute step by step"]
    D --> E["APPLIED<br/>All succeeded"]
    D --> F["PARTIAL_APPLIED<br/>Partially applied, cannot resume apply"]
    D --> G["FAILED<br/>First step failed"]
    B -->|Reject| H["REJECTED"]
    A -->|Timeout| I["EXPIRED"]
    B -->|Timeout| I
    C -->|Timeout| I
```

The plan moves forward one way along the arrows: the agent proposes a plan → you approve it in the UI → the agent receives the result and continues automatically → results are collected. Execution can land in one of three terminal states; "Rejected" or "Expired" voids the plan outright.

## Phase 1: The Agent Proposes a Plan

The agent builds and submits a plan with 3 actions of the `plan` tool:

1. **`plan(action="create", description=…)`** creates an empty plan. `description` is the purpose of the operation shown to the approver (e.g. "restore the nginx deployment and open its port"), displayed at the top of the approval screen; you may also pass `taskId` / `taskTitle`, which the approval page treats as a "same task" declaration to help group related plans into one change set. Without them, plans are still grouped automatically by shared objects, object references, or ownership labels.
2. **`plan(action="append", planId=…, tool=…, args=…, description=…)`** appends each object to be changed as a step of the plan. A **dry-run rehearsal** is performed before appending:
   - Rehearsal passes → the step enters the plan;
   - The cluster does not support dry-run (Kubernetes 1.15~1.17) → degraded pass;
   - Rehearsal fails → the step is rejected; the agent must fix the parameters and retry, or drop the object.

   When unsure which parameters a write tool takes, call `plan(action="describe_step", tool=…)` first — write tools are not in the tool list, so this is the only way to inspect them.
3. **`plan(action="finalize", planId=…)`** submits the plan so it appears on the approval page. After submission, no more steps can be appended; an empty plan cannot be submitted. On submission the server records the target objects' baseline so execution can verify whether they were modified (see "Target objects modified after the plan was created").

The tools that can be appended form the **write-operation whitelist** (also the criterion for "whether approval is mandatory"):

```json
["apply_k8s", "patch_k8s", "delete_k8s", "delete_k8s_collection",
 "drain_node", "evict_pod",
 "restart_workload", "scale_workload", "rollback_workload",
 "exec_pod_change", "run_debug_pod",
 "silence_create", "silence_delete"]
```

::: tip One plan = one operation intent
Try to aggregate all objects changed under one intent into the same plan, so you only approve once.
:::

## Phase 2: Approval in the Kuboard UI

After logging in to Kuboard, go to **"Agent Change Approval"** at the top of the left menu (path `/agent-change-plans`). Pending plans expand automatically, listing each step's purpose, cluster, namespace, resource, and action. You can perform three operations:

- **Approve all**: confirm without ticking anything — every step passes.
- **Approve selected**: untick the objects you do not want in the step checklist, then click **Approve Selected**. Unticked steps are skipped and nothing happens to them in the cluster; the confirm button is disabled when nothing is ticked.
- **Reject**: fill in a rejection reason (required) and the plan is voided — the cluster is not modified. Rejection is allowed in both the "pending approval" and "approved" states.

::: tip Approval must be done by you
Approving, rejecting, rolling back, and deleting plans only accept a **browser session**. The access key (Access Key) used by the agent is rejected for these operations — otherwise an agent could approve its own plan and the approval gate would mean nothing. Read-only queries are not affected.
:::

### Extending the pending-approval validity

You can push a pending plan's deadline back when needed (e.g. approval across shifts, or plans prepared before a maintenance window):

- **Only non-expired pending plans can be extended**: approved, expired, rejected/cancelled, or "never expires" plans cannot be extended;
- **Only the plan owner, in a browser session**: the agent's access key cannot extend a plan (otherwise an agent could single-handedly stretch the approval window);
- **Extension does not refresh the object baseline**: if the target object is modified after the extension, execution is still blocked (see "Target objects modified after the plan was created");
- **Limits apply**: at most **3 extensions** per plan, at most **24 hours** each, and at most **72 hours** in total; the UI explains the reason when the limit or the plan state prevents it.

To abandon a submitted plan, reject it (cancellation is not currently open to users).

## Phase 3: The Approval Result Is Returned

Once you approve, the result is returned to the waiting agent automatically — **you do not have to copy any token by hand**:

- The agent blocks on **`plan(action="await", planId=…, waitSeconds=1800, sinceSeq=…)`** waiting for your approval result. Waiting is event-driven: approval returns immediately, so give it the full budget (up to 1800 seconds); when continuing, pass the previous `latestSeq` back as `sinceSeq`.
- Every return carries a **`nextAction`** telling the agent what to do next:

| `nextAction` type | When it appears | What the agent should do |
| --- | --- | --- |
| `loop` | Still waiting for approval / executing | Call `plan(action="await")` again immediately (with `sinceSeq`) |
| `call_tool` | Approved | Call the next step named by `nextAction` (usually `plan(action="apply")`) |
| `stop` | Reached a terminal state | Report the result and finish |

A wait timeout (`timedOut=true`) is not an error — the agent should keep waiting rather than come back to you. Concurrent waits are subject to a quota (2 per user, 32 globally); when exceeded the call returns "busy" immediately without holding a request thread.

## Phase 4: The One-Time Token

After approval, the server issues a **one-time token** (approval token) for that plan. Token rules:

| Rule | Description |
|---|---|
| Format | `at-{uuid}`, e.g. `at-9f2c8e6d…` |
| Validity | 15 minutes by default (an administrator can adjust it under "Plan validity"); after that execution is rejected and re-approval is required. Even if pending approval is set to "never expires", the token always has its own deadline |
| One-time | Consumed on execution; a second use errors out |
| Bound to the plan | Only usable for the plan it belongs to; a token from another plan is rejected |
| Holder only | Only the user who owns the plan can execute with it |
| Idempotent re-read | Approving again does not issue a new token — the original is returned |

After receiving the approval result, the agent calls **`plan(action="apply", planId=…)`** to continue execution. The token may be omitted — the server automatically reads the still-valid token already issued for that plan; `plan(action="status", planId=…)` also returns the token.

::: warning The token is a write authorization
The token is equivalent to authorization to write to the cluster — do not leak it to anyone other than the plan owner; use it within its validity window, after which re-approval is needed.
:::

## Phase 5: Step-by-Step Execution

During execution, the server advances through the steps in order:

- It validates that the token matches the plan and has not expired, then executes each step;
- Every completed step refreshes the execution progress on the approval page;
- **The first failure stops everything**: all remaining steps are marked as skipped.

Execution lands in one of three terminal states:

| Execution result | Terminal state |
|---|---|
| All steps succeeded | `APPLIED` |
| Partial success (stopped at the first failure) | `PARTIAL_APPLIED` |
| The very first step failed | `FAILED` |

::: danger No resuming apply after a partial success
If apply fails midway or the process is interrupted, the unexecuted steps are not retried automatically and you are never asked "should I continue" — you must create a new plan and go through the full approval again. This is deliberate, to avoid retrying failed changes without your knowledge.
:::

Special skip rules during execution:

- Steps unticked during partial approval → skipped;
- Steps that already succeeded or were already skipped → skipped (idempotent);
- Steps whose dry-run failed but that stayed in the plan → turned into skipped at execution time.

## Target objects modified after the plan was created

Between submission and execution, a target object may be modified by someone else (a colleague, another controller, or another agent). Kuboard compares the target against the "object baseline recorded when the plan was created" before executing:

- **Approval page warning**: when a pending plan's target object has changed, the page shows "the target object was modified after the plan was created"; the approve button remains available, but an extra confirmation explains that "executing directly will overwrite these changes".
- **Execution is blocked**: at execution time the server re-checks before consuming the token; if the target object has changed, execution is refused, **the token is not consumed**, and the error names the object plus "create a new plan".
- **Create a new plan**: if the change is still wanted, let the agent create a new plan and approve it again; do not reuse the old plan.
- **Only content changes count**: object status and similar controller churn are not treated as changes, so they do not trigger false positives.
- **Older plans are not covered**: plans created before the upgrade have no baseline and behave as before; create plans after the upgrade to get this protection.

## Collecting Results

Once the plan reaches a terminal state, everyone collects the results:

**Agent side**

- The execution call returns the plan's terminal state with `applied` / `failed` / `skipped` counts, plus each step's status and error message;
- `plan(action="status", planId=…)` is used before execution to check which objects were approved / skipped.

**User side (UI)**

- The list and detail views show each step's dry-run and execution result;
- **Rollback**: only valid for `PARTIAL_APPLIED` / `APPLIED` plans and only for `apply_k8s` steps that captured a pre-change snapshot — one click restores the previous state; created objects (which did not exist before) cannot be rolled back automatically;
- **Delete**: only allowed for plans that are "expired and not entirely successful" (physical deletion, unrecoverable); successfully executed plans are kept forever as evidence of the change.

## Multiple Plans: Batch Waiting and Change Sets

A single conversation often produces several plans — "restart these three Deployments" becomes three of them. Kuboard provides two groups of tools for that.

### Batch waiting (known planIds)

When the agent already holds a list of planIds, **`plan(action="await_batch", planIds=[…])`** waits for 1 to 20 plans at once:

- it returns as soon as **any one** of them is approved or reaches a terminal state — it does not wait for all of them;
- the whole batch consumes a **single** waiter slot (shared with the per-plan `plan(action="await")`), so batching never eats extra quota;
- the response carries a `nextActions` array to execute in order: for each approved plan call `plan(action="apply")`; if some plans are still pending, immediately call this action again with the arguments from the `loop` action; when all are terminal, `stop`;
- if any planId does not exist or does not belong to the current user, the call is **rejected as a whole** — partial information is never returned.

### Task-scoped event stream (no planId up front)

When the agent does not know the plan IDs up front (plans are created while the session runs), use the event-stream actions:

| Action | Purpose |
| --- | --- |
| `plan(action="events", cursor?, scope?, taskId?)` | Pull approval / execution events of every plan within your permissions by cursor (pull mode). `scope=task` (default) shows only the current task, `scope=user` shows all plans of the user |
| `plan(action="await_events", cursor?, scope?, taskId?, waitSeconds?)` | Block until any new event appears within the scope; returns the same structure plus `timedOut` |

`scope=task` requires a `taskId` — the same value passed to `plan(action="create")` (`taskId` / `taskTitle`). This keeps concurrent conversations of the same user from seeing each other's plans.

The typical loop is `events` → handle events → `await_events(nextCursor)` → back to `events`. Both actions return a `nextCursor` that is passed back verbatim; `timedOut=true` is not an error — just call again immediately.

::: tip The approval page groups plans into change sets
The Kuboard approval page organizes plans into **change sets** (one change set = the thing being done): membership is derived from a shared task declaration (`taskId` / `taskTitle`), shared target objects (changing the same resource), object references (e.g. Ingress → Service, ConfigMap → Pod), and ownership labels (Helm release, `app.kubernetes.io/instance`, etc.). Same client and similar descriptions are sorting hints only and never merge plans by themselves. A change set shows its member count, pending count, earliest expiry and resource-conflict hints, and supports batch approve, rejecting the whole set, rolling back applied plans, plus manual merge / split (manually adjusted sets are not re-grouped automatically). Plans without a `taskId` are not dumped into an "ungrouped" bucket: they are grouped automatically when object or reference evidence exists, and stand alone only when there is none.
:::

## Timeouts and Recovery

::: tip
- A pending plan automatically expires if it is not processed within **30 minutes** (default), and the list status becomes "expired"; plans in the "building / pending approval / approved" states turn into expired when read. An administrator can adjust this under **System Settings → MCP Server Policy → Plan validity**; with "never expires", plans are not expired automatically.
- **"Never expires" only applies to pending approval**: after approval, the token still expires according to the "post-approval execution validity" (default **15 minutes**, adjustable) and remains one-time.
- A non-expired pending plan can have its **validity extended** (at most 3 times, 24 hours each, 72 hours in total); extending only pushes the deadline back and does not refresh the object baseline.
- If the target object has been modified since the plan was created, execution is blocked and a new plan is required; older plans created before the upgrade are not covered by this check.
- An apply that fails midway enters the `PARTIAL_APPLIED` terminal state — it can neither be batched further nor resumed; a new plan is required.
- Each user may hold at most **50** non-terminal plans at a time.
:::

## How Danger Levels Relate to Approval

Every plan and step carries a danger level:

| Level | Meaning |
|---|---|
| `LOW` | Read-only tools / revoking an alert silence |
| `MEDIUM` | apply / patch / single-resource delete / restart / scale / rollback |
| `HIGH` | Bulk deletion, node drain, Pod eviction, running arbitrary commands in a container |

The danger level only affects how prominent the hint is in the approval UI (`LOW` blue / `MEDIUM` yellow / `HIGH` red); it **does not decide whether approval is mandatory**.

::: warning Whether approval is mandatory is decoupled from the danger level
The criterion is the **write-operation whitelist**: every MCP tool that performs a persistent write to the cluster is on that whitelist and must go through plan approval, regardless of its danger level — an operation marked `LOW` cannot bypass approval. Write tools never appear in the tool list, and **there is no switch to turn approval off**; whether a plan is auto-approved is decided by the "Agent approval policy" (auto-approve rules / shadow mode, off by default). See [danger level mechanism](./danger-levels) and [server configuration](./server-config).
:::

## Related Pages

- [MCP usage overview](./index)
- [MCP tools reference](./tools)
- [Danger level mechanism](./danger-levels)
- [Server configuration](./server-config)
