---
title: Runs, Approvals and Recovery
archetype: product
status: active
owner: Shailesh Rawat
maintainer: Shailesh Rawat
version: 0.1.0
tags:
  - dax
  - product
  - runs
last_reviewed: 2026-08-19
---

# Runs, Approvals and Recovery

> **Terminal reasons note**: the canonical terminal-reason enum is
> `workflows/types.ts:21-33` (`workflow_completed`, `workflow_failed`,
> `workflow_signed_off`, `workflow_rejected`, `workflow_expired`,
> `workflow_cancelled`, `execution_error`, `permission_denied`, `timeout`,
> `contract_mutation`). `server/run-contract.ts:15-26` declares the same enum
> independently. In `packages/dax/src/state/events/run-reducer.ts`,
> `approval_denied` (`:2156-2167`) settles a non-terminal run as `failed` with
> error code `approval_rejected` (not `cancelled`), whereas `approval_resolved`
> (`:1913-1992`) with decision `approved | rejected | expired | cancelled`
> clears the pending approval and returns a non-terminal run to `running` (or
> `queued` for unstarted grant-review runs) once no pending approvals remain;
> operator cancellation maps to `workflow_cancelled`.

A practical guide to the core objects you'll encounter when using DAX.

## What Is a Run?

A run is a single execution of a workflow. When you type an intent into DAX, it creates a run that tracks everything: the plan, the steps, the approvals, and the outcome.

### Run Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Created: Intent submitted
    Created --> Compiled: Contract built
    Compiled --> Queued: Ready to execute
    Queued --> Running: Execution starts
    Running --> WaitingApproval: Step needs approval
    WaitingApproval --> Running: Human approves
    WaitingApproval --> Failed: Human denies
    Running --> Completed: All steps finished
    Running --> Failed: Error or mutation detected

    style WaitingApproval fill:#e8a838,stroke:#c07d1a,color:#fff
    style Completed fill:#5cb85c,stroke:#3d8b3d,color:#fff
    style Failed fill:#e85d5d,stroke:#a33,color:#fff
```

### Terminal States

A run is **terminal** when it reaches one of:

| Status      | Meaning                                               |
| ----------- | ----------------------------------------------------- |
| `completed` | All steps executed successfully                       |
| `failed`    | An error occurred, a contract mutation was detected, or an approval was denied |
| `cancelled` | The operator cancelled the run                        |

Terminal runs **cannot be recovered**. To retry, create a new run with the same intent.

> The terminal *states* above are a readable grouping. The authoritative
> terminal *reasons* are the enum in `workflows/types.ts:21-33`; see the
> "Terminal Reasons" table below.

### Non-Terminal States

A run is **non-terminal** when it's in one of:

| Status             | Meaning                          |
| ------------------ | -------------------------------- |
| `created`          | Run created but not yet compiled |
| `compiled`         | Contract built, ready to queue   |
| `queued`           | Waiting for execution slot       |
| `running`          | Actively executing steps         |
| `waiting_approval` | Paused for human approval        |

Non-terminal runs **can be recovered** — DAX reads the event log and picks up where it left off.

## What Is an Intervention?

An intervention is an **explicit operational block** that requires human resolution to proceed. While all approvals pause execution, interventions identify specific *reasons* for the pause that go beyond generic permissions.

### Intervention Types

- **Ambiguity**: DAX is unsure about the operator's intent or has multiple valid paths forward.
- **Recovery**: An automated execution failure requires manual correction to resume.
- **Risk Escalation**: A series of low-risk actions has accumulated into a high-risk scenario.
- **Policy Violation**: An action was blocked by automated rules and requires a human override.

Interventions are trackable entities with a status (`requested` -> `resolved`). They ensure that "why we are paused" is always transparent to the operator.

## What Is a Speculative Preview?

Before you approve a high-risk action (like `edit` or `apply_patch`), DAX provides a **Speculative Preview** (also called a Proposed Change).

### How it works

1. DAX calculates the exact diff it intends to apply.
2. The workstation projects this diff into the **Diff Pane** before any files are touched.
3. You review the "Proposed Change" alongside the historical execution trace.
4. Your approval applies the change; your denial discards the speculation.

This ensures that DAX never performs a "blind write." Every modification is evidenced and reviewed before it hits your filesystem.

## What Is an Approval?

An approval is a **pause** in execution when DAX encounters a risky step.

### When Approvals Appear

```mermaid
graph TB
    Step[DAX proposes a step] --> Risk{Risk level?}
    Risk -->|Low| Auto[Execute immediately]
    Risk -->|Medium| Preview[Show preview + ask]
    Risk -->|High| Block[Block + ask]
    Preview --> Decision{Your decision}
    Block --> Decision
    Decision -->|Approved| Execute[Execute]
    Decision -->|Denied| Skip[Block action / fail if approval_denied]
    Decision -->|Needs more info| Inspect[Inspect context]

    style Auto fill:#5cb85c,stroke:#3d8b3d,color:#fff
    style Preview fill:#f0ad4e,stroke:#c07d1a,color:#fff
    style Block fill:#e85d5d,stroke:#a33,color:#fff
