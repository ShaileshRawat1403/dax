---
title: DAX Consolidated Risks and Open Decisions
archetype: risk-register
status: active
owner: Shailesh Rawat
maintainer: Shailesh Rawat
version: "0.1.0"
tags:
  - dax
  - risks
  - security
  - governance
  - decisions
last_reviewed: 2026-12-02
---

# DAX Consolidated Risks and Open Decisions

Single consolidated register for active technical debt, security-sensitive findings, verification gaps, and unresolved product/engineering decisions.

- **Baseline tree:** `integration/stabilization-2026-11` (`78f863cea87a0b58a5392557974b1612999889d2`)
- **Inspected candidate branches:** `feat/s2-worker-reconciliation` (`0a50c439`), `feat/ux01-experience` (`bae2e2e3`, unpushed)
- **Evidence classifications:** `SOURCE_VERIFIED` | `TEST_CONTRACT` | `HISTORICAL_VALIDATION` | `DOCUMENTED` | `INFERRED` | `UNVERIFIED` | `PLANNED` | `CONTRADICTED`

---

## 1. Governance & Security Findings (`G01`–`G08` + Residual Scoping)

> **Critical distinction (`SOURCE_VERIFIED` vs `UNVERIFIED`):**
> - **G08** has branch-local protections implemented on `feat/s2-worker-reconciliation` (`281610f9`, **not yet merged** into `integration/stabilization-2026-11` @ `78f863ce`). Those protections are self-validated (`stabilization-s2-receipt.md`) and **not yet an independently accepted Tier-2 security guarantee**.
> - `assertSessionDirectoryScope(runId)` in `packages/dax/src/server/run-gateway.ts` returns early when `!Identifier.schema("session").safeParse(runId).success` and proceeds if a valid `ses_...` ID is missing across all stored project indexes. **Synthetic, missing, and ambiguous session identity authorization requires independent verification.**
> - Non-approval routes in `packages/dax/src/server/routes/run.ts` (`GET /:runID`, `GET /:runID/inspector`, `POST /:runID/agy/finish`, `GET /:runID/agy/status`) and `SessionPrompt.prompt` rely on project-scoped `Session.get` rather than `assertSessionDirectoryScope` (`SOURCE_VERIFIED` route check; cross-worktree impact `INFERRED` / `UNVERIFIED`).

| ID | Severity | Status on `78f863ce` / Candidate Branches | Evidence & Location | Required Remediation / Next Check |
|---|---|---|---|---|
| **G01** | **High** | **Open** (`SOURCE_VERIFIED`) | `cli/cmd/approvals.ts` runs in a separate process where `Permission.list()` (`governance/next.ts`) is empty; `RunGateway.resolveApproval` skips `Permission.reply` without a live entry and `resumeCanonicalWorkflowApproval` resumes only `worker_run` v1 contracts, leaving generic `Permission.ask` promises blocked in the owning server. Unknown `/permission/:requestID/reply` returns `true`/no-op. | Route settlement to owning server or fail closed without silent success; add two-process integration test (S3). |
| **G02** | **High** | **Open** (`SOURCE_VERIFIED`) | `project/trust.ts` (`mcpFingerprint`) hashes only key names for `environment`/`headers`/`oauth`; `config/config.ts` skips non-local MCP servers (`entry.type !== "local"`). | Bind security-relevant configuration values without storing plaintext secrets; withhold untrusted remote MCP servers (S3). |
| **G03** | **Med–High** | **Open** (`SOURCE_VERIFIED`) | `server/web/review.ts` excludes `patch` and `repository` from `browserSafe()`; `/project` and `/projects` expose raw repository paths. | Define and enforce a remote-hosting disclosure policy across `/review/*` routes (S3). |
| **G04** | **Med–High** | **Open** (`SOURCE_VERIFIED`) | `server/instance-events.ts` streams raw `Bus.subscribeAll` events on `/review/events` without redaction. | Project SSE stream through an allowlisted `browserSafe()` layer (S3). |
| **G05** | **Pending** | **Unverified** (`DOCUMENTED`) | OAuth part 2 and live authenticated PTY `dax attach` approval/denial round-trip lack runtime verification. | Execute end-to-end OAuth part 2 and authenticated PTY round-trip acceptance (S3). |
| **G06** | **Med–High** | **Open** (`SOURCE_VERIFIED`) | `server/web/review.ts` (`GET /runs` → `getOverview`, non-worker `GET /runs/:id`), `server/web/chat.review.ts` (`GET /chats`, `GET /chats/:id`), and `GET /permission` bypass `browserSafe()` redaction/scoping. | Apply `browserSafe()` and consistent authorization gating across every `/review/*` and permission route (S3). |
| **G07** | **High** | **Open** (`SOURCE_VERIFIED`) | `mcp/config-file.ts` omits `needsTrust` and HMAC confirmation for `type: "remote"` while preserving `{env:NAME}` interpolation; `extensions.review.ts` triggers `Instance.dispose()` immediately on save. | Require trust withholding and confirmation for project remote MCP definitions (S3). |
| **G08** | **Medium** | **Implemented on `feat/s2-worker-reconciliation` (`281610f9`); Open on `78f863ce`; Pending Tier-2 acceptance** (`SOURCE_VERIFIED` / `UNVERIFIED`) | S2 adds `Instance.containsPath` scoping to `listPendingWorkerApprovals`, `getApprovals`, `resolveApproval`, and `getOverview`; non-approval routes (`routes/run.ts`) and synthetic/missing ID paths remain unverified. | Independently review S2 (`0a50c439`), verify synthetic/missing ID behavior, and test non-approval sibling-worktree isolation. |

