# DAX S2 Worker Reconciliation Validation Receipt

**Date:** 2026-12-01  
**Branch:** `feat/s2-worker-reconciliation`  
**Status:** **STOPPED AT S2 ACCEPTANCE GATE — READY FOR GATE REVIEW** (all local gates and **all 3 GitHub Actions CI platforms** — `ubuntu-latest`, `macos-latest`, and `windows-latest` — **PASS** on code SHA `79b5b22f43ff3f68ba4f0d2d1f7263d01ff9162c`)  
**Owner:** Sole ownership under maintainer authorization (`AGENTS.md`)

---

## 1. Exact Git References & Commit Lineage

| Reference | SHA | Notes |
| --- | --- | --- |
| `origin/main` (untouched) | `cca17590d3df7b3dd50d0bb4b4321eedb0376d6f` | Unmodified |
| `integration/stabilization-2026-11` (untouched baseline) | `78f863cea87a0b58a5392557974b1612999889d2` | S0/S1 baseline + handoffs |
| `origin/feat/worker-branch-discovery` (untouched) | `9c39bf77c1bbe67d55a80c8ce61f830e706592c8` | Reconciled 21-commit S2 worker branch (merge-base `3999e771`) |
| Merge commit (`feat/s2-worker-reconciliation`) | `9cdce8593a803dda35cdd7577a61aa851f8b1b43` | `--no-ff` merge of `9c39bf77` + 6 overlapping file resolutions |
| G08 hardening commit | `281610f95b1f4d6fe15ad0345d20cb4293742dea` | Default directory scoping across approval discovery/lookup/resolution, timeout fixes |
| Initial S2 receipt commit | `93219d8f04ea7080934310ba533749062101dc0c` | Recorded initial S2 results and root-caused Windows CI failures |
| Windows portability remediation 1 | `b006c7704392a4b70db0c6f74a5b5a99812b24ef` | `checkout-git.ts` `realpathSync.native` normalization, `linuxGuardedHome()` `path.posix`, regression tests |
| Windows portability remediation 2 (**CI-validated code SHA**) | `79b5b22f43ff3f68ba4f0d2d1f7263d01ff9162c` | `run-owner.ts` Windows process/boot probing, `checkout-git.test.ts` quoting fix, NTFS/Win32 test alignment |

---

## 2. Reconciled Changes, G08 Closure & Windows Portability Remediation

### Six Overlapping Files (`78f863ce` × `9c39bf77`)

1. `packages/dax/src/doctor/index.ts` — Preserved `@/dax/environment` import for `detectPythonEnvironment`; integrated S2 `WorkerSandboxUnavailableCause`, `WORKER_UNAVAILABLE_SUMMARY`, and `workerSectionFromCheck` summary updates.
2. `packages/dax/src/state/events/run-event-types.ts` — Preserved `z.strictObject` across `RunEventVariants` (`zod 4.6.7`); retained S2 `GitObjectId` and optional closed `snapshot: { baseCommit, tree }` on `MutationRecordedPayloadSchema`.
3. `packages/dax/src/server/run-gateway.ts` — Preserved S1 `getWorkerReview()` and `getOverview()`; integrated S2 `failureFromRunState()`, `failure` projections, and `listPendingWorkerApprovals()`; hardened `assertSessionDirectoryScope()` and default `Instance.containsPath` scoping for **G08**.
4. `packages/dax/src/server/run-inspector-projection.ts` — Preserved narrowed return types on `authorityUnreadable` and `legacyUnsupported`; retained exported `boundedText`.
5. `packages/dax/src/worker/worker-sandbox.test.ts` — Preserved `isProcessRunning` helper and S2 sandbox coverage.
6. `packages/dax/src/worker/antigravity-conversation.test.ts` — Preserved `isProcessRunning` helper and S2 `snapshot` / `pinSnapshot()` mock updates.

### G08 Closure & Synthetic Run ID Safety Proof