```

> **Reducer note:** A tool-level denial via `approval_resolved` (`decision: "rejected"`) blocks the action and returns a non-terminal run to `running` (so the workflow can recover or stop cleanly), whereas a run-level `approval_denied` event (`run-reducer.ts:2156-2167`) settles the run immediately as `failed` (`approval_rejected`).

### Local DAX workspace

Run `dax web` from a Git project to see its worker runs and pending reviews. The workspace opens in a dark theme; use the theme button to switch to light. The rail on the left switches between Home, All runs, the Review queue, and a Project page that shows the repository, whether launching is on, the available workers, saved paths and checks, and keyboard shortcuts. Press Ctrl+K (⌘K on macOS) for the command palette, which finds runs and actions, and press ? for the list of shortcuts.

At desktop widths, the workspace shows run history, the selected task, and its review side by side. Drag the divider, or focus it and use the arrow keys, to resize the review panel, and use the panel buttons to widen or hide it. In a narrow window, such as a 520-pixel side panel, use the history button to open runs and **Task** or **Review** to switch views.

Each run reads as a thread: your task, then DAX's status, a summary of changed files, and a short list of milestones with how long each step took. Expand **All events** for the full timestamped log. The review panel shows changed files with line counts, the saved patch with options to expand, collapse, or wrap it, check output, and the approval request. The browser cannot approve or deny a patch: copy the `dax approvals` command it shows and decide in the DAX CLI.

To start a task from the browser, configure `DAX_SERVER_PASSWORD` before launching `dax web`. Without it the workspace is read-only and says so under the composer. Describe the task, choose a worker, set **Paths** and **Checks** in the tray under the composer, and press Enter. Starter templates can fill these in for you, and the paths and checks you launch with are offered again next time. DAX validates the paths and checks before it starts the run and shows any problem under the composer.

### Approval Flow in Soothsayer

If you're using Soothsayer (the web dashboard), approvals appear in the **Inbox**:

1. A step hits an approval gate
2. Soothsayer shows the step details, risk level, and affected files
3. You approve or deny
4. Execution resumes or skips

### Approval via FastMCP

If you're using DAX programmatically, approvals can be resolved via the FastMCP substrate:

```bash
# List pending approvals
curl -X POST http://localhost:4730/ \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "run.approvals.list",
      "arguments": { "runId": "run-abc123" }
    }
  }'

# Resolve an approval
curl -X POST http://localhost:4730/ \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "name": "run.approvals.resolve",
      "arguments": {
        "runId": "run-abc123",
        "approvalId": "approval-xyz",
        "decision": "approve",
        "actorId": "operator-1",
        "comment": "Safe to proceed"
      }
    }
  }'
