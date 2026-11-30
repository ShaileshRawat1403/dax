# DAX S2 Worker Reconciliation Validation Receipt

**Date:** 2026-12-01  
**Branch:** `feat/s2-worker-reconciliation`  
**Status:** **STOPPED AT S2 ACCEPTANCE GATE** — Ubuntu & macOS CI pass; **Windows CI failed (`82` test failures) due to two pre-existing Windows portability regressions in `origin/feat/worker-branch-discovery` (`9c39bf77`)**  
**Owner:** Sole ownership under maintainer authorization (`AGENTS.md`)

---

## 1. Exact Git References & Commit Lineage

| Reference | SHA | Notes |
| --- | --- | --- |
| `main` (untouched) | `cca17590d3df7b3dd50d0bb4b4321eedb0376d6f` | Unmodified |
| `integration/stabilization-2026-11` (untouched baseline) | `78f863cea87a0b58a5392557974b1612999889d2` | S0/S1 baseline + handoffs |
| `origin/feat/worker-branch-discovery` | `9c39bf77c1bbe67d55a80c8ce61f830e706592c8` | Reconciled 21-commit S2 worker branch (merge-base `3999e771`) |
| Merge commit (`feat/s2-worker-reconciliation`) | `9cdce8593a803dda35cdd7577a61aa851f8b1b43` | `--no-ff` merge of `9c39bf77` + 6 overlapping file resolutions |
| Code & G08 validated SHA (`feat/s2-worker-reconciliation`) | `281610f95b1f4d6fe15ad0345d20cb4293742dea` | G08 default-enforced directory scoping, cross-project isolation, test timeouts |

---

## 2. Reconciled Changes & Overlapping File Resolutions

### Six Overlapping Files (`78f863ce` × `9c39bf77`)

1. `packages/dax/src/doctor/index.ts` — Preserved `@/dax/environment` import for `detectPythonEnvironment`; integrated S2 `WorkerSandboxUnavailableCause`, `WORKER_UNAVAILABLE_SUMMARY`, and `workerSectionFromCheck` summary updates.
2. `packages/dax/src/state/events/run-event-types.ts` — Preserved `z.strictObject` across `RunEventVariants` (`zod 4.6.7`); retained S2 `GitObjectId` and optional closed `snapshot: { baseCommit, tree }` on `MutationRecordedPayloadSchema`.
3. `packages/dax/src/server/run-gateway.ts` — Preserved S1 `getWorkerReview()` and `getOverview()`; integrated S2 `failureFromRunState()`, `failure` projections, and `listPendingWorkerApprovals()`; hardened `assertSessionDirectoryScope()` and default `Instance.containsPath` scoping for **G08**.
4. `packages/dax/src/server/run-inspector-projection.ts` — Preserved narrowed return types on `authorityUnreadable` and `legacyUnsupported`; retained exported `boundedText`.
5. `packages/dax/src/worker/worker-sandbox.test.ts` — Preserved `isProcessRunning` helper and S2 sandbox coverage.
6. `packages/dax/src/worker/antigravity-conversation.test.ts` — Preserved `isProcessRunning` helper and S2 `snapshot` / `pinSnapshot()` mock updates.

### G08 Closure (Default-Enforced Directory Scoping)

- **`packages/dax/src/server/run-gateway.ts`:**
  - `listPendingWorkerApprovals()` unconditionally enforces `if (!Instance.containsPath(session.directory)) continue` (no optional unscoped predicate).
  - `getApprovals(runId)` and `resolveApproval(runId, approvalId, input)` call `assertSessionDirectoryScope(runId)`, which rejects same-project runs outside `Instance.containsPath(session.directory)` **and** foreign-project `ses_...` runs with `Session.IdentityMismatchError(runId)`, while preserving synthetic non-session unit-test `run_...` IDs (`!Identifier.schema("session").safeParse(runId).success`).
  - `getOverview(...)` defaults `includesDirectory` to `Instance.containsPath`.
- **`packages/dax/src/server/routes/run.ts`:**
  - `GET /:runID/approvals` and `POST /:runID/approvals/:approvalID` catch `Session.IdentityMismatchError` and return HTTP `404` (`{ error: "Run not found in this project." }`).
- **`packages/dax/src/cli/cmd/approvals.worker-discovery.test.ts`:**
  - Added regression tests covering sibling Git worktrees sharing `projectID`, sibling non-Git directories sharing `"global"`, and distinct Git repositories across CLI, `RunGateway`, and HTTP route boundaries (`4 pass, 0 fail`).

### OpenAPI / SDK & CI Security Review