---

## 2. Engineering, Packaging, Release & Security Debt

| ID | Severity | Subsystem | Evidence & Finding | Current Mitigation / Action |
|---|---|---|---|---|
| **R-01** | **Medium** | Web Security & Launch Qualification | On `feat/ux01-experience` (`bae2e2e3`), safe DOM construction (`createElement`/`textContent` in `parseAssistantBlocks`) + `script-src 'self'` CSP reduce risk, but **only minimal XSS unit coverage exists and comprehensive XSS verification has not been done** (`SOURCE_VERIFIED` / `UNVERIFIED`). Authenticated `POST /review/runs` launch under `DAX_SERVER_PASSWORD` hit HTTP 401 in automated browser testing (`DOCUMENTED` in branch-local `ux01-web-refinement.md`). | Perform manual authenticated `dax web` smoke flow and dedicated XSS sink/URL-scheme audit before production web exposure. |
| **R-02** | **Medium** | Web Inspector Truth | `packages/dax/src/server/web/inspector.review.ts:55-96` hardcodes `ok: true` on `Intent`, `Execution result`, `Changes`, and `Blocked network requests` (`SOURCE_VERIFIED`). Intentionally excluded from UX01. | Wire `ok` indicators to actual event-authority outcomes in a dedicated server/projection slice. |
| **R-03** | **Medium** | ARM64 & Rust Sidecar Packaging | `.github/workflows/release.yml:17` builds only on `ubuntu-latest`; `docs/tooling/evidence/release-2.0.1/published/publication.json` confirms **only `dax-linux-x64.tar.gz` bundles all 5 Rust sidecars**, while `dax-darwin-arm64`, `dax-linux-arm64*`, `dax-darwin-x64*`, and `dax-windows-x64*` contain `dax`/`dax.exe` only (`SOURCE_VERIFIED`). | Runtime falls back to `cargo run` (requires Rust toolchain), TS fallback (`dax-indexer`), or fails closed (`DAX_RUST_POLICY=1`, `dax verify replay`). Decide and build multi-arch sidecar matrix before ARM64/PocketFabric release. |
| **R-04** | **Medium** | Container Deployment | `Dockerfile` and `railway.toml` run TypeScript source directly via `bun run`, lack `HEALTHCHECK` and persistent XDG volume mounts (`Global.Path.{data,config,state}`), and no CI builds or publishes a container image (`SOURCE_VERIFIED`). | Non-loopback `listen()` requires `DAX_SERVER_PASSWORD` (`server.ts:572-581`). Decide whether Docker/Railway is dev-only or supported production. |
| **R-05** | **Medium** | Worker Confinement & Ref TOCTOU | External workers bypass inner prompts (`yolo`/`acceptEdits`); `egress-proxy.ts` is cooperative proxy confinement (not a kernel packet filter); native Windows workers fail closed; branch-local `literal-ref.ts` (`0a50c439`) retains a narrow symbolic-ref TOCTOU window (`SOURCE_VERIFIED` / `DOCUMENTED`). | Disposable checkout + `seatbelt`/`bwrap` + kernel diff + `patch_apply` gate; use container/VM for untrusted confidentiality boundaries. |
| **R-06** | **Medium** | Release Truth & CI Triggers | `.github/workflows/ci.yml` omits `integration/**` from `on.push.branches`; `publish-homebrew.yml` / `publish-winget.yml` / `docs/product/distribution.md` / `packages/dax/script/publish.ts` retain stale `dax-tui` defaults; `docs/releases/` stops at `v1.2.0` (`2.0.x` notes live in `docs/product/`); root `script/build.ts` points to deleted `cli/index.ts` (`SOURCE_VERIFIED`). | Require PR/manual CI verification for `integration/**` merges; clean up packaging defaults and stale scripts in a dedicated chore/release PR. |
| **R-07** | **Low–Med** | Multi-Process State & Recovery | `ApprovalStore` lacks cross-process write locking; `state/recovery.ts` enumeration still depends on legacy compat session indexes (`stabilization-s2-receipt.md:141-142` on `0a50c439`); `resolveCanonicalApproval` scans project approvals when `authorityRunId` is omitted (`INFERRED`). | Single-writer normal flow; S3 backlog includes `ApprovalStore` locking and canonical run enumeration; `RUST_STORAGE.md` remains an unimplemented candidate. |
| **R-08** | **Low–Med** | Provider / Config Drift | `worker-adapter.ts` includes `GEMINI_API_KEY` / `GOOGLE_API_KEY` in `antigravity` `envAllowlist` despite its declared OAuth lane (`UNVERIFIED`); `config/config.ts` docs state 5,000 ms MCP timeout vs `DEFAULT_TIMEOUT = 30_000` in `mcp/index.ts`; `worker-doctor.ts` checks credential presence, not expiry (`SOURCE_VERIFIED`). | Verify intended Antigravity env behavior and reconcile MCP timeout docs/config. |

