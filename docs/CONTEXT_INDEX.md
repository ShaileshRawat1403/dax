---
title: DAX Context Index
archetype: index
status: active
owner: Shailesh Rawat
maintainer: Shailesh Rawat
version: "0.1.0"
tags:
  - dax
  - index
  - onboarding
  - maintenance
last_reviewed: 2026-12-02
---

# DAX Context Index

Use this index for selective, task-scoped context retrieval instead of reading the entire documentation corpus.

> **Branch-local provenance rule:** Documents marked **branch-local** are not committed on `integration/stabilization-2026-11` (`78f863ce`). Inspect them on their owning branch (for example via `git show <sha>:<path>`) and verify source code directly before acting.

---

## 1. Mandatory Startup Sequence (Claude Code & Contributors)

1. [AGENTS.md](../AGENTS.md) — primary repository rules, write boundaries, sole-owner status, and branch hygiene.
2. [CLAUDE.md](../CLAUDE.md) — Claude Code hard rules and working defaults.
3. [docs/STACK_OPERATING_MODEL.md](./STACK_OPERATING_MODEL.md) — cross-repo anti-drift boundaries (`DAX = standalone governed coding runtime`, `Picobot = ingress`, `Soothsayer = operator plane`, `Flowright = enterprise workflow truth`).
4. [docs/MULTI_AGENT_SOP.md](./MULTI_AGENT_SOP.md) — Tier-1 vs Tier-2 validation rules (`.github/workflows/`, release scripts, `src/governance/`, `src/state/events/`, `src/execution/`, `docs/product/claims-and-evidence.md`).
5. [docs/DAX_STATUS.md](./DAX_STATUS.md) — current release baseline, active branch checkpoints, and capability/validation posture.
6. [docs/RISKS_AND_OPEN_DECISIONS.md](./RISKS_AND_OPEN_DECISIONS.md) — open governance defects (`G01`–`G07`), verification gaps, and architectural decisions.

---

## 2. Task-to-Context Retrieval Matrix

