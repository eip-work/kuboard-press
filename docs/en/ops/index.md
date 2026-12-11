---
description: "Kuboard operations overview: audit and audit policies, terminal / logs / file browser, NodeShell / Debug Container, KuboardProxy, SSE, GPU compute and inference topics"
---

# Operations

This section is for Kuboard administrators and troubleshooting. It follows two main lines: **what happened** (audit log and audit policy) and **how to get in** (terminal, logs, file browser, NodeShell, Debug Container, KuboardProxy). It also covers **capacity and inference**: GPU inventory, the pre-save inference preflight, and inference serving metrics.

## Topics

| Topic | What it covers | When to use it |
| --- | --- | --- |
| [GPU Compute](./gpu-inventory) | Card types, allocated / free / pending, node / namespace / workload drill-down, cross-cluster tightness ranking and a 30-day trend | GPU capacity planning; "not enough cards" or "cards allocated but idle" |
| [Inference Preflight](./inference-preflight) | 7 risk checks before saving a Deployment / StatefulSet / DaemonSet, plus what "not evaluated" (gaps) means | Self-check before rolling out a model server |
| [Serving Metrics](./serving-metrics) | Queue depth, KV cache and P99 latency from vLLM / SGLang `/metrics` (ServiceMonitor) | Finding out "why is it slow", whether more replicas or memory are needed |

The remaining operations topics — audit log / audit policy, platform health diagnostics, configuration backup, terminal, logs, file browser, NodeShell, Debug Container, KuboardProxy and SSE — are listed in the left sidebar under **Operations**.