```

## What Is a Contract?

A contract is the **compiled rule set** for a run. It defines:

- which tools are available
- which files can be touched
- what risk level applies
- which steps require approval

### Contract Mutation

If the AI tries to do something the contract doesn't allow, DAX detects a **contract mutation**:

```mermaid
graph LR
    AI[AI proposes step] --> Check{Against contract}
    Check -->|Allowed| Execute[Execute]
    Check -->|Not allowed| Mutation[Contract mutation<br/>detected]
    Mutation --> Fail[Run failed<br/>reason: contract_mutation]
    Mutation --> Log[Violation logged]

    style Mutation fill:#e85d5d,stroke:#a33,color:#fff
    style Fail fill:#e85d5d,stroke:#a33,color:#fff
    style Execute fill:#5cb85c,stroke:#3d8b3d,color:#fff
```

Contract mutations are the primary safety mechanism. They ensure the AI stays within the boundaries defined at run creation.

## What Is Recovery?

Recovery is the process of **resuming a non-terminal run** from its event log.

### When to Recover

```mermaid
graph TB
    Run[Run is non-terminal] --> Reason{Why?}
    Reason -->|Crash| Rec1[Process died mid-flight]
    Reason -->|Timeout| Rec2[Step exceeded time limit]
    Reason -->|Disconnect| Rec3[Connection lost]
    Reason -->|Restart| Rec4[System restarted]
    Rec1 --> Recover[Use recovery]
    Rec2 --> Recover
    Rec3 --> Recover
    Rec4 --> Recover
    Recover --> Reconstruct[Read event log]
    Reconstruct --> Resume[Resume from last state]

    style Recover fill:#4a90d9,stroke:#2c5f8a,color:#fff
    style Resume fill:#5cb85c,stroke:#3d8b3d,color:#fff
```

### How Recovery Works

DAX reads the event log, reconstructs the run state (status, steps, pending approvals), and continues execution from where it left off.

### Recovery via FastMCP

```bash
# Get recovery summary
curl -X POST http://localhost:4730/ \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "run.recovery.get",
      "arguments": { "runId": "run-abc123" }
    }
  }'

# Execute recovery (non-terminal runs only)
curl -X POST http://localhost:4730/ \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "name": "run.recovery.execute",
      "arguments": { "runId": "run-abc123" }
    }
  }'
```

## Terminal Reasons

When a run fails, DAX records a **terminal reason**:

| Reason              | Meaning                                       |
| ------------------- | --------------------------------------------- |
| `contract_mutation` | AI tried to do something outside the contract |
| `permission_denied` | A permission gate was not satisfied           |
| `timeout`           | A step or the run exceeded its time limit     |
| `execution_error`   | An internal error occurred                    |
| `workflow_cancelled`| The operator cancelled the run                |
| `workflow_signed_off` | The run was signed off (accepted)          |
| `workflow_rejected` | The run was rejected                          |
| `workflow_expired`  | The run expired                               |

> In `packages/dax/src/state/events/run-reducer.ts`, `approval_denied`
> (`:2156-2167`) settles the run as `failed` with error code `approval_rejected`.
> The full canonical terminal-reason enum is `workflows/types.ts:21-33`;
> `server/run-contract.ts:15-26` declares the same enum independently.

## Trust Scoring

Every run gets a **trust score** based on:

- contract compliance (no mutations)
- approval response time
- artifact quality
- execution determinism (same inputs → same path)

## Further Reading

- [Quickstart](./QUICKSTART.md) — install and run your first workflow
- [How DAX Works](../architecture/HOW_DAX_WORKS.md) — architecture overview
- [Stack Roadmap](../OPEN_SOURCE_STACK_ROADMAP.md) — FastMCP tools, NATS events
- [Deployment Guide](../OPEN_SOURCE_STACK_DEPLOYMENT.md) — deployment profiles
