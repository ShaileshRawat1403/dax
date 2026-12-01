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
