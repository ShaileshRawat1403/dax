# Handoff: feat/web-polish

```
From:   Claude (Opus 5.5, Cowork)
To:     Codex
Tier:   1 (presentation only; Codex reviews)
Branch: feat/web-polish
Base:   20120b512946ae14ff6a7b71a3f8a470e5dd7be9 (feat/web-governance tip from artifacts/web-governance.bundle; matches artifacts/revalidation-2-web-governance.md)
Commit: the commit that adds this file. The last code commit is aebaa514d9f8e29560ec4f54282fa7c5cc0dc3ac. Read the exact tip with `git rev-parse feat/web-polish`.
Task:   Web UI polish: resizable panes, accessibility, motion, loading and empty states, DAX safeguards at a glance.
```

Stopped on request before the build was fully finished. Everything listed under Done is committed and checked. What is left is listed below.

## Scope kept

Only `packages/dax/src/server/web` changed (plus this file). No change to security logic, `browser-safe.review.ts`, server routes (`review.ts` is untouched), CLI, TUI or approval-core files. No new data or behaviour: every new badge, count or colour is drawn from fields the page already had.

Files: `client.review.js`, `client.chat.js`, `model.review.js`, `index.review.html`, `style.review.css`, `model.review.test.ts`, new `layout.review.test.ts`.

## Done

1. Resizable panes
   - Sidebar and review panel each have a focusable separator: `role="separator"`, `tabindex="0"`, `aria-controls`, `aria-valuemin/max/now` and `aria-valuetext` kept current (`index.review.html` `#sidebar-divider`, `#review-divider`).
   - Drag with the pointer, arrow keys (Shift for 4x steps), Home and End, double-click to reset (announced).
   - Widths are remembered per browser under `dax-workspace-panes`. Every storage read and write is in try/catch, and reading `localStorage` itself is guarded (`paneStorage`).
   - Minimums: sidebar 220px, review 330px; the main column always keeps 420px (`mainMinimum`). A saved width is clamped to the room the window has, without overwriting the saved choice.
   - The unresized review panel keeps its old responsive width (`paneDefault`).
   - Below 1120px the panes stay stacked behind the Task / Review switch; below 760px the sidebar divider is hidden.
   - Logic is in `model.review.js` (`paneSizes`, `paneDefault`, `paneMaximum`, `clampPane`, `paneKeyWidth`, `paneStorage`, `readPaneWidths`, `writePaneWidth`), tested in `model.review.test.ts`.
2. Accessibility
   - The composer hint is read through the existing polite live region once typing settles, only while focus is in the composer (`speakComposerHint`). Every run status change is announced, not only the four that also toast.
   - Focus ring uses a new `--focus` token with stronger contrast on dark (`#8c9cff`); separators show a visible grip when focused.
   - Touch targets are at least 44 by 44px on phones and touch screens (`Touch targets` block at the end of `style.review.css`).
   - Mobile top bar: the Task / Review switch now sits in line after the palette button instead of being absolutely centred over it. The brand comes first, then the history toggle, matching the source order for a logical tab order. Below 381px the refresh button is hidden while the switch is shown (Refresh stays in the command palette).
   - Check outcomes are now visible words (Passed, Failed, Timed out), not only an icon.
3. Motion
   - 150ms for hover and press colours, 200ms for panels, views and the mobile history drawer, 150ms for menus and dialogs. Only opacity, transform and colour move.
   - Reduced motion turns everything off, now including dialog backdrops (`::backdrop` was not covered before).
   - Transitions are disabled while a divider is being dragged.
4. Finish
   - Skeleton placeholders for the conversation list, section pages, inspector, runtime approvals and MCP tool lists (`skeleton()` in `client.review.js`).
   - Empty states have a dashed outline so they read as intentional.
   - Light theme: CLI command blocks now have a visible surface and outline.
   - Phase names shorten with an ellipsis in a narrow main column instead of splitting words.
5. DAX strengths at a glance
   - A visible "Safeguards" heading with an amber "N to check" count; safeguard cards wrap whole.
   - Approval cards show risk as a badge; pending high and critical approvals get an amber or red edge.
   - Checks: timed out, errored and skipped checks are shown as warnings (amber edge, info icon, word badge), failed ones with a red edge. The Checks tab count is green, amber or red.
   - `statusLabels` gains "Timed out" and "Error". `checkSummary` says "0 of 1 check passed" (singular).

## Commits (oldest first)