- **`packages/dax/src/server/run-gateway.ts`:**
  - `listPendingWorkerApprovals()` unconditionally enforces `if (!Instance.containsPath(session.directory)) continue` (no optional unscoped predicate).
  - `getApprovals(runId)` and `resolveApproval(runId, approvalId, input)` call `assertSessionDirectoryScope(runId)`, rejecting same-project runs outside `Instance.containsPath(session.directory)` and foreign-project `ses_...` runs with `Session.IdentityMismatchError(runId)`.
  - `getOverview(...)` defaults `includesDirectory` to `Instance.containsPath`.
- **`packages/dax/src/server/routes/run.ts`:**
  - `GET /:runID/approvals` and `POST /:runID/approvals/:approvalID` catch `Session.IdentityMismatchError` and return HTTP `404` (`{ error: "Run not found in this project." }`).
- **Proof that `!Identifier.schema("session").safeParse(runId).success` cannot bypass directory authorization:**
  1. **No session or production governed run can carry a non-`ses_` ID:** `Identifier.schema("session")` (`packages/dax/src/id/id.ts:16-25`) requires prefix `ses` matching `/^[a-zA-Z]+_[0-9a-zA-Z_-]+$/`. `Session.Info` (`packages/dax/src/session/index.ts:56`), `Session.createNext` (`packages/dax/src/session/index.ts:241`, calling `Identifier.descending("session", input.id)` which throws on non-`ses` IDs), `RunGateway.createRun` (`packages/dax/src/server/run-gateway.ts:1128`), and `createRunFromContract` (`packages/dax/src/execution/run-factory.ts:219`) all enforce `ses_...` IDs.
  2. **Synthetic IDs only exist for unit-level `initializeRunEventAuthority("run_...", ...)` tests (`project-journal.test.ts:50`) and cannot address foreign-worktree or foreign-project state:** All backing stores consulted by `getApprovals` / `resolveApproval` (`run_events` at `run-event-store.ts:16`, `run_authority` at `run-event-store.ts:20`, `approvals` at `approval-store.ts:10`, and `run_state` at `run-store.ts:10`) are keyed by `Instance.project.id`, and `Storage.assertKey()` (`storage.ts:37-42`) rejects `""`, `"."`, `".."`, `/`, `\`, and NUL bytes (`InvalidKeyError`), blocking cross-project path traversal.
  3. **Live permission queues are directory-scoped:** `Permission.list()` (`governance/next.ts:79,498`) uses `Instance.state(...)`, isolating live permissions strictly to the active `Instance.directory`.
  4. **Conclusion:** Any synthetic non-`ses_` `runId` can never correspond to a real `Session.Info` record or bypass worktree/project authorization for any governed run.

### Windows Portability Remediation (`b006c770`, `79b5b22f`)

1. **`packages/dax/src/worker/checkout-git.ts` (`b006c770`):**
   - Added `realPathStrict()` calling `realpathSync.native()` (with defensive Windows `\\?\X:\` stripping) for `workTree`, `common`, `gitDir`, and `backPointer` verification in `recordCheckoutGit()` and `linkState()`. This expands Windows 8.3 short paths (`RUNNER~1` → `runneradmin`) to match `git rev-parse --absolute-git-dir` while preserving symlink/junction containment, canonical Git dir identity, and trusted checkout checks (strengthening `backPointer` by requiring exact existence via `realPathStrict()`).
   - Updated `canonical()` to walk up to the nearest existing ancestor on `ENOENT`/`ENOTDIR` only, ensuring `forgetCheckoutGit(checkoutPath)` matches `record.workTree` even after `removeCheckout()` has removed the checkout directory.
   - **Verified on Windows CI:** All `checkout-git`, `approval-snapshot`, `worker-checkout-trust`, `worker-branch`, `worker-run.*`, `execution-pipeline`, and `approvals.worker-discovery` tests passed on `windows-latest` with Bun `1.4.0`.
2. **`packages/dax/src/worker/worker-sandbox.ts` (`b006c770`):**
   - Replaced OS `path` helpers (`dirname`, `basename`, `join`) in `linuxGuardedHome()` and `buildWorkerSandboxPlan()`'s `alreadyAbsent` `dirname` lookup with `path.posix.*` so Linux guest paths always emit `/` separators on every host OS, while leaving `listHostDir()` on host OS `path.join()`.
3. **`packages/dax/src/worker/run-owner.ts` (`79b5b22f`):**
   - Implemented Windows `currentBoot()` (`Win32_OperatingSystem.LastBootUpTime` UTC second-precision ISO-8601) and `processStart(pid)` (`Get-Process -Id <pid>.StartTime` UTC ISO-8601) via `powershell.exe`, keeping conservative `"unknown"` fallback on probe failure. This enables `dax recover` liveness and reused-PID detection on Windows (`recover.snapshot-pins.test.ts`).
4. **Targeted Regression Tests & Windows/NTFS Test Alignment (`b006c770`, `79b5b22f`):**
   - `packages/dax/src/worker/checkout-git.test.ts` — Updated assertions to `realpathSync.native`, verified post-deletion `forgetCheckoutGit()`, and added `"normalizes aliased and Windows 8.3 short paths without weakening worktree ownership"`.
   - `packages/dax/src/worker/worker-sandbox.test.ts` — Added `"keeps POSIX guest paths in nested linuxGuardedHome plans while preserving host listHostDir semantics"`.
   - `packages/dax/src/workflows/worker-checkout-trust.test.ts` — Normalized `git worktree list --porcelain` prefix with `realpathSync.native(root).replaceAll("\\", "/")`.
   - `packages/dax/src/cli/cmd/recover.snapshot-pins.test.ts` — Verified abrupt child termination (`exitCode !== 0` without `DAX_FIXTURE_DONE`) on Windows where Win32 lacks POSIX `signalCode === "SIGKILL"`.
   - `packages/dax/src/workflows/worker-branch.test.ts` — Used NTFS-valid shell metacharacters (`; $ ( ) ' & \` !`) on Windows while keeping POSIX-only `" | > <` chars on non-Windows hosts.
   - `packages/dax/src/workflows/worker-run.snapshot.test.ts` — Expected host-native `100644` vs POSIX `100755` for `src/run.sh` on NTFS, and fixed `nonUtf8NamesSupported` probe to verify raw `0xe9` byte preservation via `readdirSync(..., { encoding: "buffer" })` rather than accepting Win32 `U+FFFD` replacement.

