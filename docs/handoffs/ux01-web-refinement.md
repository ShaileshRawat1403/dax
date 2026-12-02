# UX01 Web Experience Refinement — Handoff & Review Package

- **Repository / Worktree**: `/Users/shaily/.gemini/antigravity/worktrees/dax/ux01_experience_refinement`
- **Branch**: `feat/ux01-experience`
- **Baseline**: `integration/stabilization-2026-11` (`78f863ce`)
- **Primary / S2 Checkout**: `/Users/dev/Work/dax` preserved untouched on `feat/s2-worker-reconciliation` (`0a50c439ca34e430c8e6d4bdd7b1a09d5b2e98c0`, clean working tree)
- **Risk Tier**: Tier 2 (web client state presentation, multi-approval governance aggregation, project-bound chat-to-task draft continuity) — prepared for independent Claude adversarial review before any push or merge
- **Authoring Rule**: Pure browser presentation + client state only; **zero** edits to server routes, governance policy, execution authority, approval settlement, `inspector.review.ts`, CLI, TUI, SDK, or dependencies

---

## 1. Commit Series (`78f863ce..HEAD`)

| Order | Commit | Scope Summary |
| :--- | :--- | :--- |
| 1 | `36295c11` | `fix(web): implement UX01-A interface correctness` — multi-approval status aggregation, distinct `Approval risk` vs `Run safeguard risk`, initial Review tab selection & preservation during polling, removal of persistent skeletons, heading/skip-link/ARIA upgrades, browser-safe project context pills |
| 2 | `4ea5d678` | `fix(web): complete UX01-A acceptance closeout` — remove raw filesystem paths from project pill tooltips, unify `normalizeApprovalStatus` and single `approvalSummary` flow across `governance.review.js` / `model.review.js` / `client.review.js`, preserve explicit tabs via `resolveRunReviewView` across 5s and 30s polls and `?project=` `popstate` transitions |
| 3 | `0e1a914c` | `style(web): implement UX01-B design foundation` — typography/spacing/motion tokens, root `--warn`/`--warn-soft`, base surface colors, synchronous initial theme load before layout, desktop header truncation polish, standalone `::picker-icon` fix for single dropdown chevron, single-line scrolling `.command`, semantic `.chat-message-error`, diff wrap default ON, `viewport-fit=cover` + `safe-area-inset-*` |
| 4 | `6ce03f3f` | `feat(web): implement UX01-C builder workspace` — 5th rail item (`#rail-governance`), removed duplicate 2x2 `.workspace-sections` grid, `#project-switch`, sidebar chat relative timestamps & unified filtering across chats/runs, capability-grounded `#home-suggestions` & `#home-queue-cue`, safe AST-based `parseAssistantBlocks` DOM renderer (no HTML injection), failed-turn recovery actions, `Chat model` vs `Worker` role labels, `prioritizedSafeguardItems`, collapsible timeline CLI commands |
| 5 | `62edf704` | `feat(web): implement UX01-D workflow continuity` — inline `#chat-handoff` in completed chats, `draftProjectKey` + `evaluateTaskDraft` project-binding, `buildChatTaskDraft` candidate extraction, `#draft-confirm-box` with explicit `Confirm allowed write paths` and `Confirm verification checks` checkboxes + badge state, automatic confirmation invalidation on scope edits, non-clobbering `#draft-overwrite-prompt`, safe centering (`margin-block: auto`), single-line `Edit paths` / `Edit checks` disabled cleanly in read-only mode |

---

## 2. Exact File Inventory & Scope Verification

Allowed source and test files changed relative to `78f863ce`:

- `packages/dax/src/server/web/index.review.html`
- `packages/dax/src/server/web/style.review.css`
- `packages/dax/src/server/web/client.review.js`
- `packages/dax/src/server/web/client.chat.js`
- `packages/dax/src/server/web/model.review.js`
- `packages/dax/src/server/web/governance.review.js`
- `packages/dax/src/server/web/governance.review.test.ts`
- `packages/dax/src/server/web/model.review.test.ts`
- `packages/dax/src/server/web/layout.review.test.ts`
- `docs/handoffs/ux01-web-refinement.md` (this review package)

Strictly untouched exclusions verified:

- `inspector.review.ts`, `review.ts`, `chat.review.ts`, `preflight.review.ts`, `extensions.review.ts`, `runtime-approvals.review.ts`, `browser-safe.review.ts`, `package.json`, `bun.lock`, CLI, TUI, SDK, and server authority/storage modules.

---

## 3. Security, Governance, & UX Guarantees

1. **Multi-Approval & Risk Fidelity (`UX01-A`)**:
   - `normalizeApprovalStatus` and `summarizeApprovals` / `summarizeRunApprovals` classify `"approved"`, `"rejected"` / `"denied"`, `"pending"`, and unknown/missing entries explicitly; missing or unknown approvals never infer `"approved"`.
   - `decisionBrief` displays `Approval risk` separately from `Run safeguard risk` and preserves critical-risk CLI-only approval withholding (`brief.approve` omitted).
2. **Browser Safety & Project Context (`UX01-A`, `UX01-C`, `UX01-D`)**:
   - `#repository`, `#chat-project`, `#section-project`, `#project-switch`, and `#starter-project` display repository basenames (`projectDisplayName`) without leaking raw local filesystem paths in badge text or pill tooltips.
   - `draftProjectKey(repository, routeProject)` derives a deterministic FNV-1a hex token (`proj_xxxxxxxx`) so even `sessionStorage["dax:task-draft"]` avoids storing raw local filesystem paths while rejecting cross-project drafts cleanly.
3. **XSS / CSP Integrity (`UX01-C`)**:
   - `parseAssistantBlocks` + `renderRichAssistantText` construct headings, lists, inline code, strong spans, and fenced code blocks strictly via `document.createElement` and `.textContent` (tested with literal `<script>alert(1)</script>` input) under `script-src 'self'`.
4. **Honest Capabilities & Non-Fabricated Routes (`UX01-C`)**:
   - Because `chat.review.ts` exposes `GET /review/chats/model` only (no model mutation endpoint), `#chat-model-button` accurately reports active CLI-configured model state and opens `section=account` rather than presenting a simulated model selector.
   - `homeSuggestions` gates prompt chips on `canChat`, gates governed task templates on `canStartRuns`, and presents only inspectable routes in read-only workspaces.
5. **Project-Bound Continuity & Explicit Scope Gate (`UX01-D`)**:
   - `applyTaskDraft` defers consuming `sessionStorage["dax:task-draft"]` until `projectLoaded && project` are populated so hard loads on `/review?new` validate against the active project cleanly.
   - Unsubmitted edits in `#quick-intent` / `scope.paths` / `scope.checks` trigger `#draft-overwrite-prompt` (`Replace with chat draft` / `Keep current edits`) instead of overwriting user input.
   - Editing `paths` or `checks` via `setScope` immediately invalidates `pathsConfirmed` or `checksConfirmed`, resetting badges back to `Unconfirmed` and keeping `#quick-submit` disabled until re-confirmed.
   - Nothing auto-executes; `#quick-submit` remains gated by authentication (`canStartRuns`), non-empty task/paths/checks/model, and explicit confirmation checkboxes.

---

## 4. Verification Summary & Known Coverage Boundaries

### Automated Checks (Package `packages/dax`)

- `bun test packages/dax/src/server/web` (with isolated `XDG_*` dirs): verified at `102 pass, 0 fail` across 13 files (`801 expect()` calls).
- `bun run --cwd packages/dax lint`: `eslint` exited `0` (0 errors, 0 warnings).
- `bun run --cwd packages/dax typecheck`: `tsc --noEmit` exited `0` (0 errors).

### Interactive Browser Verification (Isolated Seeded Server, Passwordless Mode)

Executed on an isolated seeded loopback instance (`http://127.0.0.1:4197/review`, Dark and Light themes, `0` console errors, `0` unexpected failed requests):

- **Viewports verified with zero horizontal overflow (`scrollWidth <= clientWidth`)**:
  - `1440×900` Desktop (Dark & Light): Home, all 3 chats (`Refactor retry backoff`, `Add OpenAPI schema`, failed `Audit auth middleware`), Editable Draft `?new`, all 5 runs + 4 Review tabs, and `governance` / `project` / `plugins` / `account` sections (`15/15` checks passed).
  - `1024×768` Tablet (Dark & Light): Docked/toggleable sidebar drawer, `#pane-switch`, `#workspace-menu` popover (`11/11` views passed).
  - `390×844` Mobile & `430×932` Large Mobile (Dark & Light): Centered Home wrapping, slide-over drawer + Escape + scrim close, `#pane-switch` across all 4 Review tabs, `#workspace-menu` Escape close (`11/11` views passed per viewport).
