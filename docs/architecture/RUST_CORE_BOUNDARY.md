---
title: Rust Core Boundary
archetype: architecture
status: active
owner: Shailesh Rawat
maintainer: Shailesh Rawat
version: 0.1.0
tags:
  - dax
  - architecture
  - rust
---

# Rust Core Boundary

## Purpose

DAX uses TypeScript for orchestration, product surfaces, provider integrations, ACP/MCP adapters, and fast workflow iteration.

DAX will use Rust only for deterministic, safety-critical, replayable, or performance-sensitive runtime components.

The goal is not to rewrite DAX in Rust.

The goal is to make DAX's deterministic runtime contract provable.

## Rust Owns

- run state machine
- canonical event replay
- transition validation
- policy decision evaluation
- approval gate evaluation
- audit posture calculation
- deterministic proof reports
- repo indexing and structured context extraction
- safe command execution, if needed later

## TypeScript Owns

- CLI and TUI
- ACP server
- MCP and FastMCP adapters
- provider integrations
- prompt assembly
- model streaming
- config and auth UX
- Project Memory UX
- SDK and API surface
- docs and release scripts

## Boundary Rule

TypeScript orchestrates.

Rust decides deterministic facts.

TypeScript renders and integrates.

## First Rust Milestone

Given a canonical DAX event log, Rust must reconstruct the same final run state every time.

This proves the runtime contract without claiming model output determinism.

## Non-Goals

- no full rewrite
- no TUI migration
- no provider migration
- no ACP rewrite
- no MCP rewrite
- no premature NAPI or WASM binding
- no duplicate policy logic across TypeScript and Rust

## Initial Integration Method

Rust will be added as a sidecar binary first.

TypeScript will call the Rust binary through a JSON boundary.

Later, if profiling proves the need, DAX may consider NAPI or WASM for specific hot paths.

## Success Criteria

- same event input produces same final state
- invalid transitions are rejected
- approval requirements are deterministic
- audit posture is derived from structured facts
- proof reports can be generated in CI

## Individual Sidecar Status (`SOURCE_VERIFIED` at `78f863ce`)

All five sidecar crates exist in `Cargo.toml`, resolve via
`packages/dax/src/rust/resolve-binary.ts` (`DAX_RUST_BIN_DIR` → executable-adjacent
binary → `cargo run -q -p <crate>-bin --`), and communicate over JSON stdio.
However, release availability, runtime wiring, and fallback behavior differ per
sidecar:

| Sidecar | Release Packaging (`v2.0.1` `publication.json`) | Runtime Integration & Activation | When Binary Is Absent |
|---|---|---|---|
| `dax-core` | Bundled in `dax-linux-x64.tar.gz` only; omitted in ARM64, macOS, and Windows release archives | Live CLI integration via `dax verify replay` (`src/cli/cmd/verify.ts` → `src/verify/replay.ts`), plus `eval:smoke` & `release:check` | Throws `DaxCoreError` (unless `cargo run` succeeds with local Rust toolchain) |
| `dax-policy` | Bundled in `dax-linux-x64.tar.gz` only | Opt-in live governance integration in `src/governance/next.ts` (`classifyPathsWithRust`), **disabled by default** unless `DAX_RUST_POLICY=1\|true`; also used by `release:check` | **Fails closed** (`PolicyUnavailableError`) when `DAX_RUST_POLICY` is enabled; not invoked when unset |
| `dax-indexer` | Bundled in `dax-linux-x64.tar.gz` only | Opt-in live intent-hint integration in `src/intent/interpret.ts` (`getRelevantFiles`), **disabled by default** unless `DAX_INDEXER=1\|true`; also used by `eval:smoke` | **Degrades cleanly** to regex prompt hints (`indexerUnavailable`) |
| `dax-audit` | Bundled in `dax-linux-x64.tar.gz` only | Proof/eval/release-check surface (`script/release-check.ts`, `script/eval.ts`, `demo:proof-ladder`, tests); **not wired** into live run/session execution | Not invoked in normal live runs; proof commands fail if no binary or `cargo` |
| `dax-ledger` | Bundled in `dax-linux-x64.tar.gz` only | Proof/test surface only (`src/pm/chain.ts` mirrors golden vectors in TS; `dax verify audit` uses TS `PM.verify_events`); live `DAX_LEDGER=1` emission is **not wired** | Not invoked in live runs (`RUST_LEDGER.md`) |
| `dax-storage` | None (not built) | **Planned candidate architecture only** (`RUST_STORAGE.md` — no code exists) | N/A (JSON stores remain active) |