### Test Timeout Liveness Verification

- `packages/dax/src/workflows/worker-run.session-agreement.test.ts:128` (`"the list reads run journals only for sessions that have one, a bounded number of sessions at a time"`): observed completion in **`5,473.26 ms`** locally — exceeds Bun's 5s default solely because it creates `SESSION_LIST_CONCURRENCY + 2` (`10`) full worker runs with `Bun.sleep(10)` spies; completes deterministically with ~5.5× margin under `30_000` ms.
- `packages/dax/src/workflows/worker-branch.test.ts:249` (`"finds custom and renamed branches without touching refs, checkout, or pins"`): observed completion in **`4,184.07 ms`** locally — creates a full worker run, runs `createWorkerBranch` + two extra branch setups, and spawns `dax worker branch --list --format json`; completes deterministically with >7× margin under `30_000` ms.

### OpenAPI / SDK & Strict Event Schema Parity Evidence

- **Strict event schemas (`packages/dax/src/state/events/run-event-types.ts`):** All `RunEventVariants` use `z.strictObject(...)` under `zod 4.6.7`.
- **Generated SDK / OpenAPI parity:** Compared live `bun --cwd packages/dax dev generate` output against `packages/sdk/openapi.json`, `packages/sdk/js/src/gen/types.gen.ts`, and `packages/sdk/js/src/v2/gen/types.gen.ts`:
  - `RunFailureV1` (`{ code: string, message?: string }`), `RunSnapshotV1` (all 21 properties including `failure: $ref RunFailureV1`), and `RunOverviewResponse` match canonical-identically.
  - Endpoints `/runs/{runID}`, `/runs/{runID}/approvals`, `/runs/{runID}/approvals/{approvalID}`, and `/runs/overview` match canonical-identically.
  - Pre-existing historical lag noted in `4b7765b6` (S0/S1 `zod 4.6.7` union formatting and older server routes outside S2) remains intentionally unchurned.