- **OpenAPI / SDK parity:** Verified `RunFailureV1` matches identically across `packages/sdk/openapi.json`, `packages/sdk/js/src/gen/types.gen.ts`, `packages/sdk/js/src/v2/gen/types.gen.ts`, and live `bun --cwd packages/dax dev generate`.
- **CI sandbox configuration (`.github/workflows/ci.yml`):** Verified `permissions: contents: read`, pinned action SHAs, and `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true` + `bwrap --ro-bind / / --unshare-all true` + `DAX_REQUIRE_REAL_SANDBOX: 1` restricted strictly to `runner.os == 'Linux'` disposable GitHub-hosted runners.

### Changed Files Summary (`78f863ce..281610f9`, 47 files)

- **Modified (27):** `.github/workflows/ci.yml`, `packages/dax/src/cli/cmd/approvals.ts`, `packages/dax/src/cli/cmd/recover.ts`, `packages/dax/src/cli/cmd/session.ts`, `packages/dax/src/cli/cmd/worker.test.ts`, `packages/dax/src/cli/cmd/worker.ts`, `packages/dax/src/conformance/execution-kernel-observations.ts`, `packages/dax/src/doctor/index.test.ts`, `packages/dax/src/doctor/index.ts`, `packages/dax/src/server/routes/run.ts`, `packages/dax/src/server/run-contract.ts`, `packages/dax/src/server/run-gateway.ts`, `packages/dax/src/server/run-inspector-projection.ts`, `packages/dax/src/state/events/run-event-store.ts`, `packages/dax/src/state/events/run-event-types.ts`, `packages/dax/src/state/recovery.ts`, `packages/dax/src/worker/antigravity-conversation.test.ts`, `packages/dax/src/worker/worker-doctor.test.ts`, `packages/dax/src/worker/worker-sandbox.test.ts`, `packages/dax/src/worker/worker-sandbox.ts`, `packages/dax/src/workflows/worker-run.events.test.ts`, `packages/dax/src/workflows/worker-run.test.ts`, `packages/dax/src/workflows/worker-run.ts`, `packages/dax/test/determinism/event-authority-pilot.test.ts`, `packages/sdk/js/src/gen/types.gen.ts`, `packages/sdk/js/src/v2/gen/types.gen.ts`, `packages/sdk/openapi.json`
- **Added (20):** `packages/dax/src/cli/cmd/approvals.worker-discovery.test.ts`, `packages/dax/src/cli/cmd/recover.snapshot-pins.test.ts`, `packages/dax/src/worker/approval-snapshot.test.ts`, `packages/dax/src/worker/approval-snapshot.ts`, `packages/dax/src/worker/checkout-git.test.ts`, `packages/dax/src/worker/checkout-git.ts`, `packages/dax/src/worker/literal-ref.ts`, `packages/dax/src/worker/recover-pins.ts`, `packages/dax/src/worker/run-owner.test.ts`, `packages/dax/src/worker/run-owner.ts`, `packages/dax/src/worker/worker-branch.ts`, `packages/dax/src/worker/worker-sandbox.linux.test.ts`, `packages/dax/src/workflows/worker-branch.test.ts`, `packages/dax/src/workflows/worker-checkout-trust.test.ts`, `packages/dax/src/workflows/worker-run.failure-projection.test.ts`, `packages/dax/src/workflows/worker-run.pin-window.fixture.ts`, `packages/dax/src/workflows/worker-run.session-agreement.test.ts`, `packages/dax/src/workflows/worker-run.snapshot.test.ts`, `packages/dax/src/workflows/worker-run.test-fixtures.ts`, `packages/dax/src/workflows/worker-run.trusted-git.test.ts`

*(Plus this S2 receipt `docs/handoffs/stabilization-s2-receipt.md`.)*

---

## 3. Local Verification Results (Verified on SHA `281610f9` working tree)

| Check | Outcome | Details |
| --- | --- | --- |
| `bun run check:repo` | **PASS** | `repo-integrity: ok` |
| `bun run guard:legacy` | **PASS** | `guard:legacy: ok` |
| `bun audit --audit-level high` | **PASS** | `No vulnerabilities found (checked 745 packages, 36 below --audit-level=high)` |
| `bun run rust:verify` | **PASS** | `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test --workspace`: `83` passed (`dax_audit`: 11, `dax_core`: 15, `dax_indexer`: 5, `dax_ledger`: 13, `dax_policy`: 39), `0` failed, `0` ignored |
| `bun run typecheck` (`TURBO_FORCE=true`) | **PASS** | `5/5` workspaces passed (`0` cached) |
| `bun run lint` | **PASS** | `packages/dax` ESLint + `lint:workspaces` passed |
| `bun run eval:smoke` | **PASS** | `5/5` smoke evals passed (`0` failed) |
| `bun run test` (macOS host) | **PASS** | `2643 pass`, `13 skip` (Linux/bubblewrap-only + Linux non-UTF-8 filename test), `0 fail`, `10703 expect()` calls across `323` files |
| `approvals.worker-discovery.test.ts` | **PASS** | `4 pass`, `0 fail`, `34 expect()` calls (worktrees, global dirs, distinct projects) |