| Agent Task | Relevant Docs | Source Directories & Entry Points | Tests & Checks | Dependencies & Governance |
|---|---|---|---|---|
| **Review a governed worker change** | [byoa-strategy.md](./dax/byoa-strategy.md), [DAX_STATUS.md](./DAX_STATUS.md); branch-local `docs/handoffs/stabilization-s2-receipt.md` (`feat/s2-worker-reconciliation` @ `0a50c439`) | `packages/dax/src/workflows/worker-run.ts`, `packages/dax/src/worker/{worker-adapter,worker-sandbox,egress-allowlist,egress-proxy,checkout-git,approval-snapshot,run-owner,recover-pins,literal-ref,antigravity-*}.ts` | `packages/dax/src/worker/*.test.ts`, `packages/dax/src/workflows/worker-*.test.ts`; Linux `worker-sandbox.linux.test.ts` (`DAX_REQUIRE_REAL_SANDBOX=1`) | **Tier 2** (`MULTI_AGENT_SOP.md`); macOS Seatbelt / Linux `bwrap`; native Windows fails closed (WSL2 supported). |
| **Investigate approval settlement (`G01`/`G08`)** | [DAX_EVENT_DRIVEN_LIFECYCLE.md](./architecture/DAX_EVENT_DRIVEN_LIFECYCLE.md), [RISKS_AND_OPEN_DECISIONS.md](./RISKS_AND_OPEN_DECISIONS.md), [handoff-cli-deny.md](./handoffs/handoff-cli-deny.md) | `packages/dax/src/server/run-gateway.ts` (`RunGateway`), `packages/dax/src/governance/next.ts` (`Permission`), `packages/dax/src/approval/*`, `packages/dax/src/cli/cmd/approvals.ts`, `packages/dax/src/server/routes/{run,permission}.ts` | `packages/dax/test/determinism/` approval tests; branch-local `approvals.worker-discovery.test.ts` (`feat/s2-worker-reconciliation` @ `0a50c439`) | **Tier 2** (`src/governance/`, `src/state/events/`); verify synthetic/missing IDs and non-approval route scoping. |
| **Refine the Web `/review` interface** | [UX_CONTRACT.md](./UX_CONTRACT.md), [web-polish.md](./handoffs/web-polish.md); branch-local `docs/handoffs/ux01-web-refinement.md` (`feat/ux01-experience` @ `bae2e2e3`) | `packages/dax/src/server/web/{review.ts,index.review.html,style.review.css,client.review.js,client.chat.js,model.review.js,governance.review.js,browser-safe.review.ts,inspector.review.ts}` | `bun test packages/dax/src/server/web`, `bun run --cwd packages/dax lint` & `typecheck` | **Tier 2** for client governance aggregation/draft continuity; preserve `script-src 'self'`, `browserSafe()` boundaries, and manual auth smoke tests. |
| **Add or update a model provider** | [providers.md](./product/providers.md), [antigravity-verification.md](./providers/antigravity-verification.md) | `packages/dax/src/provider/{provider,models,auth}.ts`, `packages/dax/src/auth/index.ts`, `packages/dax/src/plugin/index.ts`, `packages/dax/src/server/routes/provider.ts` | `packages/dax/src/provider/*.test.ts` | Preserve `supportsDirectModelAccess()` retirement of native Anthropic OAuth and `antigravity-import`. |
| **Review an MCP integration (`G02`/`G07`)** | [TOOLS_AND_RISK_MATRIX.md](./product/TOOLS_AND_RISK_MATRIX.md), [s2-continuation-handoff.md](./handoffs/s2-continuation-handoff.md), [RISKS_AND_OPEN_DECISIONS.md](./RISKS_AND_OPEN_DECISIONS.md) | `packages/dax/src/mcp/{index,config-file,oauth-provider,oauth-callback,registry}.ts`, `packages/dax/src/project/trust.ts`, `packages/dax/src/server/routes/mcp.ts`, `packages/dax/src/server/web/extensions.review.ts` | `packages/dax/src/mcp/*.test.ts`, `packages/dax/src/project/*.test.ts` | **Tier 2** security-sensitive; local MCP requires `dax trust` + HMAC confirmation; OAuth callback port `19876`. |
| **Investigate runtime recovery** | [DAX_EVENT_DRIVEN_LIFECYCLE.md](./architecture/DAX_EVENT_DRIVEN_LIFECYCLE.md), [determinism-spec.md](./dax/determinism-spec.md), [RUNS_APPROVALS_AND_RECOVERY.md](./product/RUNS_APPROVALS_AND_RECOVERY.md) | `packages/dax/src/state/{run-lifecycle,recovery}.ts`, `packages/dax/src/state/events/{recovery,runtime-recovery,run-event-store,run-reducer}.ts`, `packages/dax/src/cli/cmd/recover.ts`; branch-local `src/worker/{run-owner,recover-pins}.ts` (`0a50c439`) | `packages/dax/test/determinism/` recovery tests; branch-local `recover.snapshot-pins.test.ts` (`0a50c439`) | **Tier 2** (`src/state/events/`); fail-closed pin retention when PID liveness is `"unknown"`. |
| **Qualify ARM64 / PocketFabric deployment** | [OPEN_SOURCE_STACK_DEPLOYMENT.md](./OPEN_SOURCE_STACK_DEPLOYMENT.md), [RUST_CORE_BOUNDARY.md](./architecture/RUST_CORE_BOUNDARY.md), [RISKS_AND_OPEN_DECISIONS.md](./RISKS_AND_OPEN_DECISIONS.md) | `packages/dax/script/build.ts`, `packages/dax/src/rust/resolve-binary.ts`, `packages/dax/src/global/index.ts`, `packages/dax/src/server/server.ts`, `Dockerfile`, `railway.toml`, `.github/workflows/release.yml` | `bun run rust:verify`, [publication.json](./tooling/evidence/release-2.0.1/published/publication.json) | **Tier 2** release/platform; only `dax-linux-x64.tar.gz` bundles all 5 Rust sidecars in `v2.0.1`. |
| **Prepare a release** | [release-readiness.md](./product/release-readiness.md), [release-2.0.1.md](./product/release-2.0.1.md), [RELEASE_GATES.md](../RELEASE_GATES.md), [CHANGELOG.md](../CHANGELOG.md) | `package.json`, `script/{release-check,check-repo-integrity,guard-legacy}.ts`, `packages/dax/script/build.ts`, `.github/workflows/{ci,release,publish-homebrew,publish-winget}.yml`, `packages/sdk/openapi.json` | `bun run release:gates`, `DAX_RELEASE=1 bun run release:check`, `bun audit --audit-level high` | **Tier 2** (`MULTI_AGENT_SOP.md`); exact-commit 3-OS CI required before tagging. |
| **Audit or modify Rust proof sidecars** | [crates/README.md](../crates/README.md), [RUST_CORE_BOUNDARY.md](./architecture/RUST_CORE_BOUNDARY.md), [RUST_PROOF_LADDER.md](./architecture/RUST_PROOF_LADDER.md), [RUST_POLICY_LIVE_INTEGRATION.md](./architecture/RUST_POLICY_LIVE_INTEGRATION.md), [RUST_LEDGER.md](./architecture/RUST_LEDGER.md), [RUST_STORAGE.md](./architecture/RUST_STORAGE.md) | `crates/dax-{core,policy,audit,ledger,indexer}*/`, `packages/dax/src/rust/*.ts` | `bun run rust:verify`, `bun run eval:smoke`, `crates/*/tests/` golden fixtures | **Tier 2**; JSON-stdio boundary only; preserve individual opt-in/fallback semantics. |

---

## 3. Knowledge Maintenance Contract

Keep repository knowledge accurate without introducing databases, indexing services, or parallel doc trees:

1. **Sprint closeout** updates [docs/DAX_STATUS.md](./DAX_STATUS.md) and the active handoff receipt under `docs/handoffs/` with exact branch names, inspected SHAs, and verified vs pending checks.
2. **Architecture or contract changes** update the affected canonical document (`docs/architecture/`, `docs/dax/`, `docs/UX_CONTRACT.md`) in the same workstream or its Tier-2 closeout.
3. **Risk or defect resolution** updates [docs/RISKS_AND_OPEN_DECISIONS.md](./RISKS_AND_OPEN_DECISIONS.md) only after linking concrete implementation and verification evidence; never mark an unreviewed branch fix as an accepted guarantee.
4. **Release preparation** reconciles `RELEASE_GATES.md`, `CHANGELOG.md`, `docs/DAX_STATUS.md`, and `docs/product/release-*.md` against tagged provenance before claiming shipped support.
5. **Selective loading:** Agents read only the startup set and the task row needed for their work, verifying `file:line` truth in source before acting.