- **CI sandbox configuration (`.github/workflows/ci.yml`):** Verified `permissions: contents: read`, pinned action SHAs, and `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true` + `bwrap --ro-bind / / --unshare-all true` + `DAX_REQUIRE_REAL_SANDBOX: 1` restricted strictly to `runner.os == 'Linux'` disposable GitHub-hosted runners.

### Changed Files Summary (`78f863ce..79b5b22f`, 47 files + receipt)

- **Modified (27):** `.github/workflows/ci.yml`, `packages/dax/src/cli/cmd/approvals.ts`, `packages/dax/src/cli/cmd/recover.ts`, `packages/dax/src/cli/cmd/session.ts`, `packages/dax/src/cli/cmd/worker.test.ts`, `packages/dax/src/cli/cmd/worker.ts`, `packages/dax/src/conformance/execution-kernel-observations.ts`, `packages/dax/src/doctor/index.test.ts`, `packages/dax/src/doctor/index.ts`, `packages/dax/src/server/routes/run.ts`, `packages/dax/src/server/run-contract.ts`, `packages/dax/src/server/run-gateway.ts`, `packages/dax/src/server/run-inspector-projection.ts`, `packages/dax/src/state/events/run-event-store.ts`, `packages/dax/src/state/events/run-event-types.ts`, `packages/dax/src/state/recovery.ts`, `packages/dax/src/worker/antigravity-conversation.test.ts`, `packages/dax/src/worker/worker-doctor.test.ts`, `packages/dax/src/worker/worker-sandbox.test.ts`, `packages/dax/src/worker/worker-sandbox.ts`, `packages/dax/src/workflows/worker-run.events.test.ts`, `packages/dax/src/workflows/worker-run.test.ts`, `packages/dax/src/workflows/worker-run.ts`, `packages/dax/test/determinism/event-authority-pilot.test.ts`, `packages/sdk/js/src/gen/types.gen.ts`, `packages/sdk/js/src/v2/gen/types.gen.ts`, `packages/sdk/openapi.json`
- **Added (20):** `packages/dax/src/cli/cmd/approvals.worker-discovery.test.ts`, `packages/dax/src/cli/cmd/recover.snapshot-pins.test.ts`, `packages/dax/src/worker/approval-snapshot.test.ts`, `packages/dax/src/worker/approval-snapshot.ts`, `packages/dax/src/worker/checkout-git.test.ts`, `packages/dax/src/worker/checkout-git.ts`, `packages/dax/src/worker/literal-ref.ts`, `packages/dax/src/worker/recover-pins.ts`, `packages/dax/src/worker/run-owner.test.ts`, `packages/dax/src/worker/run-owner.ts`, `packages/dax/src/worker/worker-branch.ts`, `packages/dax/src/worker/worker-sandbox.linux.test.ts`, `packages/dax/src/workflows/worker-branch.test.ts`, `packages/dax/src/workflows/worker-checkout-trust.test.ts`, `packages/dax/src/workflows/worker-run.failure-projection.test.ts`, `packages/dax/src/workflows/worker-run.pin-window.fixture.ts`, `packages/dax/src/workflows/worker-run.session-agreement.test.ts`, `packages/dax/src/workflows/worker-run.snapshot.test.ts`, `packages/dax/src/workflows/worker-run.test-fixtures.ts`, `packages/dax/src/workflows/worker-run.trusted-git.test.ts`

