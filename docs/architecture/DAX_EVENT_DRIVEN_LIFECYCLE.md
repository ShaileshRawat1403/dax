---
title: DAX Event-Driven Lifecycle & Projection Model
archetype: architecture
status: active
owner: Shailesh Rawat
maintainer: Shailesh Rawat
version: 0.1.0
tags:
  - dax
  - architecture
  - events
---

# DAX Event-Driven Lifecycle & Projection Model

## 1. Architectural Vision

DAX has transitioned from a property-based state model to a **canonical event-driven lifecycle**. 

In this model, the system of record is an immutable sequence of **RunEvents**. The user-facing workstation (TUI/API) does not read from a primary "session database"; instead, it consumes a **ProjectedRun** derived from the event stream.

## 2. The Core Pipeline

1. **Emission**: The single-implementation `RunLifecycle` (`packages/dax/src/state/run-lifecycle.ts`) and `state/events/event-transitions.ts` append typed `RunEvent` records to the event store (`state/events/run-event-store.ts`). `RunGateway.createRun` refuses silent legacy downgrade unless `metadata.allowLegacyFallback` is explicitly requested; `runtime/compat/*` (`lifecycle-reconciler`, `permission-adapter`, `session-adapter`) remains bounded to compatibility reconciliation and historical replay.
2. **Snapshotting & Projection**: `run-reducer.ts` projects `CanonicalRunState` from the event log, and `run-projections.ts` / `run-inspector-projection.ts` transform state + events into workstation views (`RunSnapshotV1`, narrative, interventions, proposed changes).
3. **Consumption**: TUI (`@dax-ai/sdk/v2`), CLI, and `/review` Web surfaces render these projections without mutating canonical state directly.

## 3. Canonical Run States & Reducer Transitions (`SOURCE_VERIFIED`)

Internal `RunState` statuses (`packages/dax/src/state/run-state.ts`, `LEGAL_TRANSITIONS`) are:
`created → compiled → queued → running ↔ waiting_approval → {completed, failed, cancelled}` (note `RunContract` external `RunStatus` omits `compiled`).

Key reducer rules in `packages/dax/src/state/events/run-reducer.ts`:

- **Projection / summary labels vs. internal event types:** Operator projections expose dot-style labels (`run.created`, `approval.requested`, `approval.resolved`, `audit.posture_updated`), while the persisted event store (`run-event-types.ts`) writes snake-case `RunEventType` variants (`execution_queued`, `workflow_started`, `execution_started`, `approval_requested`, `approval_resolved`, `approval_denied`, `verification_recorded`, `workflow_completed`, `run_failed`, etc.).
- **Approval transitions (`run-reducer.ts:1839-1992,2156-2167`):**
  - `approval_requested` moves `running` (or `queued` for grant-review entries) to `waiting_approval` and appends to `pendingApprovalIds`.
  - `approval_resolved` (`decision: "approved" | "rejected" | "expired" | "cancelled"`) clears the approval record; when `pendingApprovalIds` empties, unstarted grant-review runs return to `queued` and other non-terminal runs transition back to `running`.
  - `approval_denied` transitions a non-terminal run directly to terminal `failed` with `error.code = "approval_rejected"`.
- **Completion gates (`run-lifecycle.ts`, `run-reducer.ts`):** Completing a run refuses pending approvals, missing verification when mutation occurred, unbound/open compaction attempts, unsettled assistant messages, missing prompt/context provenance, and failed `assertCompletionProof` checks under `enforce` mode or `requirePassingCompletionProof`.
- **Authority vs. Observation:** `RunLifecycle`, `RunEventStore`, `ApprovalTransitions`, and `approval-snapshot.ts` possess execution/evidence authority; `run-projections.ts`, `run-inspector-projection.ts`, `/review` UI, and external worker stdout/result text are observational only.

## 4. The Projection Layer

Projections are pure functions that transform `(Snapshot, Events[])` into a workstation-ready model.

### 4.1. Narrative Projection
Collapses internal technical noise into a human-readable, operational feed. It uses pre-computed `message` fields from the events to ensure the TUI remains fast and reactive.

### 4.2. Intervention Surface
Derives active operational blocks from the event stream. Interventions are unique, trackable entities (`requested` -> `resolved`) that identify exactly why a run is paused.

### 4.3. Speculative Preview (Proposed Changes)
Derives a "proposed write surface" by scanning pending `approval.requested` events for `diffPreview` context. This allows operators to review exactly what will happen before granting permission.

## 5. Replay & Compatibility

DAX maintains backward compatibility through **Replay Adapters**.

- **Legacy Events**: Retired events like `trust.updated` are handled in `replayRunState` via narrowed type casts, ensuring old sessions still reconstruct correctly.
- **Permission Mapping**: The `PermissionAdapter` maps legacy `permission.asked` events into canonical `approval.requested` events, including speculative diff extraction.

## 6. System of Record

- **Source of Truth**: The Event Log.
- **Access Pattern**: `RunGateway.getProjections(runId)`.
- **Validation**: Strict Zod schemas in `run-contract.ts` enforce the execution language.

## 7. Operational Benefits

- **Auditability**: Every change in state is traceable to a specific event and timestamp.
- **Resumability**: Replaying the event stream reconstructs the exact runtime state (`RunState`).
- **Signal Density**: The projection layer filters low-level telemetry into high-signal operator notifications.
- **Decoupling**: The UI can evolve its presentation logic independently of the underlying execution engine.
