import { expect, test } from "bun:test"
import page from "./index.review.html" with { type: "text" }
import styles from "./style.review.css" with { type: "text" }

const html = String(page)
const css = String(styles)

function tagWithId(id: string) {
  const match = html.match(new RegExp(`<div\\s+id="${id}"[\\s\\S]*?>`))
  if (!match) throw new Error(`missing #${id}`)
  return match[0]
}

test("each resizable pane has a focusable separator that names the pane it resizes", () => {
  for (const [id, pane] of [
    ["sidebar-divider", "run-sidebar"],
    ["review-divider", "review-panel"],
  ]) {
    const tag = tagWithId(id)
    expect(tag).toContain('class="pane-divider"')
    expect(tag).toContain('role="separator"')
    expect(tag).toContain('tabindex="0"')
    expect(tag).toContain('aria-orientation="vertical"')
    expect(tag).toContain(`aria-controls="${pane}"`)
    expect(tag).toMatch(/aria-valuenow="\d+"/)
  }
  expect(css).toMatch(/\.pane-divider\s*\{[^}]*position:\s*absolute/)
})

test("the top bar keeps the pane switch in line, so it cannot cover the palette button", () => {
  const narrow = css.slice(css.indexOf("@media (max-width: 1119px)"))
  const segmented = narrow.match(/\.segmented\s*\{[^}]*\}/)?.[0] ?? ""
  expect(segmented).toContain("order: 2")
  expect(segmented).not.toContain("position: absolute")
  expect(html.indexOf('id="rail-search"')).toBeLessThan(html.indexOf('id="pane-switch"'))
})

test("status messages and the composer hint go through one polite live region", () => {
  expect(html).toMatch(/id="announcer"[^>]*role="status"[^>]*aria-live="polite"/)
})

test("reduced motion turns off every animation and transition", () => {
  const block = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\n\}/)?.[0] ?? ""
  expect(block).toContain("animation: none !important")
  expect(block).toContain("transition: none !important")
  // Dialog backdrops fade in, and are not covered by the universal selector.
  expect(block).toContain("::backdrop")
})

test("skip link, primary landmark, and document h1 precede sidebar headings in DOM order", () => {
  const skipIndex = html.indexOf('class="skip-link"')
  const mainIndex = html.indexOf('<main id="main"')
  const titleIndex = html.indexOf('<h1 id="page-title"')
  const sidebarIndex = html.indexOf('<aside id="run-sidebar"')
  const sidebarHeadingIndex = html.indexOf('id="conversations-label"')

  expect(skipIndex).toBeGreaterThan(-1)
  expect(mainIndex).toBeGreaterThan(skipIndex)
  expect(titleIndex).toBeGreaterThan(mainIndex)
  expect(sidebarIndex).toBeGreaterThan(mainIndex)
  expect(titleIndex).toBeLessThan(sidebarHeadingIndex)
  expect(html.match(/<h1\b/g)).toHaveLength(1)

  for (const id of ["page-title", "intent", "chat-title", "notice", "starter-title", "project-title"]) {
    expect(html).toMatch(new RegExp(`id="${id}"[^>]*tabindex="-1"`))
  }
  expect(html).toContain('<h3>What’s on your mind?</h3>')
  expect(html).not.toMatch(/id="template-toggle"[^>]*aria-haspopup="menu"/)
})

test("review tabs follow WAI-ARIA tablist, tab, and tabpanel semantics", () => {
  expect(html).toMatch(/class="tabs"[^>]*role="tablist"/)
  for (const [tabId, panelId] of [
    ["tab-changes", "changes"],
    ["tab-checks", "checks"],
    ["tab-approval", "approval"],
  ]) {
    expect(html).toMatch(new RegExp(`id="${tabId}"[^>]*role="tab"[^>]*aria-selected=[^>]*aria-controls="${panelId}"`))
    expect(html).toMatch(new RegExp(`id="${panelId}"[^>]*role="tabpanel"[^>]*aria-labelledby="${tabId}"`))
  }
  expect(css).toContain('.tabs button[aria-selected="true"]')
})

test("browser-safe project context pills exist across headers and repository is not hidden by CSS", () => {
  for (const id of ["repository", "chat-project", "section-project"]) {
    expect(html).toMatch(new RegExp(`id="${id}"[^>]*class="project-pill"`))
  }
  expect(css).not.toMatch(/#repository\s*\{[^}]*display:\s*none/)
  expect(css).toContain(".project-pill[hidden]")
  const mobile = css.slice(css.indexOf("@media (max-width: 759px)"))
  expect(mobile).toMatch(/\.thread-head\s*\{[^}]*flex-wrap:\s*wrap/)
})

test("design foundation defines normalized tokens, root warning semantics, and dark-first viewport metadata", () => {
  for (const token of ["--text-xs:", "--text-sm:", "--text-md:", "--text-base:", "--text-lg:", "--space-3:", "--warn:", "--warn-soft:", "--ease-ui:", "--dur-fast:"]) {
    expect(css).toContain(token)
  }
  expect(css).not.toContain("--gov-warn")
  expect(html).toContain('content="dark light"')
  expect(html).toContain("viewport-fit=cover")
})

test("select dropdowns suppress native chevrons, diff wrap defaults on, commands scroll cleanly, and errors use semantic styling", () => {
  expect(css).toMatch(/\.worker-pick select\s*\{[^}]*-webkit-appearance:\s*none/)
  expect(css).toMatch(/\.worker-pick select\s*\{[^}]*appearance:\s*none/)
  expect(css).toContain(".worker-pick select::picker-icon")
  expect(css).not.toContain("::-ms-expand")
  expect(html).toMatch(/id="wrap-lines"[^>]*aria-pressed="true"/)
  expect(html).toContain('id="patch" data-wrap="true"')
  expect(css).toMatch(/\.command code\s*\{[^}]*white-space:\s*nowrap/)
  expect(css).toMatch(/\.chat-message-error\s*\{[^}]*background:\s*var\(--bad-soft\)/)
  expect(css).toContain("env(safe-area-inset-bottom")
  expect(css).toMatch(/\.sidebar-conversations\s*\{[^}]*margin:\s*0 var\(--space-3\)/)
})

test("builder workspace removes duplicate sidebar section links and provides calm home and role controls", () => {
  expect(html).toContain('id="rail-governance"')
  expect(html).not.toContain('class="workspace-sections"')
  expect(html).toContain('id="project-switch"')
  expect(html).toContain('id="home-queue-cue"')
  expect(html).toContain('id="home-suggestions"')
  expect(html).toContain('id="chat-model-button"')
  expect(html).toContain('class="worker-pick-role"')
  expect(css).toContain(".gov-cli-disclosure")
  expect(css).toContain(".home-suggest-chip")
})

test("conversation-to-draft continuity renders editable project-bound draft confirmation controls", () => {
  for (const id of [
    "chat-handoff",
    "draft-confirm-box",
    "draft-overwrite-prompt",
    "confirm-paths",
    "confirm-checks",
    "confirm-paths-status",
    "confirm-checks-status",
    "edit-paths-btn",
    "edit-checks-btn",
  ]) {
    expect(html).toContain(`id="${id}"`)
  }
  expect(css).toContain(".chat-handoff")
  expect(css).toContain('.draft-state-pill[data-confirmed="true"]')
})