*(Plus this S2 receipt `docs/handoffs/stabilization-s2-receipt.md`.)*

---

## 3. Local Verification Results (Verified on SHA `79b5b22f`)

| Check | Outcome | Details |
| --- | --- | --- |
| `bun run check:repo` | **PASS** | `repo-integrity: ok` |
| `bun run guard:legacy` | **PASS** | `guard:legacy: ok` |
| `bun audit --audit-level high` | **PASS** | `No vulnerabilities found (checked 745 packages, 36 below --audit-level=high)` |
| `bun run rust:verify` | **PASS** | `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --workspace`: `83` passed (`dax_audit`: 11, `dax_core`: 15, `dax_indexer`: 5, `dax_ledger`: 13, `dax_policy`: 39), `0` failed |
| `bun run typecheck` (`TURBO_FORCE=true`) | **PASS** | `5/5` workspaces passed (`0` cached) |
| `bun run lint` | **PASS** | `packages/dax` ESLint + `lint:workspaces` passed |
| `bun run eval:smoke` | **PASS** | `5/5` smoke evals passed (`0` failed) |
| `bun run test` (macOS host) | **PASS** | `2645 pass`, `13 skip` (Linux/bubblewrap-only + Linux non-UTF-8 filename test), `0 fail`, `10717 expect()` calls across `323` files (`284.61s`) |
| Targeted Windows portability & G08 tests | **PASS** | `checkout-git.test.ts` (`8/8`), `worker-sandbox.test.ts` (`38/38`), `worker-checkout-trust.test.ts` (`8/8`), `approval-snapshot.test.ts` (`8/8`), `worker-run.snapshot.test.ts` + `worker-branch.test.ts` + `recover.snapshot-pins.test.ts` + `run-owner.test.ts` (`49 pass, 2 skip, 0 fail`), `approvals.worker-discovery.test.ts` (`4/4`) |

---

## 4. Three-Platform GitHub Actions CI Results (SHA `79b5b22f`)

