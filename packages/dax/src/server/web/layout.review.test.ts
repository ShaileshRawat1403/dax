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