- **UX01-D read-only UI checks on `:4197`**:
  - `#chat-handoff` rendered cleanly above chat composer (`82.9px` clearance) on completed assistant conversations and stayed hidden on the failed turn.
  - `?new` header rendered unclipped (`y=68`), `Edit paths` / `Edit checks` disabled cleanly to match read-only `#paths-chip` / `#checks-chip`, `#confirm-paths` / `#confirm-checks` toggled `"Unconfirmed"` ↔ `"Confirmed"` while keeping `#quick-submit` disabled, `#draft-discard` (`Clear draft`) hid `#draft-confirm-box` and cleared task/scope controls, and `?project=other-project` ignored cross-project drafts.
- **Keyboard accessibility checks (`1440×900`)**:
  - Skip link -> `#main`, `?` shortcuts dialog -> `Escape`, `Meta+K` command palette filtering -> `Escape`, `Alt+1`–`Alt+4` tab switching + persistence across `6.2s` polling tick, and arrow-key resizing on `#sidebar-divider` / `#review-divider`.

### Explicit Coverage Gaps for Reviewer Attention

1. **Authenticated Browser Launch (`POST /review/runs`)**: Attempting to automate an authenticated local instance (`DAX_SERVER_PASSWORD` enabled on `:4199`) hit `BLOCKED / AUTH_REQUIRED` (`HTTP 401` Basic Auth challenge cannot be completed automatically in the browser sandbox). Consequently, live preflight preview + clicking enabled `#quick-submit` in Chromium and live post-confirmation edit-invalidation (`Edit paths` reopening `#scope-popover`) were **not** interactively exercised inside Chromium; backend `/review/runs/preflight` and `/review/runs` auth/launch paths are covered by existing Bun route tests (`review-preflight.test.ts`, `review.test.ts`), and manual smoke in a user browser signed in via HTTP Basic Auth is recommended during sign-off.
2. **Overwrite Conflict Prompt via Read-Only Browser**: `#quick-intent` is disabled in read-only mode on `:4197`, so `#draft-overwrite-prompt` when `#quick-intent` contains manually typed edits was verified by unit review of `applyTaskDraft` in `client.review.js` rather than interactive typing in Chromium.
3. **Sandbox Media Query APIs**: Browser `webview_browser` sandbox does not expose `page.evaluate` or `page.emulateMedia({ reducedMotion: "reduce" })`, so `@media (prefers-reduced-motion: reduce)` is verified via static CSS contract tests (`layout.review.test.ts`).

---

## 5. Recommended Claude Review Focus

1. Verify `applyTaskDraft` -> `commitIncomingDraft` -> `setScope` -> `launchTask` state transitions in `packages/dax/src/server/web/client.review.js` for any subtle race between `loadProject()`, `popstate`, and `draftState` invalidation.
2. Verify `buildChatTaskDraft`, `evaluateTaskDraft`, `summarizeApprovals`, and `prioritizedSafeguardItems` in `packages/dax/src/server/web/governance.review.js` keep all existing governance & critical-risk invariants intact.
3. Verify `parseAssistantBlocks` + `renderRichAssistantText` in `model.review.js` / `client.chat.js` handle adversarial markdown edge cases cleanly without raw HTML injection.
4. Perform one manual authenticated `dax web` smoke check with `DAX_SERVER_PASSWORD` set: `Chat -> Review editable draft -> Edit paths -> Confirm invalidation -> Re-confirm -> Preflight -> Start run -> Review`.

---

## 6. Deferred Backlog (Out of UX01 Scope)

1. **`inspector.review.ts` evidence flags**: Kept strictly excluded per Decision 3 (`docs/` + artifact audit noted hardcoded evidence flags requiring server/event-authority semantic changes in a dedicated track).
2. **Backend chat model selector (`POST /review/chats/model`)**: Web UI presently reflects `GET /review/chats/model` read-only until backend support exists.
3. **TUI / CLI usability backlog**: Tracked separately outside UX01 Web refinement.
