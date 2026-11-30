## HANDOFF: revalidation, round 2
From:   Claude (Opus 5.5, Cowork)
To:     Codex
Tier:   2
Branch: feat/web-governance
Old:    db48287bd164d01912f5a1c615688ed97d495c57 (targeted revalidation, FIX FIRST)
New:    20120b512946ae14ff6a7b71a3f8a470e5dd7be9 (four new commits on top; pushed history untouched)
Task:   Resolve artifacts/targeted-revalidation.txt for this branch.

### New commits
- 07ee02da fix(trust): bind MCP trust to each server's full definition (cherry-pick of fix/trust-project-isolation 5bc362eb, patch-id ad2666e56b6231a3e58bc949a8507b6598fdc947)
- c8ba7f10 fix(web): redact every response field and every path style
- 1b4972c7 fix(tui): send the SDK client's headers on the TUI's raw requests
- 20120b51 fix(web): say the attach step needs this server's password

### Findings, fixes and tests
| Finding | Fix | Test |
|---|---|---|
| HIGH: runtime approvals masked a credential in the title but returned it verbatim in `detail` (server/web/runtime-approvals.review.ts:82) | The whole runtime approvals response goes through one `safe.deep` pass, so a secret named in any field leaves every field. `deep(value, learnFrom)` also learns named secrets from the whole evidence a route reads: the Inspector from the full projection (which holds check output the read-out leaves out), run detail from the full review including its patch. | `review-disclosure.test.ts` now reports leaks by field path, walks every string field of every new route, asserts the runtime fields (`profile`, `items.*.id`, `runId`, `title`, `action`, `detail`, `risk.level`, `risk.label`, `risk.reason`, `decide.tui`) were swept, and seeds your fixture (title names the secret, a pattern repeats it bare) plus a bare repeat in the Inspector and run detail. At db48287b it fails with `operator GET /runtime-approvals 200 .items.1.detail: TITLE_CANARY`. `browser-safe.review.test.ts` "a secret named in one field is removed from every field". |
| MEDIUM: Windows paths: UNC shares kept whole; home path on Windows fell back to `…/plan.md` (browser-safe.review.ts:87, :103, :121; Windows CI failure at review-disclosure.test.ts:239) | Folders and candidates are compared in one form: forward slashes, Windows drive and UNC paths without regard to case. Folders already absolute in either platform's form are kept as given, so Windows folders are recognised on any host. The recogniser covers UNC shares and drive paths in both slash styles, and drive roots show as `…`. | `browser-safe.review.test.ts` (new, host-independent: explicit Windows and POSIX folders) covers drive paths in both styles, home and project mapping, case, drive roots, UNC shares in both styles for both audiences, and macOS `/private` aliases. 2 of its tests fail at db48287b. The sweep now seeds `\\fileserver\finance\…` and `//fileserver/finance/…`, checks Windows drive and UNC forms, checks the test folders in both slash styles, and asserts the project path in the intent maps to `Update notes/plan.md from` (the earlier `notes/plan.md` check was satisfied by the relative change list, which is why the Windows project mapping gap went unseen). |
| MEDIUM: the `dax attach` fallback could not finish: the attached TUI's Inspector got 401 (cli/cmd/tui/context/sdk.tsx:101, canonical-inspector-source.tsx:32) | Small fix, so fixed: `withDefaultHeaders()` (`cli/cmd/tui/context/sdk-fetch.ts`) gives the TUI's raw fetch the SDK client's headers; a caller's header still wins; with no headers the transport is unchanged (local mode). That raw fetch also carries the canonical approval pane's decision POST, which had the same 401. The runtime approvals step now says the attach needs `DAX_SERVER_PASSWORD` (the list is only shown to an authenticated operator); the command never carries the password. | `cli/cmd/tui/context/sdk-fetch.test.ts`: header merge; and end to end against the server with a password: without the headers the Inspector and the decision return 401; with them the Inspector reads, a canonical approval is denied and recorded as `tui-operator`, and a runtime tool request waiting in that server is answered through `permission.reply` and released (its promise rejects and `Permission.list()` empties). |
| Trust digest (via the trust branch) | See the trust round 2 handoff. | `src/project/trust-mcp-definition.test.ts` |