- **Final Passing Workflow Run:** [`46508943623`](https://github.com/ShaileshRawat1403/dax/actions/runs/46508943623) (`CI` on `feat/s2-worker-reconciliation` @ `79b5b22f43ff3f68ba4f0d2d1f7263d01ff9162c`) — **Overall: `success`**
  - **`validate (ubuntu-latest)` (ID `142166716894`, `4m50s`):** **SUCCESS** — All 18 steps passed (`2656 pass, 2 skip, 0 fail, 10756 expect()` across `323` files in `207.24s`; `DAX_REQUIRE_REAL_SANDBOX=1` real `bwrap` tests, `Smoke evals`, `Rust fmt`/`clippy`/`test` all passed).
  - **`validate (windows-latest)` (ID `142166717461`, `11m5s`):** **SUCCESS** — All steps passed (`2602 pass, 58 skip, 0 fail, 10546 expect()` across `323` files in `525.51s`; `Typecheck`, `Lint`, `Smoke evals`, `Rust fmt`/`clippy`/`test` all passed).
  - **`validate (macos-latest)` (ID `142166717469`, `17m6s`):** **SUCCESS** — All steps passed (`Typecheck`, `Lint`, `Test`, `Smoke evals`, `Rust fmt`/`clippy`/`test` all passed).
- **Historical Intermediate CI Runs (Superseded by `46508943623`):**
  - [`46491642467`](https://github.com/ShaileshRawat1403/dax/actions/runs/46491642467) (`281610f9`): Ubuntu & macOS passed; Windows failed `82` tests (80 `checkout-git.ts` 8.3 short paths, 2 `linuxGuardedHome()` `\` separators).
  - [`46504984649`](https://github.com/ShaileshRawat1403/dax/actions/runs/46504984649) (`b006c770`): Ubuntu & macOS (`in_progress` at cancel/re-run; actually Ubuntu passed); Windows dropped from `82` → `10` failures (`checkout-git.test.ts` quote handling, `run-owner.ts` Windows probing, `recover.snapshot-pins.test.ts`, `worker-branch.test.ts`, `worker-run.snapshot.test.ts`).

---

## 5. Known Limitations & Preserved Outstanding Findings

### Known Limitations

- **`packages/sdk/openapi.json` full regeneration diff:** `RunFailureV1` parity is verified and exact, while regenerating the full OpenAPI document produces a ~9k-line diff from S0/S1's `zod 4.6.7` upgrade and `operatorBasic` security schemes already present on `integration/stabilization-2026-11`. Kept S2's minimal `RunFailureV1` SDK diff rather than mixing unrelated OpenAPI churn into S2.
- **`packages/dax/src/worker/literal-ref.ts`:** Performs a symbolic-ref check before writing/updating literal refs; narrow TOCTOU window remains vs atomic git `update-ref` symref options.
- **`packages/dax/src/worker/run-owner.ts`:** Returns `"unknown"` liveness when PID probes fail (e.g., restricted sandbox, cross-namespace PID environments, or protected Win32 processes), preserving pins conservatively.

### Preserved Findings (`G01`–`G08`)

- **Closed:** **G08** (Medium) — Default-enforced directory scoping across worker approval discovery, direct `getApprovals`/`resolveApproval` lookup, HTTP routes, and cross-project isolation (`feat/s2-worker-reconciliation` @ `281610f9`).
- **Still Open (`G01`–`G07`, preserved unchanged from [s2-continuation-handoff.md](./s2-continuation-handoff.md)):**
  - **G01 (High):** Cross-process approval settlement (`cli/cmd/approvals.ts` / `server/run-gateway.ts` skips `Permission.reply` when `Permission.list()` is empty in a standalone CLI process, leaving `governance/next.ts` blocked in the owning server).
  - **G02 (High):** Incomplete MCP trust fingerprint (`project/trust.ts` hashes only key names for `environment`/`headers`/`oauth`, and `config/config.ts` skips non-local MCP servers `entry.type !== "local"`).
  - **G03 (Med–High):** Unredacted `patch` and `repository` disclosure on `/review/*` (`server/web/review.ts` excludes `patch`/`repository` from `browserSafe()`, and `/project` + `/projects` expose raw repository paths).
  - **G04 (Med–High):** Unredacted SSE event stream (`server/instance-events.ts` forwards raw `Bus.subscribeAll` events on `/review/events`).
  - **G05 (Pending):** OAuth part 2 & interactive PTY `dax attach` approval/denial round-trip acceptance.
  - **G06 (Med–High):** Additional unredacted web read routes (`GET /runs` → `RunGateway.getOverview`, non-worker `GET /runs/:id`, `GET /chats`, `GET /chats/:id` in `server/web/chat.review.ts`).
  - **G07 (High):** Web remote MCP CRUD bypass (`mcp/config-file.ts` omits `needsTrust` and skips HMAC confirmation for `type: "remote"` while permitting `{env:NAME}` header interpolation).

### S3 Backlog & Deferred Scope

1. **Canonical run enumeration in `packages/dax/src/state/recovery.ts`** (decouple recovery enumeration from legacy compatibility session indexes).
2. **`ApprovalStore` cross-process locking** (eliminate concurrent multi-process write races on approval persistence).
3. **PocketFabric ARM64 readiness:** Native ARM64 Rust sidecar packaging/CI qualification and restricted-capability web execution profile for Android-hosted Debian chroot namespace limits (external workers remain unavailable unless mandatory isolation requirements are satisfied).
4. **S3 governance (`G01`–`G07`) and personal-assistant evolution** remain outside S2 and deferred until S2 acceptance/promotion.
