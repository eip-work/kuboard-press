---
layout: home
hero:
  name: Kuboard V4
  text: Let agents act on Kubernetes. Keep control.
  tagline: Every agent change becomes a loop you can approve, audit, and undo — reads pass, writes require approval.
  image:
    src: /kuboard-hero.svg
    alt: Kuboard governable loop
  actions:
    - theme: brand
      text: See the loop
      link: '#governance'
    - theme: alt
      text: Quick Start
      link: /en/install/quickstart
features:
  - icon:
      src: /icons/feature-mcp.svg
      alt: Governable Loop
      width: 64
      height: 64
    title: Governable Loop
    details: Write tools are hidden from agents by default and must go through propose → approve → execute → audit → rollback — with one-time tokens, risk grading, and crash recovery.
  - icon:
      src: /icons/feature-install.svg
      alt: Quick Installation
      width: 64
      height: 64
    title: Quick Installation
    details: Spin up Kuboard with a single docker compose command. Supports MySQL / MariaDB / OpenGauss.
  - icon:
      src: /icons/feature-multi-cluster.svg
      alt: Multi-cluster Management
      width: 64
      height: 64
    title: Multi-cluster Management
    details: Built on Kubernetes 1.15 - 1.37, manage multiple clusters from one interface with cross-cluster queries.
  - icon:
      src: /icons/feature-security.svg
      alt: Secure & Controllable
      width: 64
      height: 64
    title: Secure & Controllable
    details: A clean authorization model, audit logging, and MFA bring enterprise-grade security.
  - icon:
      src: /icons/feature-cache.svg
      alt: High-performance Cache
      width: 64
      height: 64
    title: High-performance Cache
    details: Frequently used K8s objects are cached locally with fuzzy search and millisecond-level responses.
  - icon:
      src: /icons/feature-ha.svg
      alt: High Availability
      width: 64
      height: 64
    title: High Availability
    details: Multi-node deployment with load balancers, HA databases, and Redis distributed cache.
---

## Agent Read/Write Boundaries {#governance}

- **Reads** — an agent uses exactly the same permission scope as the user it acts for: what the user cannot see, the agent cannot see either, and every read passes the same permission check.
- **Read results** — Kuboard tidies the result up before handing it to the agent: lists come as a compact table with only the key columns, single objects keep only the key fields, results are paginated and never duplicated; ask for `detail=full` when you need the whole object.
- **Writes** — every change must first pass four automatic gates: **permission check, denied resources and cluster version, format (schema) validation, dry-run**. Any failure rejects the step outright. What passes then goes to **human approval** by default (low-risk steps may be auto-approved by policy, while sensitive resources such as RBAC, CRDs, webhooks and nodes always require a human); applying it also needs a one-time token and repeats the checks.
- **Audit & reports** — every execution and approval is recorded; you can review the related reports and tune the auto-approval policy as needed.

Under the hood it is still a full multi-cluster Kubernetes management UI — governance is a layer on top, not a replacement.

→ [Approval Flow](/en/mcp/approval-flow) · [Danger Levels & Confirmation Tokens](/en/mcp/danger-levels)

## Architecture Overview

<div style="margin: 32px 0;">
  <img src="/kuboard-architecture.svg" alt="Kuboard conceptual architecture: Users access via UI, AI Agents via MCP, CI tools via OpenAPI; Kuboard manages multiple Kubernetes clusters" style="display: block; margin: 0 auto; max-width: 880px; width: 100%; height: auto; border-radius: 20px; box-shadow: 0 8px 32px rgba(52, 87, 213, 0.1);" />
</div>

## Live Demo

<div>
  The online demo environment grants you <span style="color: red; font-weight: bold">read-only</span> access — only a subset of Kuboard's features is available.
</div>
<div style="padding: 10px; border: 1px solid var(--vp-c-divider); border-radius: 10px; margin: 10px 0px; background-color: var(--vp-c-bg-soft);">
  <a href="https://demo.kuboard.cn" target="_blank" rel="noopener">https://demo.kuboard.cn</a> <br/>
  <div style="width: 60px; display: inline-block; margin-top: 5px;">Username</div>
  demo <br/>
  <div style="width: 60px; display: inline-block;">Password</div>
  demo123
</div>
