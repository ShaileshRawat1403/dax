# DAX — S2 Continuation Handoff

## 1. Current Baseline & S0/S1 Acceptance

- **Active stabilization branch:** `integration/stabilization-2026-11`
- **Verified S0/S1 code checkpoint SHA:** `40d29303d6e1a844ae83e3e55934ccf56cb632f8` (followed by S1.5 preservation receipt and this handoff commit on `integration/stabilization-2026-11`)
- **Preserved `main` baseline (do not modify until final release gate):** `cca17590d3df7b3dd50d0bb4b4321eedb0376d6f`
- **Accepted in S0/S1:**
  - `docs/handoffs-2026-11-30` (`4ddbd34ac676f97612d3db86d7d937ea365abe71`) merged cleanly (`71e79f6f`).
  - `feat/web-polish` (`5c0f68ac856559bc590dbbbf5b91dc14de044235`) merged cleanly (`40d29303`) with zero changes to execution authority, auth, approval settlement, or MCP trust.
  - All S1 local gates passed at `40d29303` (see [stabilization-s0-s1-receipt.md](./stabilization-s0-s1-receipt.md)). Note: `.github/workflows/ci.yml` does not list `integration/**` under `on.push.branches`, so CI must be triggered via an authorized PR or CI branch-trigger update.

## 2. Remaining S2 Branch Lineage

### Runtime Hardening Chain (Target for S2 Reconciliation)
Four branches form a strict linear ancestry from `3999e771f8f995d505a57f7de91228b0d155ed20` (`v2.0.1` closeout, 58 commits behind `main`):
1. `fix/recover-liveness` (`810093e4e1`, 18 commits)
2. `fix/discover-worker-approvals` (`45910df4d5`, 19 commits)
3. `fix/worker-review-cli` (`24c91d10a7`, 20 commits)
4. `feat/worker-branch-discovery` (`9c39bf77c1`, 21 cumulative commits — **sole runtime merge candidate**)

Prior CI run `46236430666` on `feat/worker-branch-discovery` failed at `Audit dependencies` on all 3 OSes because it predates `main`'s `package.json`/`bun.lock` advisory updates (`zod 4.6.7`, `undici 6.29.1`, `qs ^6.16.1`, `body-parser ^2.4.0`).

### Other Non-`main` Branches (Do Not Blind-Merge)
- **22 branches at `ahead=0`:** Fully reachable from `cca17590d3` (`feat/web-governance`, `fix/trust-project-isolation`, `feat/conformance-closeout`, etc.).
- **`feat/legacy-runtime-capability-descriptors` (`91c6d647d5`):** `git cherry` against `main` is `0` (patch-identical to `2bbcaf2c14` already in `main`).
- **`feat/capability-contract-grants` (`20ebf4902e`) ⊂ `feat/native-grant-enforcement` (`a2cab73705`):** Early Sept 29 drafts superseded by `main`'s `CapabilityGrantSubject` model (`8` merge conflicts if applied); inspect only for archival parity before retirement.
- **4 historical docs/review branches:** `docs/pause-and-next-sprint`, `docs/sol-to-opus-handover`, `codex/review-opus-ws1`, `codex/review-grant-intent`.

## 3. Known Merge Conflicts & S2 Integration Risks

1. **Confirmed textual conflict & deleted import in `packages/dax/src/doctor/index.ts`:**
   - `main` moved `detectPythonEnvironment` from `@/cli/cmd/tui/util/environment` (removed on `main`) to `@/dax/environment`.
   - `feat/worker-branch-discovery` imports `WorkerSandboxUnavailableCause` on the adjacent line and still references `@/cli/cmd/tui/util/environment`. Keep `@/dax/environment` when resolving.
2. **Auto-merged sensitive files (5):** `packages/dax/src/server/run-gateway.ts`, `packages/dax/src/server/run-inspector-projection.ts`, `packages/dax/src/state/events/run-event-types.ts`, `packages/dax/src/worker/antigravity-conversation.test.ts`, and `packages/dax/src/worker/worker-sandbox.test.ts`. Re-verify `run-event-types.ts` (`MutationRecordedPayloadSchema`) against `zod 4.6.7` strict intersections and `packages/sdk/` (`RunFailureV1` / `openapi.json` / `types.gen.ts`).
3. **`.github/workflows/ci.yml` changes:** `feat/worker-branch-discovery` adds Ubuntu `bubblewrap` install, `sysctl kernel.apparmor_restrict_unprivileged_userns=0`, and `DAX_REQUIRE_REAL_SANDBOX: 1` for Linux tests. Review carefully before merging.

