# DAX — Parked (2026-12-02) — Resume Guide

DAX development is paused by maintainer decision; CoVerb is the primary AI development workstation. DAX is preserved as an independently recoverable governed execution harness. Nothing below has shipped beyond `v2.0.1`.

## Where everything is

| What | Ref (branch / tag) | Status |
|---|---|---|
| Last release | tag `v2.0.1` → `fe911e57` | Released |
| Mainline | `main` @ `cca17590` | Baseline |
| S0/S1 stabilization | `integration/stabilization-2026-11`, tag `park/2026-12-02/integration` (`78f863ce`) | Stabilized, unmerged to `main` |
| S2 worker reconciliation | `feat/s2-worker-reconciliation`, tag `park/2026-12-02/s2` (`0a50c439`) | Implemented; 3-OS CI self-reported; **pending independent Tier-2 acceptance** |
| UX01 Web refinement A–D | `feat/ux01-experience`, tag `park/2026-12-02/ux01` | Implemented; **pending Tier-2 review**; based on `78f863ce`, zero file overlap with S2 |
| Knowledge consolidation + this guide | `docs/knowledge-consolidation`, tag `park/2026-12-02/docs` | Unreviewed docs; see corrections below |

Branches are independent; none is merged into another. Tags pin the parked heads even if a branch is later deleted.

## How to resume

1. Read `AGENTS.md`, `CLAUDE.md`, then `docs/CONTEXT_INDEX.md` (on `docs/knowledge-consolidation`).
2. Treat agent receipts as claims: `docs/handoffs/stabilization-s2-receipt.md` (S2 branch) and `docs/handoffs/ux01-web-refinement.md` (UX01 branch).
3. Recommended order: independent Tier-2 review of S2 → merge S2 into integration → review UX01 → merge UX01 → reconcile docs → decide on `main`.

## Pending decisions

- Whether to resume DAX at all, or reuse parts of it as a harness for CoVerb.
- S2 acceptance, especially G08: `assertSessionDirectoryScope` (S2 only) skips non-session IDs and proceeds when a session ID is missing everywhere; only approval endpoints are scoped; other `/runs/:runID/*` routes are not.
- Docker/Railway support contract; ARM64 sidecar packaging; PocketFabric scope.
- Positioning wording ("personal development workstation") is a public claim awaiting maintainer sign-off.

## Known open risks (deferred, not blockers)

- G01–G07 open (`docs/RISKS_AND_OPEN_DECISIONS.md`); G08 fixed only on S2, unaccepted.
- `run-gateway.ts` maps any `session.error` while waiting for approval to `approval_denied` (`approval_rejected`).
- `inspector.review.ts` hardcodes `ok: true` on several evidence rows.
- Only `dax-linux-x64.tar.gz` ships Rust sidecars; the `cargo run` fallback works only from a source checkout.
- Egress proxy is cooperative, not kernel-enforced; native Windows workers fail closed; WSL2 is a pointer, not qualified.
- Authenticated `/review` launch never browser-tested; no XSS audit.
- `ci.yml` does not run on `integration/**` pushes.

## Known documentation corrections (from the 2026-12-02 Claude review)

- `docs/CONTEXT_INDEX.md` worker row lists S2-only files (`checkout-git`, `approval-snapshot`, `run-owner`, `recover-pins`, `literal-ref`, `worker-sandbox.linux.test.ts`) without marking them branch-local.
- Risk register: mark `assertSessionDirectoryScope` as S2-only; G06 `GET /runs` is unredacted but already scoped; R-04 omits `--allow-unauthenticated`; R-03 omits linux-x64 baseline/musl archives.
- Evidence vocabulary differs between the risk register and `docs/MULTI_AGENT_SOP.md`.
- `AGENTS.md` ownership section predates the pause.

## Recovery

Everything is on GitHub. To resume: `git clone https://github.com/ShaileshRawat1403/dax.git && git fetch --tags`, then check out the branch or `park/2026-12-02/*` tag you need. Local DAX runtime history was not preserved beyond the maintainer's Mac backups.