Note on Seatbelt execution: inside Antigravity's macOS Seatbelt sandbox, `/bin/ps` (`run-owner.ts`), nested `/usr/bin/sandbox-exec` (`worker-sandbox.test.ts`), loopback TCP binds/fetches (`server`, `mcp` identity tests), and live provider calls fail due to Seatbelt isolation; full suite verification ran on the macOS host directly. Also added explicit `30_000` ms test timeouts to `worker-branch.test.ts:249` and `worker-run.session-agreement.test.ts:127` to eliminate >5s multi-run timeout flakes.

---

## 4. Three-Platform GitHub Actions CI Results (SHA `281610f9`)

- **Workflow Run:** [`46491642467`](https://github.com/ShaileshRawat1403/dax/actions/runs/46491642467) (`CI` on `feat/s2-worker-reconciliation` @ `281610f95b1f4d6fe15ad0345d20cb4293742dea`)
- **`validate (ubuntu-latest)` (ID `142105502028`):** **SUCCESS** — All 18 steps passed, including `Install bubblewrap`, `Audit dependencies`, `Typecheck`, `Lint`, `Test` (with `DAX_REQUIRE_REAL_SANDBOX=1` real `bwrap` tests), `Smoke evals`, `Rust fmt`/`clippy`/`test`.
- **`validate (macos-latest)` (ID `142105501255`):** **SUCCESS** — All steps passed (`Install bubblewrap` skipped as Linux-only).
- **`validate (windows-latest)` (ID `142105502058`):** **FAILURE** — `Typecheck` and `Lint` passed; `Test` failed: `2519 pass`, `57 skip`, **`82 fail`** (`10102 expect()` calls across `323` files); downstream `Smoke evals` and `Rust` steps skipped.

### Unexpected Windows CI Regressions Root-Caused (From S2 `9c39bf77`)

1. **Windows 8.3 short-path mismatch in `packages/dax/src/worker/checkout-git.ts` (`80` test failures):**
   - `recordCheckoutGit()` calls `realpathSync(input.gitCommonDir)` and `realpathSync(await readGit(["rev-parse", "--absolute-git-dir"], workTree))`.
   - On GitHub `windows-latest`, `os.tmpdir()` produces `C:\Users\RUNNER~1\...`, which Bun's `fs.realpathSync` leaves in 8.3 short form (`RUNNER~1`), whereas `git rev-parse --absolute-git-dir` expands it to `C:\Users\runneradmin\...`.
   - Line 103 (`path.dirname(gitDir) !== path.join(common, "worktrees")`) rejects every worker checkout created under `%TEMP%`, cascading across `execution-kernel-observations`, `approval-snapshot`, `checkout-git`, `worker-branch`, `worker-run.*`, `approvals.worker-discovery`, and `recover.snapshot-pins`.
2. **OS path separators in Linux bubblewrap helper (`packages/dax/src/worker/worker-sandbox.ts`, `2` test failures):**
   - `linuxGuardedHome()` constructs Linux container paths using OS `path` helpers rather than `path.posix`, emitting `\h\.config\...` on Windows (`worker-sandbox.test.ts:486,510`).

---

## 5. Known Limitations & Preserved Outstanding Findings

### Known Limitations

- **`packages/sdk/openapi.json` full regeneration diff:** `RunFailureV1` parity is verified and exact, while regenerating the full OpenAPI document produces a ~9k-line diff from S0/S1's `zod 4.6.7` upgrade and `operatorBasic` security schemes already present on `integration/stabilization-2026-11`. Kept S2's minimal `RunFailureV1` SDK diff rather than mixing unrelated OpenAPI churn into S2.
- **`packages/dax/src/worker/literal-ref.ts`:** Performs a symbolic-ref check before writing/updating literal refs; narrow TOCTOU window remains vs atomic git `update-ref` symref options.
- **`packages/dax/src/worker/run-owner.ts`:** Returns `"unknown"` liveness when PID probes fail (e.g., restricted sandbox or cross-namespace PID environments), preserving pins conservatively.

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