---

## 3. Unresolved Decisions & Planned Work

1. **S2 × UX01 Integration Path:** Reconcile `feat/s2-worker-reconciliation` (`0a50c439`) and `feat/ux01-experience` (`bae2e2e3`) sequentially after independent Tier-2 reviews. Zero file overlap exists relative to `78f863ce` (`48` S2 files vs `10` UX01 files), but semantic testing is mandatory where UX01 `/review` renders S2 `failure` projections, multi-approval state, and G08 directory-scoped discovery.
2. **Container & ARM64 Support Contract:** Confirm whether Docker/Railway is supported production infrastructure and whether ARM64 releases must bundle native Rust sidecars.
3. **PocketFabric & Personal Assistant Scope:** PocketFabric ARM64 deployment and persistent personal-assistant capabilities remain **planned backlog items** (`PLANNED`). External workers (`bwrap`) remain unsupported/unverified on Android Linux chroot environments until namespace isolation is demonstrated; any initial PocketFabric deployment must assume a restricted Web/conversational capability profile unless proven otherwise.
4. **Release Documentation Reconciliation:** Decide whether `RELEASE_GATES.md` remains archived at `v1.2.0` or becomes a living release ledger, and complete Phase 2 repairs flagged in [DOC_DRIFT_AUDIT.md](./architecture/DOC_DRIFT_AUDIT.md).
EOF
chmod 600 /Users/shaily/.gemini/antigravity/worktrees/dax/recover_deepseek_intelligence/docs/RISKS_AND_OPEN_DECISIONS.md