| SHA | Change |
|---|---|
| 21ec94a | Pane sizing rules with remembered widths and a storage fallback |
| e406742 | Resizable sidebar and review panel |
| 9fb623e | Live region, 44px targets, top bar fix |
| c88b0c1 | Motion |
| 59f7ead | Review divider styles (missed in e406742); layout tests |
| 66b7be6 | Skeletons and empty states |
| eed54e8 | Safeguards, approval risk and check outcomes at a glance |
| c2ae0de | Safeguard wrapping, phone review tabs |
| 207e43e | JSDoc types for the pane helpers |
| 1d9ef61 | Reduced motion covers dialog backdrops |
| aebaa51 | Phase names shorten instead of splitting |

Note: commits 21ec94a to c2ae0de fail `bun run typecheck` in `model.review.test.ts` (untyped options in the new pane helpers). 207e43e fixes that, and every commit from 207e43e on passes. e406742 to 9fb623e also render the review divider unstyled (fixed in 59f7ead). Review the range as a whole, or from 207e43e.

## Checks

Cloud Linux, Bun 1.4.4 (pin 1.4.0).

| Check | SHA | Result |
|---|---|---|
| `bun audit --audit-level high` | c2ae0de | No vulnerabilities (36 below high) |
| `bun run typecheck` | aebaa51 | Pass |
| `bun run lint` | aebaa51 | Pass |
| `bun run test` (full suite) | 207e43e | 2535 pass, 4 skip, 0 fail |
| `bun test src/server/web` | aebaa51 | 82 pass, 0 fail |
| axe-core (WCAG 2.0, 2.1 and 2.2 A/AA plus best practice), 1440x950 and 390x844, dark and light, 4 pages | aebaa51 | 0 violations. Base had `target-size` on `#rail-search` (covered by the pane switch) on 3 mobile pages in both themes |
| 44px touch-target sweep, 390x844, 7 screens | aebaa51 | 0 controls under 44px and no top-bar overlap. Base: 9 to 30 per screen, overlap on 5 screens |
| Reduced motion (Playwright `reducedMotion: reduce`) | 1d9ef61 | No animations on panel toggle, tab switch or palette; transitions 0s |
| Console errors, signed-in server, every screen | aebaa51 | None |

The full suite was not re-run after 207e43e. The later commits change only CSS and one test, and typecheck, lint and the web suite pass at aebaa51.

Console errors on a passwordless server: `/review/runtime-approvals` returns 403 by design ("shown when the local server is authenticated"), and the browser logs that as an error on the Governance page. Same before and after; the route was out of scope.

## Screenshots

Saved in the main checkout at `artifacts/web-polish/`. Each folder has the same files, at 2x pixel density:

- `before/` (base 20120b51, passwordless) and `after/` (aebaa51, passwordless), each with `axe-summary.txt`, `axe.json`, `touch-targets.txt` and `targets.json`
- `before-signed-in/` and `after-signed-in/` (server password set)
- `console-errors.txt` in every folder

Files: `desktop-{dark,light}-home`, `desktop-{dark,light}-run-pending`, `desktop-{dark,light}-run-two-approvals`, `desktop-dark-run-timed-out-checks`, `desktop-dark-run-running`, `desktop-dark-governance`, `desktop-dark-panes-resized-divider-focus` (after only; before has no sidebar divider), `mobile-dark-{home,run-pending,run-two-approvals,run-timed-out-checks,run-running,governance,history-open}`.

The seeded runs were: two pending patches on one run (medium and critical), a timed-out check, a run with two passed checks, a running run and a failed check.

## What is left

- Spacing and type scale: only the components touched here were aligned. The stylesheet still mixes 12, 12.5, 13, 13.5 and 14px text and ad hoc gaps. A token pass (`--text-*`, `--space-*`) across the 4000-line stylesheet was not started.
- Theme consistency: light and dark were checked on the screens above. Not checked: the Plugins and Account sections, chat with messages, dialogs other than the palette.
- Mobile history drawer starts below the thread header, not directly under the top bar. This was already true at base and was not changed.
- Pane sizes are not announced while dragging with a pointer, only through `aria-valuenow` for keyboard users. This matches the separator pattern.
- Not exercised: a real chat with a model, a real worker run, Safari and Firefox (Chromium only), Windows high contrast (forced-colors rules were added but not viewed).

## For you

Review only. Suggested focus:

- `client.review.js` "Resizable panes" block: room calculation when the review panel is hidden or wide, and when the window shrinks below a saved width.
- `style.review.css` touch-target and top-bar rules at 390px and 360px.
- Check presentation: a check that is not `passed` must never look passed (`renderChecks`, `.check[data-tone="warn"]`).
- Confirm nothing outside `packages/dax/src/server/web` changed apart from this file: `git diff --stat 20120b51..feat/web-polish`.

## Start here

```
cd <your own worktree>
git fetch <path-to>/artifacts/web-polish.bundle feat/web-polish:refs/remotes/bundle/web-polish
git log --oneline 20120b512946ae14ff6a7b71a3f8a470e5dd7be9..refs/remotes/bundle/web-polish
```
