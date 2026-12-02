---
title: DAX Architecture
archetype: architecture
status: active
owner: Shailesh Rawat
maintainer: Shailesh Rawat
version: 0.1.0
tags:
  - dax
  - architecture
last_reviewed: 2026-08-19
---

# DAX Architecture

## Product Principle

DAX is the execution control plane for AI-assisted SDLC and is evolving as a
**personal development workstation for private builders** running both native and
governed external coding agents under deterministic runtime contracts.

In the wider stack, DAX is the standalone governed coding runtime and execution
authority, `workspace-mcp` is the external shared policy/capability kernel,
Picobot provides lightweight ingress, and Soothsayer is the multi-user operator
plane (see [Stack Operating Model](../STACK_OPERATING_MODEL.md)).

Core contract (RAO):

- Run: propose or execute the smallest useful action.
- Audit: evaluate permission, safety, and policy impact.
- Override: require human approval for protected actions.

## Execution Model

DAX uses a single-implementation **Event-Driven Lifecycle & Projection Model**
(`packages/dax/src/state/run-lifecycle.ts`).

The system of record is an immutable stream of **RunEvents**. Operator surfaces
(TUI, CLI, `/review` Web workspace, and external SDK consumers) consume
projections derived from this stream rather than inventing run state.
`RunGateway.createRun` (`packages/dax/src/server/run-gateway.ts`) routes new
runs through canonical `RunFactory` / `createReviewedRun` paths and refuses
silent legacy downgrade unless `metadata.allowLegacyFallback` is explicitly set;
`packages/dax/src/runtime/compat/*` retains bounded compatibility adapters for
reconciliation and historical replay.

See [DAX Event-Driven Lifecycle & Projection Model](./DAX_EVENT_DRIVEN_LIFECYCLE.md) for the definitive technical guide.

## System Layers

1. Interface Layer (CLI / `@opentui/solid` TUI / embedded `/review` Web workspace / SDK v2)
   - Accepts user requests and presents **Projected workstation views** (narrative, diffs, interventions).
   - TUI communicates via Bun Worker RPC and `@dax-ai/sdk/v2`; `/review` uses embedded plain ES modules over Hono routes (`packages/dax/src/server/web/review.ts`).
2. HTTP Server & Run Gateway (`packages/dax/src/server/`)
   - Enforces `transportSecurity`, `privilegedMutation`, directory boundaries, and `RunGateway` orchestration across `/runs`, `/session`, `/review`, `/mcp`, `/provider`, and optional flag-gated FastMCP `/substrate`.
3. Session Runtime & Governed Workers (`packages/dax/src/session/`, `execution/`, `workflows/`, `worker/`)
   - Emits canonical **RunEvents**, compiles immutable `ExecutionContract`s, and confines external workers (`claude`, `codex`, `gemini`, `antigravity`) inside disposable git checkouts, OS sandboxes (`seatbelt` / `bwrap`, native Windows fail-closed), and cooperative host-allowlist egress proxies.
4. Governance Layer (RAO, `packages/dax/src/governance/`, `approval/`, `project/trust.ts`)
   - Evaluates permission policy, manages canonical `Approval` objects, enforces project trust for local MCP/plugins/tools, and emits `approval_requested` / `approval_resolved` events.
5. Projection & Deterministic Rust Layer (`packages/dax/src/server/run-projections.ts`, `crates/`)
   - Transforms raw event streams into high-signal operator models and speculative previews.
   - Five Rust sidecar binaries (`dax-core`, `dax-policy`, `dax-audit`, `dax-ledger`, `dax-indexer`) communicate via JSON over stdio (`packages/dax/src/rust/resolve-binary.ts`); see [Rust Core Boundary](./RUST_CORE_BOUNDARY.md) for per-sidecar integration and availability.
6. Tool, MCP & Extension Layer (`packages/dax/src/tool/`, `mcp/`, `plugin/`, `skill/`)
   - Implements built-in tools, local/remote MCP servers, plugin hooks, and committed skill packs.
7. Storage Layer (`packages/dax/src/storage/`, `state/events/`, `pm/`)
   - Event log (immutable spine), project-scoped JSON stores, and auth/project state under XDG directories (`Global.Path`).

## Execution Flow

1. User submits request in TUI/CLI.
2. Runtime assembles context + system instructions.
3. Provider auth preflight validates selected provider mode.
4. Model stream begins (thinking/exploring/planning/executing/verifying).
5. Tool call is proposed and checked by RAO policy.
6. If approved, tool executes and emits structured result.
7. Runtime records outputs, diffs, and telemetry.
8. Session completes with a recorded execution trace.

## Provider Orchestration Model

- `google/*`:
  - Gemini API auth path (OAuth/API key).
- `google-vertex/*` and `google-vertex-anthropic/*`:
  - Vertex auth path (ADC + project).

DAX intentionally enforces this split to avoid token-type mismatch.

## Key Runtime Components

- Provider loader/registry:
  - Discovers providers/models/options.
- Message/stream processor:
  - Converts streamed deltas into durable parts.
  - Handles retries and error mapping.
- Prompt subsystem:
  - Maintains input state/history/stash/autocomplete.
  - Preserves lifecycle across route/pane transitions.
- Theme/UX subsystem:
  - Provides real-time theme updates and status panes.

## Safety Properties

- Explicit human approvals for high-risk actions.
- Structured audit trail for tool calls, approvals, and outputs.
- Per-project state isolation.
- Recorded tool results, diffs, and snapshots for replay and review.

## Module Map

- `packages/dax/src/session/*`
- `packages/dax/src/state/*` & `packages/dax/src/state/events/*`
- `packages/dax/src/execution/*` & `packages/dax/src/workflows/*`
- `packages/dax/src/worker/*`
- `packages/dax/src/server/*` & `packages/dax/src/server/web/*`
- `packages/dax/src/governance/*`, `packages/dax/src/approval/*`, `packages/dax/src/capability/*`
- `packages/dax/src/provider/*`, `packages/dax/src/auth/*`, `packages/dax/src/mcp/*`
- `packages/dax/src/cli/cmd/*` & `packages/dax/src/cli/cmd/tui/*`
- `packages/dax/src/tool/*` & `packages/dax/src/project/*`
- `packages/dax/src/rust/*` & `crates/dax-{core,policy,audit,ledger,indexer}*`

## Repo Boundary

The canonical shipped DAX product lives in `packages/dax`, built via
`packages/dax/script/build.ts` (`bun run build`). Older root-level directories
(`cli/`, `core/`, `tui/`) were removed during the DAX overhaul and their absence
is enforced by `script/guard-legacy.ts`. Root `script/build.ts` remains as a
stale helper referencing the removed `cli/index.ts`, and `packages/dax/bin/opencode`
is an undeclared legacy shim. The source of truth for new product work is
`packages/dax/src/**`.

## Non-Goals

- Chat-only assistant behavior without guardrails.
- Hidden side effects outside audited execution paths.

## Distinctive Features

- RAO approvals integrated into runtime, not bolted on.
- Human-readable execution trace with rich review surfaces.
- Multi-provider auth diagnostics and preflight validation.