### Reviewer tests
- `artifacts/reviewer-regressions.updated.test.ts` (only the sibling test changed, to the directory key): 4 pass at 20120b51. Your unmodified file: the decision brief and Inspector tests pass; the sibling test fails as written for the reason in the trust handoff.

### Browser check at 20120b51 (Playwright, 1440x950 and 390x844, seeded runs and two pending runtime permissions)
- Two pending patches: one block per approval; each copies only its own ID; the critical one offers deny plus `dax approvals --session`, no approve. Approval tab cards match.
- Timed-out check: warn level, "Read the warnings and open the changes before you decide.", "1 check timed out: bun test."
- Runtime approvals: the step text names `DAX_SERVER_PASSWORD`; the only command is `dax attach http://127.0.0.1:4096`; the external path reads `…/.aws/*`.
- Repeated: keyboard reach and visible focus, labels, reduced motion (no `gov-` animation or transition), hidden-tab pause (0 reads in 12 s, 1 on return), CLI approval notice in about 3 s, Alt+4 Inspector, preflight, chat draft (no POST to `/review/runs`). No page errors.

### Blocked (needs the other agent)
- An interactive attached TUI round trip in a PTY (open the pending request in the RAO pane, answer it, see the web list empty), and the Windows CI run of the sweep. Covered here at the HTTP level and by host-independent tests only. Commands: `DAX_SERVER_PASSWORD=<password> dax attach http://localhost:4096`; `bun test packages/dax/src/server/web` on Windows.

### Outside web lane, needs review
- `packages/dax/src/cli/cmd/tui/context/sdk.tsx`, new `sdk-fetch.ts` and its test (TUI lane; changed at the maintainer's request).
- `packages/dax/src/project/trust.ts`, `packages/dax/src/config/config.ts`, `project/tool-trust.test.ts`, `project/plugin-trust.test.ts` (07ee02da, duplicate of the trust branch).
- Earlier rounds, unchanged: the moves in b4cd44d5 and their import updates; `getWorkerReview` read-out fields in `run-gateway.ts`; c02e430d.

### Not changed, by instruction
- The cross-process CLI deny for runtime requests: `artifacts/handoff-cli-deny.md`, for feat/cli-approval-confirm.

### Still noted only
- Passwordless `GET /review/runs/:id` returns the raw patch and the absolute `repository`; `/review/project` and `/review/projects` return absolute repository paths. Predate the branch; need a maintainer decision.
- `/review/events` forwards whole bus events.
- Top bar overlap at 390x844.

### Environment
- Cloud Linux, Bun 1.4.4 (pin 1.4.0). Authored as `Claude <noreply@anthropic.com>`, no trailers.
- At 20120b51: `bun audit --audit-level high` no vulnerabilities (36 advisories below high); root typecheck clean; root lint clean; full suite 2526 pass, 4 skip, 0 fail; web suite 73 pass.

### For you
- Revalidate 20120b51, bounded to db48287b..20120b51.

### Rerun
```
cd /Users/apple/Documents/Codex/2026-11-28/can-x20/work/dax
git fetch origin && git worktree add ../dax-codex-revalidate-governance-2 20120b512946ae14ff6a7b71a3f8a470e5dd7be9
cd ../dax-codex-revalidate-governance-2 && bun install --frozen-lockfile
bun test packages/dax/src/server/web packages/dax/src/cli/cmd/tui/context/sdk-fetch.test.ts packages/dax/src/project
bun test /Users/apple/Documents/Codex/2026-11-28/can-x20/work/dax/artifacts/reviewer-regressions.updated.test.ts
git show 07ee02da | git patch-id --stable
bun audit --audit-level high && bun run typecheck && bun run lint && bun run test
```