## 4. Governance & Security Findings (`G01`–`G08`)

| ID | Severity | Location & Required Remediation |
| :--- | :---: | :--- |
| **G01** | High | **Cross-process approval settlement:** `cli/cmd/approvals.ts` boots a standalone process; `server/run-gateway.ts:1635,1687` skips `Permission.reply` when `Permission.list()` is empty in that process, leaving `governance/next.ts:272,391` blocked in the owning server. Route denial/approval settlement to the owning server or refuse silent success without confirmed live settlement, backed by a two-process integration test. |
| **G02** | High | **Incomplete MCP trust fingerprint:** `project/trust.ts:359-373` (`mcpFingerprint`) hashes only key names for `environment`, `headers`, and `oauth`, and `config/config.ts:200` skips non-local MCP servers (`entry.type !== "local"`). Bind security-relevant values (without storing plaintext secrets) and withhold untrusted project-declared remote MCP servers. |
| **G03** | Med–High | **Unredacted `patch` and `repository` disclosure:** `server/web/review.ts:248-250` (`GET /runs/:id`) excludes `patch` and `repository` from `browserSafe()`, and `/project` (`:183`) + `/projects` (`:158`) expose raw repository paths. Define and enforce a remote-hosting disclosure policy. |
| **G04** | Med–High | **Unredacted SSE event stream:** `server/instance-events.ts:17-20` forwards raw `Bus.subscribeAll` events on `/review/events`. Project through an allowlisted, browser-safe redaction layer. |
| **G05** | Pending | **OAuth part 2 & interactive PTY acceptance:** Complete OAuth part 2 and verify a live authenticated PTY `dax attach` approval/denial round trip end-to-end. |
| **G06** | Med–High | **Additional unredacted web read routes:** `server/web/review.ts:238` (`GET /runs` → `RunGateway.getOverview`), `:244` non-worker branch, and `server/web/chat.review.ts` (`GET /chats`, `GET /chats/:id`) bypass `browserSafe()`. Apply `browserSafe()` (and explicit auth gating as needed) consistently across every `/review/*` route. |
| **G07** | High | **Web remote MCP CRUD bypass:** `mcp/config-file.ts:350-353,580` omits `needsTrust` and skips HMAC confirmation for `type: "remote"` while permitting `{env:NAME}` header interpolation (`extensions.review.ts:138-144` reloads immediately). Withhold and require explicit confirmation for project remote MCP entries. |
| **G08** | Medium | **Sibling-directory scoping in S2 worker approval discovery:** `feat/worker-branch-discovery`'s `RunGateway.listPendingWorkerApprovals()` iterates `Session.list()` (project-wide) without `Instance.containsPath(session.directory)`, unlike `main`'s `getOverview` and `getWorkerReview`. Enforce directory scoping and add a sibling-directory regression test. |

## 5. Outstanding Acceptance Criteria

- Clean reconciliation of `feat/worker-branch-discovery` onto `integration/stabilization-2026-11` and passing full 3-OS GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`, including real Linux `bubblewrap` sandbox tests).
- Verified fixes and regression tests for `G01`–`G08`.
- SDK/OpenAPI regeneration parity check (`packages/sdk/`).
- Cross-browser/mobile check (Safari, Firefox, non-palette dialogs) and real provider/worker + live PTY `dax attach` acceptance.
- ARM64 release artifact verification, upgrade/recovery validation, rollback without user data loss, and independent Tier 2 reviewer sign-off.

## 6. Deployment Objective

- **PocketFabric target:** Deploy a pinned ARM64 release artifact to PocketFabric **only after** S2 reconciliation, `G01`–`G08` fixes, full 3-OS CI, and release qualification gates are green and independently approved. Do not expand personal-assistant scope before stabilization closeout.
