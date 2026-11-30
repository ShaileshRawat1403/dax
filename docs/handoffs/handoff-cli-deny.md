# A CLI denial can leave a runtime permission waiting

For Claude, owner of the planned `feat/cli-approval-confirm` branch. Carry this note into `docs/handoffs/` when that branch is created. This concerns runtime tool permissions backed by a live `Permission.ask` in another process.

## Observed result

Codex reproduced this on macOS with Bun 1.4.0 at governance commit `db48287bd164d01912f5a1c615688ed97d495c57`. A separate CLI process exited 0 and printed “Approval … denied.” The owning server's canonical Inspector recorded `rejected`, while its live permission list still contained the same request. The tool continued to wait. The fixture used an isolated application home, a loopback server and an inert request. No tool execution was needed.

## Cause

- `packages/dax/src/governance/next.ts:272` stores the pending request and its promise callbacks in the requesting server's memory. The owning process settles a denied wait by calling the stored rejection callback at line 391.
- `packages/dax/src/cli/cmd/approvals.ts:170` bootstraps the CLI's own instance. Line 174 calls `RunGateway.resolveApproval`. Line 181 prints success from the returned canonical record.
- `packages/dax/src/server/run-gateway.ts:1635` retrieves the original permission ID after the durable decision. Line 1637 looks for that permission in the **current process's** list. An empty lookup skips the reply. The approval-store path has the same conditional at line 1687. A terminal process sharing the DAX home sees the stored decision but cannot access the server's promise callbacks.

## Two-process reproduction

1. Start a local DAX server in an isolated Git project and DAX home. Configure a fixture server password. Create a canonical run, then raise an inert `external_directory` permission with an ask rule in that server. Keep the server running and the request pending.
2. Record the run ID, live permission ID and adapted canonical approval ID. Match the canonical approval's `context.originalPermissionId` to the live ID. With authentication, the original server's `GET /review/runtime-approvals` should list that live ID.
3. In a separate terminal with the same project and DAX home, run `dax approvals resolve <canonical-approval-id> --run <run-id> --decision deny`.
4. Record the CLI's exit status and output. Read `GET /runs/<run-id>/inspector` and `GET /review/runtime-approvals` from the original server. In the reproduction the CLI exited 0, the first response recorded the rejection and the second still listed the original live ID.

## What the fix must prove

- A two-process integration test observes the original server's pending promise reject and its live ID disappear. The canonical record must identify the same run, request and denial. Check that the denied tool action never runs.
- Retrying the same decision must preserve one durable outcome. A request in a different session must stay untouched. Preserve the owning server's established same-session denial semantics.
- If the CLI cannot confirm delivery to the owner, its output must distinguish a recorded decision from a settled live wait. Cover an unavailable owner and direct same-process decisions as controls.

## Web handoff

At the reviewed SHA the runtime approvals page offers only `dax attach <server-origin>`. Copying or starting that command makes no approval decision. The password-authenticated TUI opened the fixture session but its canonical pane showed “Inspector request failed (401)”. The SDK client receives auth headers at `packages/dax/src/cli/cmd/tui/context/sdk.tsx:25`. The raw fetch exposed at line 101 and used by `packages/dax/src/cli/cmd/tui/routes/session/canonical-inspector-source.tsx:32` does not inherit them. An end-to-end authenticated decision is necessary before treating attach as a working fallback.
