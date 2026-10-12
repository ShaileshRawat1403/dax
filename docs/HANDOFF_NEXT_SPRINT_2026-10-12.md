# DAX pause and next-sprint handoff

Recorded 2026-10-12 at the maintainer's request. The maintainer requested removal of local source checkouts and DAX-only caches,
not the installed CLI. The mistakenly removed CLI is being restored to 2.0.1.
History, unfinished drafts and evidence must be privately archived before source removal;
credentials, sessions and shared runtimes remain untouched.
No implementation sprint, automatic monitor or release is scheduled by this handoff.

## Verified baseline

- Published stable release: [v2.0.1](https://github.com/ShaileshRawat1403/dax/releases/tag/v2.0.1),
  binary/tag source `fe911e57415dcfa9d101bd2584b28d2ea3c84694`.
- Runtime/docs main before this handoff: `3999e771f8f995d505a57f7de91228b0d155ed20`.
  [Final main CI](https://github.com/ShaileshRawat1403/dax/actions/runs/37869026313)
  passed Ubuntu, macOS and Windows; [release workflow](https://github.com/ShaileshRawat1403/dax/actions/runs/37793057627)
  passed. [Published-byte/install evidence](tooling/evidence/release-2.0.1/published/README.md)
  retains eleven archive hashes, installer and packaged diagnostic controls.
- Prior pinned-Bun full gates: 2,407 passes, zero failures and no macOS skips.
  Platform-specific exclusions remain; this is not a claim of defect freedom.
- Original scoped sprint ledger is empty and record-class coverage is 11/11.
  Unsupported reviewed executable bindings and historical unknown coverage remain
  explicit limits, not silently supported capabilities.
- Native Claude subscription OAuth was retired in 2.0.1. API keys and legacy
  API-key provider IDs remain; the official Claude Code worker uses its own CLI
  authentication. AGY is an external-agent conversation, not direct native-model
  tool execution. Do not revive identity spoofing or promise subscription eligibility.

## Local source removal and preserved state

The installed DAX 2.0.1 CLI is retained. Its initial removal was an agent mistake,
not maintainer intent. Restore it using the checksum-verifying release installer.
The DAX-only legacy start/stop wrappers are privately backed up; their restoration
must preserve their original bytes and must not execute them or stop processes.

Local source checkouts and their dependency/build caches are authorized for removal
only after verified private backup. The backup location for this closeout is
`/Users/ananyalayek/DAX-pause-backup-2026-10-12`. Keep full Git history, the dirty
API/SDK draft, unmerged refs, local configuration and validation evidence there.
Archives may contain secrets: never publish them. The backup receipt records what
was actually archived and removed; this document describes the authorized scope,
not proof that a later filesystem operation completed.

DAX user data/auth/config, `.picobot`, shared Bun/Node/Rust caches and other projects
(including Verb) stay untouched. No process or service is stopped. After removing
a checkout, terminals previously inside it must `cd ~` before launching commands.

## Prioritized backlog — proposals, not active work

| Priority | Slice | Acceptance boundary |
| --- | --- | --- |
| P1 | Deleted-working-directory startup UX | Reproduce `uv_cwd`/ENOENT from a removed directory. Guard before CLI dependency startup; version/help should either work or fail clearly. Project launch must give an actionable message and never silently switch projects. Test the real compiled entry point. No change to other projects such as the reported goatee staging directory. |
| P1 | AGY conversation latency | Measure cold/warm startup, CLI spawn, first event/token, stream delivery and TUI rendering with the real path; compare separately with native DAX chat. Optimize the measured bottleneck only. Preserve process ownership, interruption and review boundaries; no guessed cause or unsupported native subscription bridge. |
| P1 | Windows reliability follow-up | Preserve earlier native-ledger AccessDenied and compiled-probe fixture EBUSY evidence. Lock-only bounded handling ships in 2.0.1, but original operation/handle causes remain unidentified. Identify owners/handles before changing teardown; prove cancellation/awaited cleanup without skips, weaker assertions or blind reruns. |
| P2 | Preserved API/SDK draft triage | Inspect the dirty `feat/conformance-closeout` checkout and compare its 14 changed/new files with current main. Several are already identical; preserve the rest, rebase deliberately and review any reusable change. Do not merge an old draft wholesale or infer a release defect from branch presence. |
| P2 | Additional reviewed executable bindings | Plugin/local-MCP/worker/verifier bindings remain unsupported and denied in reviewed runs. Any extension needs a bounded architecture proposal, real production controls, denial/bypass tests and explicit compatibility decisions. Descriptors alone grant no authority. |
| P3 | Bounded parallel processing idea | Discussion-only idea adapted to DAX. First demonstrate a high-value small slice with independent tasks, bounded concurrency, separate child authority, cancellation and provenance. Avoid a generic orchestrator or Jev clone. No implementation approved. |
| P3 | Further aesthetics | Home identity/spacing was shipped; broader session UI polish is unstarted. Keep cosmetic scope, existing actions/keyboard focus/navigation/approvals and narrow-layout acceptance. |

The previous Running-label observation is separate from response delivery and
completion authority. 2.0.0 shipped live activity separately from durable state;
reproduce any current discrepancy before declaring it unresolved or fixed anew.

## Preserved unfinished work and history

- Dirty API/SDK checkout: `/Users/ananyalayek/.codex/worktrees/conformance-closeout/dax`,
  branch `feat/conformance-closeout`, base `198948c110f9b8085350f9445595f19be40c55dc`.
  Fourteen changed/new files were preserved and verified unchanged on 2026-10-09.
  Recheck current state before resuming; never reset or overwrite it.
- Unmerged refs retained: `feat/capability-contract-grants`,
  `feat/native-grant-enforcement`, `feat/legacy-runtime-capability-descriptors`,
  `codex/review-grant-intent`, `codex/review-opus-ws1`, `docs/sol-to-opus-handover`.
  These contain earlier prototypes, review evidence and a historical handover;
  they are not automatically unfinished requirements for the published release.
- Sixteen clean merged worktrees were archived and retired; fifteen local and
  twelve remote branches were removed. Do not assume old checkout paths exist.
  Private archives, full Git bundle, ignored-file inventories and dirty-draft
  backup live under `artifacts/worktree-retirement-20261009` in the retained
  `dax-patched-deps-validation` worktree. Its README explains restoration. Source
  commits also remain in published main; archives may contain local settings.

## Resume procedure and rules

1. Read AGENTS.md, DAX_STATUS.md, MULTI_AGENT_SOP.md and STACK_OPERATING_MODEL.md.
   Fetch origin and inspect main/worktrees/dirty state; this handoff is a dated
   snapshot, not proof that later state is unchanged.
2. Select one bounded backlog slice and an owned feature branch/worktree. No
   patches in another agent's unfinished checkout; no force push, shared reset,
   stale handover implementation or automatic old-branch merge.
3. Use Bun 1.4.0 explicitly and `bun install --frozen-lockfile`. Provision the pinned runtime again after restoring or cloning the source;
   removed checkout paths must not be treated as durable runtime locations. Use fresh test home/XDG paths and the documented Node
   4GiB heap for complete gates; preserve failures and exact source provenance.
4. If the installed CLI ever needs repair, from restored source run
   `DAX_VERSION=v2.0.1 bash script/install.sh`, then verify `dax --version` from
   an existing directory. The installer verifies archive checksums. Do not copy
   an arbitrary old build or rewrite published tags. The installed CLI is intended to remain available.
5. Match checks to the diff. Runtime/authority/concurrency changes need focused
   negative controls and applicable complete gates/platform CI; docs-only changes
   need evidence/link/integrity review. Solo validation is not independent review.
   No broad error-free guarantee, new tag or cleanup of another project is implied.
